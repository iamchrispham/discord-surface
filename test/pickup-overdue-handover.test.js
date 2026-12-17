'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { ChannelType } = require('discord.js');
const { SurfaceState, READINESS } = require('../src/state');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider } = require('../src/native');
const { ClaudeChannel } = require('../src/claude-channel');
const { ADVERTISED_LISTENER_CAPABILITIES } = require('../dist/claude/listener-capabilities');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');

const START = 1_800_000_000_000;
const NATIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const MESSAGE = '102';
const flush = () => new Promise(resolve => setImmediate(resolve));

// A session that picks the message up while it is handed over. Everything the Gateway asks of Discord and every store
// commit is recorded, so a run can be held against the same run on main.
async function handOver(t, provider) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po99-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=offline-fixture-only\n', { mode: 0o600 });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile });
  const endpoint = path.join(dir, 'listener.sock');
  const bound = state.bind({ guildId: '100', channelId: '101', provider, nativeId: NATIVE_ID, workspace: dir,
    ...(provider === 'claude' ? { endpoint } : { sessionRoot: path.join(dir, 'sessions') }) }, { intakeCutoff: '100' });
  state.setIntakeBaseline('101', '100', 'fixture');
  state.markIntakeBoundary('101', READINESS.READY);
  state.setBindingReadiness('101', READINESS.READY, 'ready', bound);
  const pickUp = id => assert.equal(recordNativeAcknowledgment(state, { provider, nativeId: NATIVE_ID,
    generation: bound.generation, messageId: id }).recorded, true);
  const instance = randomUUID();
  const listener = provider === 'claude'
    ? new ClaudeChannel({ state, nativeId: NATIVE_ID, socketPath: endpoint, mcp: { async notification() {} } })
    : null;
  if (listener) listener.ready = true;
  const untilStopped = (_message, _outcome, options) => new Promise(resolve => {
    const signal = options?.signal;
    if (signal?.aborted) resolve({ stopped: true });
    else signal?.addEventListener('abort', () => resolve({ stopped: true }), { once: true });
  });
  const providers = provider === 'claude' ? {
    claude: new ClaudeProvider({
      async post(_address, event) {
        await listener.handleEvent(event);
        pickUp(event.messageId);
        return { statusCode: 202, body: 'accepted', wrote: true, listenerInstanceId: instance };
      },
      waitForReply: (_id, options) => untilStopped(null, null, options)
    })
  } : {
    codex: {
      async dispatch(message) {
        pickUp(message.id);
        return { status: 'submitted' };
      },
      observe: untilStopped
    }
  };
  const seen = [];
  const at = () => (Date.now() - START) / 1000;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    seen.push(`${request.method} ${new URL(url).pathname.replace('/api/v10', '')}`);
    return request.method === 'POST' ? { ok: true, status: 200, json: async () => ({ id: `reply-${seen.length}` }) } : { ok: true, status: 204 };
  };
  const history = new Map();
  const channel = { id: '101', guildId: '100', type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => ({ has: () => true }), messages: { fetch: async id => history.get(id) } };
  const client = Object.assign(new EventEmitter(), {
    user: { id: '901' }, rest: {},
    channels: { fetch: async id => { seen.push(`lookup ${id}`); return channel; } },
    async login() {}, async destroy() {}
  });
  const identify = async (_address, expected) => ({ ...expected, channelReady: true, listenerInstanceId: instance,
    capabilities: ADVERTISED_LISTENER_CAPABILITIES });
  const gateway = new DiscordGateway({ state, stateDir: dir, client, logger: () => {}, providers,
    recoveryOptions: { ordinaryNativePreflight: binding => identify(binding.endpoint, binding) },
    fetchHistory: async (_channel, { after }) => [...history.values()].filter(m => !after || BigInt(m.id) > BigInt(after)) });
  t.after(async () => {
    try { await gateway.stop(); }
    finally {
      globalThis.fetch = originalFetch;
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await gateway.start(secretFile);
  const settle = async () => {
    for (let index = 0; index < 8; index++) await flush();
    await gateway.consumer.waitForReceipts();
    for (let index = 0; index < 8; index++) await flush();
  };
  await settle();
  const receiptsBefore = state.listReceipts().length;
  let commits = 0;
  const unobserve = state.observeCommits(() => { commits++; });
  t.after(unobserve);
  seen.length = 0;
  const item = { id: MESSAGE, guildId: '100', channelId: '101', channel, author: { id: '900', bot: false },
    content: 'request', attachments: [], async react() { return { id: MESSAGE }; } };
  history.set(MESSAGE, item);
  client.emit('messageCreate', item);
  await settle();
  const snapshot = () => ({ requests: [...seen], commits,
    receipts: state.listReceipts().slice(receiptsBefore).map(receipt => receipt.kind) });
  const atHandOver = snapshot();
  while (at() < 400) {
    t.mock.timers.tick(250);
    await flush();
    await flush();
  }
  await settle();
  return { atHandOver, after400: snapshot() };
}

const SAVED = 'PUT /channels/101/messages/102/reactions/%F0%9F%93%A5/@me';
const PICKED_UP = 'PUT /channels/101/messages/102/reactions/%F0%9F%91%80/@me';
const HANDED_OVER = ['accepted', 'transport-receipt-attempt', 'dispatching', 'native-ack', 'dispatch-already-acknowledged',
  'transport-receipt-outcome'];

// Recorded from be423c78, where a hand-over does nothing beyond the dispatch itself.
const MAIN = Object.fromEntries([['claude', 8], ['codex', 7]].map(([provider, commits]) => [provider, {
  atHandOver: { requests: [SAVED], commits, receipts: HANDED_OVER },
  after400: { requests: [SAVED, PICKED_UP, 'lookup 101'], commits: commits + 6, receipts: [...HANDED_OVER, 'native-ack-reaction'] }
}]));

for (const provider of ['claude', 'codex']) {
  test(`a ${provider === 'claude' ? 'listener' : 'queue'} session that picks up at once makes the same requests and store writes as main`, async t => {
    assert.deepEqual(await handOver(t, provider), MAIN[provider]);
  });
}
