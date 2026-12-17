'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider, runCodex } = require('../src/native');
const { MESSAGE_STATES, READINESS, RECOVERY_LIMITS, SurfaceState } = require('../src/state');
const { CODEX_ID, discordMessage, fixture, historyPermissions } = require('./surface-fixtures');

const CHANNEL = 'channel-codex';
const CUTOFF = 100;

function setup(t, recoveryOptions = {}) {
  const { dir, db, state } = fixture();
  const root = path.join(dir, 'sessions');
  fs.mkdirSync(root);
  const secretFile = state.getConfig().secretFile;
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-only\n', { mode: 0o600 });
  state.bind({ channelId: CHANNEL, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, {
    intakeCutoff: String(CUTOFF)
  });
  state.markIntakeBoundary(CHANNEL, READINESS.READY);
  const history = [];
  const attempts = [];
  const gateways = [];
  const stores = [state];
  t.after(async () => {
    for (const gateway of gateways) await gateway.stop();
    for (const store of stores) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const channel = {
    id: CHANNEL, guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
    isThread: () => false, permissionsFor: () => historyPermissions(),
    messages: { fetch: async () => ({ react: async () => {} }) },
    send: async () => ({ id: 'fixture-reply' })
  };

  async function start(store, run = runCodex) {
    const provider = new CodexProvider({
      command: path.join(dir, 'missing-app-server-550'), root,
      run: (file, submission, options) => {
        attempts.push(submission.text.match(/\[\[discord-surface:(\d+)\]\]/)?.[1]);
        return run(file, submission, options);
      }
    });
    const client = {
      user: { id: 'fixture-bot' }, on() {}, off() {}, async login() {}, async destroy() {},
      channels: { fetch: async channelId => channelId === CHANNEL ? channel : null }
    };
    const gateway = new DiscordGateway({
      state: store, stateDir: dir, client,
      recoveryOptions: { codexSessionRoot: root, ...recoveryOptions },
      fetchHistory: async (_channel, { after, limit }) => history
        .filter(item => Number(item.id) > Number(after ?? 0)).slice(0, limit),
      providers: { codex: { dispatch: provider.dispatch.bind(provider), observe: async () => ({ text: 'fixture answer' }) } }
    });
    gateways.push(gateway);
    await gateway.start(secretFile);
    return gateway;
  }

  async function offer(gateway, id, bot = false) {
    const event = { ...discordMessage({ id: String(id), channelId: CHANNEL, bot }), channel };
    history.push(event);
    gateway.boundMessage(event);
    await Promise.all([...gateway.inFlight]);
    assert.ok(gateway.state.hasIntakeEvidence(event.id), `message ${id} reached intake`);
    await gateway.liveCheckpointPromise;
  }

  async function restart(gateway) {
    await gateway.stop();
    const reopened = new SurfaceState(db);
    stores.push(reopened);
    reopened.recoverAfterRestart();
    const working = await start(reopened, async () => ({ status: 'submitted' }));
    await working.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
    await working.consumer.waitForNativeWork();
    await working.consumer.waitForReceipts();
    return working;
  }

  return { state, start, offer, restart, attempts };
}

test('live checkpoints keep held messages recoverable on a busy channel', async t => {
  const h = setup(t);
  const broken = await h.start(h.state);
  const first = String(CUTOFF + 1);
  const last = String(CUTOFF + RECOVERY_LIMITS.maxMessages);
  await h.offer(broken, first);
  await broken.consumer.waitForNativeWork();
  assert.equal(h.state.getBinding(CHANNEL).readiness, READINESS.UNAVAILABLE);

  for (let id = Number(first) + 1; id < Number(last); id++) await h.offer(broken, id, true);
  await h.offer(broken, last);
  assert.equal(h.state.getMessage(first).state, MESSAGE_STATES.ACCEPTED);
  assert.equal(h.state.getMessage(last).state, MESSAGE_STATES.ACCEPTED);
  assert.deepEqual(h.attempts, [first]);
  const checkpoint = h.state.getIntakeWatermark(CHANNEL);
  assert.equal(checkpoint.last_seen_id, last);

  const working = await h.restart(broken);
  const submitted = gateway => gateway.state.listReceiptsOfKind('submitted').map(receipt => receipt.discord_id);
  assert.deepEqual(submitted(working), [first, last], working.state.getIntakeWatermark(CHANNEL).detail);
  assert.ok(Number(checkpoint.recovered_through_id) > CUTOFF);
  const secondRestart = await h.restart(working);
  assert.equal(secondRestart.state.getBinding(CHANNEL).readiness, READINESS.READY);
  assert.deepEqual(submitted(secondRestart), [first, last]);
  assert.deepEqual(h.attempts, [first, first, last]);
});

test('an unavailable binding with an unrelated cause still skips live checkpoints', async t => {
  const h = setup(t, { maxMessages: 4 });
  const gateway = await h.start(h.state);
  const binding = h.state.getBinding(CHANNEL);
  h.state.setBindingReadiness(CHANNEL, READINESS.UNAVAILABLE, 'native transcript unavailable', binding);
  await h.offer(gateway, CUTOFF + 1, true);
  await h.offer(gateway, CUTOFF + 2, true);
  const watermark = h.state.getIntakeWatermark(CHANNEL);
  assert.equal(watermark.last_seen_id, String(CUTOFF + 2));
  assert.equal(watermark.recovered_through_id, String(CUTOFF));
});
