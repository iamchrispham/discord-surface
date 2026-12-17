const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType } = require('discord.js');
const { SurfaceState } = require('../../src/state');
const { DiscordGateway } = require('../../src/discord');
const { recordNativeAcknowledgment } = require('../../src/acknowledgment');

// A numeric `guildId` lets a quoted message's context lookup run, which skips a guild that is not a Discord ID.
function fixture(t, { adoptThread = true, refusalTick, onThreadDeadlineRetries, guildId = 'guild' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-recovery-'));
  const db = path.join(dir, 'surface.sqlite');
  let state = new SurfaceState(db, { refusalTick });
  state.setConfig({ operatorId: 'operator', guildId, secretFile: path.join(dir, 'unused') });
  state.bind({ channelId: '1000', guildId, provider: 'codex',
    nativeId: '11111111-1111-1111-1111-111111111111', workspace: dir }, { intakeCutoff: '100' });
  state.setIntakeBaseline('1000', '100', 'fixture');
  state.markIntakeBoundary('1000', 'ready');
  state.enrollThread({ threadId: '2000', parentChannelId: '1000', guildId, adoptionCutoff: '100' }, state.getBinding('1000'));
  if (adoptThread) {
    state.setThreadBaseline('2000', '100', state.getBinding('1000'));
    state.markThreadBoundary('2000', 'ready');
  } else {
    // Restore the genuinely pre-adoption route shape from before the mandatory-cutoff
    // migration: enrollThread now always commits a decimal cutoff, so simulate the
    // legacy never-adopted tuple directly by clearing recovered_through_id along with
    // the adoption/observation metadata. This is the historical-unknown subject the
    // caller is testing, not a route with real committed coverage.
    state.db.prepare(`UPDATE thread_enrollments
      SET adopted_through_id=NULL, adopted_at=NULL, last_seen_id=NULL, last_accepted_id=NULL, recovered_through_id=NULL
      WHERE thread_id=?`).run('2000');
  }
  let fault = null;
  let deliveryAllowed = false;
  const dispatched = [], replies = [];
  const secret = path.join(dir, 'unused');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  const calls = [];
  const history = new Map([['1000', []], ['2000', []]]);
  const channels = new Map(['1000', '2000'].map(id => [id, {
    id, guildId, type: id === '1000' ? ChannelType.GuildText : ChannelType.PublicThread,
    parentId: id === '2000' ? '1000' : null, isThread: () => id === '2000',
    permissionsFor: () => ({ has: () => true }),
    async send(options) { replies.push({ channelId: id, ...options }); return { id: `reply-${replies.length}` }; },
    messages: { async fetch() { return { async react() {} }; } }
  }]));
  const check = (kind, id, after) => {
    calls.push({ kind, id, after });
    if (fault?.kind === kind && fault.id === id && (!fault.after || fault.after === after)) {
      if (fault.error) throw fault.error;
      throw Object.assign(new Error('fetch failed'), { status: fault.status });
    }
  };
  const client = { user: { id: 'bot' }, on() {}, off() {}, async login() {}, async destroy() {},
    channels: { async fetch(id) { check('channel', id); return channels.get(id); } }
  };
  const options = { client, onThreadDeadlineRetries, fetchHistory: async (channel, options) => {
    check('history', channel.id, options.after);
    return history.get(channel.id).filter(m => !options.after || BigInt(m.id) > BigInt(options.after)).slice(0, options.limit);
  }, recoveryOptions: { pageLimit: 1 }, providers: { codex: {
    async dispatch(message) {
      assert.ok(deliveryAllowed, 'recovery must not dispatch native work');
      dispatched.push(message);
      recordNativeAcknowledgment(state, { provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation });
      return { status: 'submitted' };
    },
    async observe() { return { text: 'recovered answer' }; }
  } } };
  let gateway = new DiscordGateway({ ...options, state });
  t.after(async () => { await gateway.stop(); state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    get state() { return state; }, get gateway() { return gateway; }, calls, history, channels, dispatched, replies, secret,
    enableDelivery() { deliveryAllowed = true; },
    fail(value) { fault = value; },
    async reopen() { await gateway.stop(); state.close(); state = new SurfaceState(db, { refusalTick }); gateway = new DiscordGateway({ ...options, state }); },
    recover(signal = new AbortController().signal) { return gateway.recoverInbound(signal, 'restart'); },
    boundary(id) { return id === '1000' ? state.getIntakeWatermark(id) : state.getThreadEnrollment(id); },
    cursor(id) { return id === '1000' ? state.getIntakeWatermark(id).recovered_through_id : state.getThreadEnrollment(id).recoveredThroughId; },
    message(id, channelId) { return { id, channelId, guildId, content: 'fresh work', author: { id: 'operator', bot: false }, channel: channels.get(channelId) }; }
  };
}

module.exports = { fixture };
