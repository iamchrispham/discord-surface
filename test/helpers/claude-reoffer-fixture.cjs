'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { ChannelType } = require('discord.js');
const { SurfaceState, READINESS } = require('../../src/state');
const { createBindingWakeController } = require('../../src/cli');
const { ClaudeChannel } = require('../../src/claude-channel');
const { DiscordGateway } = require('../../src/discord');
const { ClaudeProvider, probeClaudeChannel } = require('../../src/native');
const { recordNativeAcknowledgment } = require('../../src/acknowledgment');

const NATIVE_ID = '79e3da8e-94b4-4aff-8f88-b45b3a451dd1';

function acknowledgeNotifications(state, ids) {
  return ids.map(id => {
    const { nativeId, generation } = state.getMessage(id);
    const { recorded, duplicate } = recordNativeAcknowledgment(state, {
      provider: 'claude', messageId: id, nativeId, generation
    });
    return { recorded, duplicate };
  });
}

function listenerWakeFixture(t, { post, probe } = {}) {
  const dir = fs.mkdtempSync('/tmp/claude-reoffer-wake-');
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  const endpoint = path.join(dir, 'listener.sock');
  const secretFile = path.join(dir, 'unused');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  state.setConfig({ operatorId: '900', guildId: '100', secretFile });
  const bound = state.bind({
    channelId: '101', guildId: '100', provider: 'claude', nativeId: NATIVE_ID, workspace: dir, endpoint
  }, { intakeCutoff: '100' });
  state.setIntakeBaseline(bound.channelId, '100', 'fixture');
  state.markIntakeBoundary(bound.channelId, READINESS.READY);
  state.setBindingReadiness(bound.channelId, READINESS.READY, 'listener ready', bound);
  const discordChannel = {
    id: bound.channelId, guildId: bound.guildId, type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }), messages: { async fetch() { return { async react() {} }; } }
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot' }, channels: { fetch: async () => discordChannel }, async login() {}, async destroy() {}
  });
  const gateway = new DiscordGateway({ state, client, fetchHistory: async (_channel, { after }) =>
    state.listMessages().filter(message => !after || BigInt(message.id) > BigInt(after)).map(message => ({
      id: message.id, guildId: '100', channelId: '101', author: { id: '900', bot: false },
      content: message.content, attachments: []
    })), providers: {
    claude: new ClaudeProvider({ post, waitForReply: () => ({ stopped: true }) })
  } });
  const reconcile = gateway.reconcilePending.bind(gateway);
  t.mock.method(gateway, 'reconcilePending', async (...args) => {
    const result = await reconcile(...args);
    // Exercise the schedule where dispatch settles before reconciliation returns.
    await gateway.consumer.waitForNativeWork();
    return result;
  });
  gateway.ready = true;
  gateway.transportReady = true;
  const errors = [];
  const controllers = [];
  const reopenedStates = [];
  let elapsed = 0;
  const createWake = (currentGateway = gateway) => {
    const controller = createBindingWakeController({
      getGateway: () => currentGateway, isReady: () => gateway.ready,
      isTransportReady: () => gateway.transportReady, isStopping: () => gateway.stopping,
      probeClaudeChannel: probe,
      elapsed: () => elapsed,
      logger: error => errors.push(error)
    });
    controllers.push(controller);
    return controller;
  };
  const wake = createWake();
  let listener;
  t.after(async () => {
    const drained = Promise.all(controllers.map(controller => controller.stop()));
    await gateway.stop();
    await drained;
    await listener?.stop();
    for (const reopened of reopenedStates) reopened.close();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, gateway, state, wake, createWake, errors,
    async restartScan() {
      await Promise.all(controllers.map(controller => controller.stop()));
      const reopened = new SurfaceState(db);
      reopenedStates.push(reopened);
      reopened.recoverAfterRestart();
      const restarted = createWake({ state: reopened, providers: gateway.providers });
      restarted.start();
      await restarted.wait();
      assert.deepEqual(errors, []);
      return restarted;
    },
    elapse(ms) {
      elapsed += ms;
      t.mock.timers.tick(ms);
    },
    async startGateway() {
      state.recoverAfterRestart();
      await gateway.start(secretFile);
      assert.equal(gateway.transportReady, true);
      const current = state.getMessage('102');
      assert.equal(state.currentMessageBinding(current).ready, true, JSON.stringify(state.getIntakeWatermark('101')));
      await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
      wake.start();
      await wake.wait();
      assert.deepEqual(errors, []);
    },
    listenerIdentity() {
      return probeClaudeChannel(endpoint, { nativeId: NATIVE_ID, generation: bound.generation, workspace: dir, endpoint });
    },
    reofferOutcomes() {
      return state.listReceiptsOfKind('claude-reoffer-outcome').map(receipt => JSON.parse(receipt.detail));
    },
    async replaceListener(notification, Listener = ClaudeChannel) {
      await listener?.stop();
      listener = new Listener({ state, nativeId: NATIVE_ID, socketPath: endpoint, mcp: { notification } });
      await listener.start();
      return listener;
    },
    enqueue(id) {
      assert.equal(state.acceptDiscordMessage({
        id, guildId: bound.guildId, channelId: bound.channelId, authorId: '900', isBot: false,
        attachments: [], content: `Please handle request ${id}.`
      }).accepted, true);
      assert.equal(state.getMessage(id).state, 'accepted');
    },
    async trigger() {
      wake.request();
      await wake.wait();
      assert.deepEqual(errors, []);
    }
  };
}

module.exports = { listenerWakeFixture, acknowledgeNotifications, NATIVE_ID };
