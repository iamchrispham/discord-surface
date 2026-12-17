'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider, runCodex } = require('../src/native');
const { MESSAGE_STATES, READINESS, RECOVERY_LIMITS, SurfaceState } = require('../src/state');
const { CODEX_ID, discordMessage, fixture, historyPermissions } = require('./surface-fixtures');

const CHANNEL = 'channel-codex';
const THREAD = '9600';
const CUTOFF = 100;

function setup(t) {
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
  const thread = { ...channel, id: THREAD, parentId: CHANNEL, type: ChannelType.PublicThread, isThread: () => true, locked: false, archived: false };
  const channels = new Map([[CHANNEL, channel], [THREAD, thread]]);

  function enrollThread() {
    const binding = state.getBinding(CHANNEL);
    state.enrollThread({ threadId: THREAD, parentChannelId: CHANNEL, guildId: 'guild-1', adoptionCutoff: String(CUTOFF) }, binding);
    state.setThreadBaseline(THREAD, String(CUTOFF), binding);
    state.markThreadBoundary(THREAD, 'ready', 'fixture adoption', null, null, binding);
  }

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
      channels: { fetch: async channelId => channels.get(channelId) ?? null }
    };
    const gateway = new DiscordGateway({
      state: store, stateDir: dir, client,
      recoveryOptions: { codexSessionRoot: root },
      fetchHistory: async (source, { after, limit }) => history
        .filter(item => item.channelId === source.id && Number(item.id) > Number(after ?? 0)).slice(0, limit),
      providers: { codex: { dispatch: provider.dispatch.bind(provider), observe: async () => ({ text: 'fixture answer' }) } }
    });
    gateways.push(gateway);
    await gateway.start(secretFile);
    return gateway;
  }

  // A message behind a held one waits for it, so only its intake is awaited.
  async function offer(gateway, id, { bot = false, channelId = CHANNEL } = {}) {
    const event = { ...discordMessage({ id: String(id), channelId, bot }), channel: channels.get(channelId) };
    history.push(event);
    gateway.boundMessage(event);
    for (let turn = 0; turn < 200 && !gateway.state.hasIntakeEvidence(event.id); turn++) await nextTurn();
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

  return { state, start, offer, restart, attempts, enrollThread };
}

const submitted = gateway => gateway.state.listReceiptsOfKind('submitted').map(receipt => receipt.discord_id);

function coverage(state, channelId) {
  if (channelId !== THREAD) {
    const watermark = state.getIntakeWatermark(channelId);
    return { seen: watermark.last_seen_id, recovered: watermark.recovered_through_id };
  }
  const enrollment = state.getThreadEnrollment(channelId);
  return { seen: enrollment.lastSeenId, recovered: enrollment.recoveredThroughId };
}

for (const channelId of [CHANNEL, THREAD]) {
  test(`held messages in a busy ${channelId === THREAD ? 'thread' : 'channel'} are submitted once in order after a working restart`, async t => {
    const h = setup(t);
    if (channelId === THREAD) h.enrollThread();
    const broken = await h.start(h.state);
    const first = String(CUTOFF + 1);
    const last = String(CUTOFF + RECOVERY_LIMITS.maxMessages);
    await h.offer(broken, first, { channelId });
    await Promise.all([...broken.inFlight]);
    await broken.consumer.waitForNativeWork();

    for (let id = Number(first) + 1; id < Number(last); id++) await h.offer(broken, id, { bot: true, channelId });
    await h.offer(broken, last, { channelId });
    const deadline = performance.now() + 5000;
    while (h.state.getMessage(first).state === MESSAGE_STATES.DISPATCHING && performance.now() < deadline) await nextTurn();
    assert.equal(h.state.getBinding(CHANNEL).readiness, READINESS.READY);
    assert.equal(h.state.getMessage(first).state, MESSAGE_STATES.ACCEPTED);
    assert.equal(h.state.getMessage(last).state, MESSAGE_STATES.ACCEPTED);
    // A new message may try the held one again, and nothing later is tried ahead of it.
    const heldAttempts = h.attempts.length;
    assert.ok(heldAttempts >= 1 && h.attempts.every(id => id === first), JSON.stringify(h.attempts));
    const checkpoint = coverage(h.state, channelId);
    assert.equal(checkpoint.seen, last);

    const working = await h.restart(broken);
    assert.deepEqual(submitted(working), [first, last], JSON.stringify(coverage(working.state, channelId)));
    assert.ok(Number(checkpoint.recovered) > CUTOFF);
    const secondRestart = await h.restart(working);
    assert.equal(secondRestart.state.getBinding(CHANNEL).readiness, READINESS.READY);
    assert.deepEqual(submitted(secondRestart), [first, last]);
    assert.deepEqual(h.attempts.slice(heldAttempts), [first, last]);
  });
}
