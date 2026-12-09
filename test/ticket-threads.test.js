const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const discordJs = require('discord.js');
const { ChannelType, PermissionFlagsBits } = discordJs;
const { SurfaceState, READINESS } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { DiscordGateway, waitForRecoveryOperation } = require('../src/discord');
const { recoverThread } = require('../src/discord/thread-enrollment');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { parseArgs, threadOpen, threadArchive } = require('../src/cli');
const { recordTicketThreadOpened } = require('../src/state/ticket-threads');
const { OWNER_EVIDENCE } = require('../src/state/process-owner-evidence');
const { validateFlags } = require('../src/cli/flag-policy');

const NATIVE = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const OTHER = 'f8296579-092b-4503-bf98-1f3c2b6d4913';
const ONE_WEEK_MINUTES = 10080;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-ticket-thread-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile: path.join(dir, 'unused.secret') });
  const bindConductor = (channelId, nativeId) => {
    state.bind({ channelId, guildId: 'guild', provider: 'codex', nativeId, workspace: dir,
      conductorId: `conductor-${channelId}`, repoKey: `repo:${channelId}` }, { intakeCutoff: '0' });
    state.setBindingReadiness(channelId, READINESS.READY, 'fixture ready', state.getBinding(channelId));
  };
  bindConductor('1000', NATIVE);
  const channels = new Map();
  const histories = new Map();
  const creates = [], archives = [], forbidden = [], sends = [], dispatched = [];
  const grants = { create: true, manage: true };
  let nextThreadId = 5000;
  const permissionsFor = () => ({ has: flag =>
    (flag !== PermissionFlagsBits.CreatePublicThreads || grants.create) && (flag !== PermissionFlagsBits.ManageThreads || grants.manage) });
  const historyOf = id => histories.get(id) || [];
  const makeThread = (id, parentId, name, ownerId = 'bot', type = ChannelType.PublicThread) => {
    histories.set(id, []);
    const thread = {
      id, guildId: 'guild', parentId, name, ownerId, type, locked: false, archived: false,
      isThread: () => true, permissionsFor,
      async send(options) { sends.push({ channelId: id, ...options }); thread.archived = false; return { id: `sent-${sends.length}` }; },
      async setArchived(archived) { archives.push({ threadId: id, archived }); thread.archived = archived; return thread; },
      async setLocked() { forbidden.push(`setLocked ${id}`); throw new Error('locking is forbidden'); },
      async edit(options) { forbidden.push(`edit ${id} ${JSON.stringify(options)}`); throw new Error('raw edit is forbidden'); },
      async delete() { forbidden.push(`delete ${id}`); throw new Error('deleting is forbidden'); },
      messages: { async fetch(options) {
        if (typeof options === 'string') return { react: async () => {} };
        const history = historyOf(id);
        if (options.limit === 1 && !options.after) return history.slice(-1);
        return history.filter(message => !options.after || BigInt(message.id) > BigInt(options.after)).slice(0, options.limit);
      } }
    };
    channels.set(id, thread);
    return thread;
  };
  const makeParent = id => {
    const parent = {
      id, guildId: 'guild', type: ChannelType.GuildText, isThread: () => false, permissionsFor,
      threads: {
        async create(options) {
          creates.push({ parentId: id, ...options });
          return makeThread(String(nextThreadId++), id, options.name);
        },
        async fetchActive() {
          return { threads: new Map([...channels.values()]
            .filter(channel => channel.parentId === id && channel.isThread() && !channel.archived && !deleted.has(channel.id))
            .map(channel => [channel.id, channel])) };
        }
      },
      async send(options) { sends.push({ channelId: id, ...options }); return { id: `sent-${sends.length}` }; },
      messages: { async fetch() { return []; } }
    };
    channels.set(id, parent);
    return parent;
  };
  makeParent('1000');
  const deleted = new Set();
  const unknownChannel = () => Object.assign(new Error('Unknown Channel'), { name: 'DiscordAPIError[10003]', status: 404, code: 10003 });
  const client = { user: { id: 'bot' }, on() {}, off() {}, async destroy() {},
    channels: { async fetch(id) { if (deleted.has(id)) throw unknownChannel(); return channels.get(id) || null; } } };
  const onLogin = [];
  class Client {
    constructor() { Object.assign(this, client); }
    async login() { for (const hook of onLogin.splice(0)) hook(); }
  }
  const wakes = [];
  const deps = {
    requireInstalled: () => ({ ...discordJs, Client }),
    readSecret: () => 'disposable',
    print() {},
    requestGatewayRecovery: (_paths, options) => { wakes.push(options); return { requested: true }; }
  };
  const args = (extra = {}) => ({ db: state.dbPath, 'state-dir': dir, 'channel-id': '1000', 'native-id': NATIVE, generation: '1', ...extra });
  const gateway = new DiscordGateway({ state, client, providers: { codex: {
    async dispatch(message) {
      dispatched.push(message);
      recordNativeAcknowledgment(state, { provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation });
      return { status: 'submitted' };
    },
    async observe() { return { text: 'ticket answer' }; }
  } }, recoveryOptions: { ordinaryNativePreflight: async () => true } });
  t.after(async () => { await gateway.stop(); state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, state, channels, histories, creates, archives, forbidden, sends, dispatched, grants, wakes, deps, args, gateway,
    client, bindConductor, makeParent, makeThread, deleted, onLogin };
}

async function settle(f) {
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
}

async function recoverReady(f, threadId) {
  f.gateway.ready = true;
  const recovered = await recoverThread(f.gateway, f.state.getThreadEnrollment(threadId), new AbortController().signal,
    f.gateway.lifecycleEpoch, waitForRecoveryOperation);
  assert.equal(recovered, true);
  assert.equal(f.state.getThreadEnrollment(threadId).state, THREAD_STATES.READY);
}

test('opening a ticket creates one public thread under the bound channel, connected before the command returns', async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'MOB-632' }), f.deps);
  assert.equal(opened.created, true);
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0].parentId, '1000');
  assert.equal(f.creates[0].name, 'MOB-632');
  assert.equal(f.creates[0].type, ChannelType.PublicThread);
  const route = f.state.getMessageRoute(opened.threadId);
  assert.equal(route.enrollment.active, true);
  assert.equal(route.enrollment.parentChannelId, '1000');
  assert.equal(route.binding.nativeId, NATIVE);
  assert.equal(route.binding.generation, 1);
  assert.equal(f.wakes.length, 1);

  const again = await threadOpen(f.args({ ticket: 'MOB-632' }), f.deps);
  assert.equal(again.threadId, opened.threadId);
  assert.equal(again.created, false);
  assert.equal(f.creates.length, 1, 'a second open must not create a second thread');
  const other = await threadOpen(f.args({ ticket: 'MOB-633' }), f.deps);
  assert.notEqual(other.threadId, opened.threadId);
  assert.equal(f.creates.length, 2);
});

test('a thread created before an interrupted open is adopted instead of created twice', async t => {
  const f = fixture(t);
  f.makeThread('4899', '1000', 'MOB-640', 'bot', ChannelType.PrivateThread);
  f.makeThread('4900', '1000', 'MOB-640', 'someone-else');
  const orphan = f.makeThread('4901', '1000', 'MOB-640');
  const opened = await threadOpen(f.args({ ticket: 'MOB-640' }), f.deps);
  assert.equal(opened.threadId, orphan.id);
  assert.equal(opened.created, false);
  assert.equal(f.creates.length, 0);
  assert.equal(f.state.getThreadEnrollment(orphan.id).active, true);
});

test('a ticket thread deleted while the Gateway was stopped is replaced on the next open', async t => {
  const f = fixture(t);
  const first = await threadOpen(f.args({ ticket: 'MOB-649' }), f.deps);
  f.deleted.add(first.threadId);
  assert.equal(f.state.getThreadEnrollment(first.threadId).active, true);
  const second = await threadOpen(f.args({ ticket: 'MOB-649' }), f.deps);
  assert.notEqual(second.threadId, first.threadId);
  assert.equal(second.created, true);
  assert.equal(f.state.getThreadEnrollment(second.threadId).active, true);
  const third = await threadOpen(f.args({ ticket: 'MOB-649' }), f.deps);
  assert.equal(third.threadId, second.threadId);
  assert.equal(f.creates.length, 2);
});

test('a binding that changes while the command waits on Discord stops the open and the archive', async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'MOB-650' }), f.deps);
  const unbindDuringLogin = channelId => f.onLogin.push(() => f.state.unbind(channelId, { expectedBinding: f.state.getBinding(channelId) }));
  unbindDuringLogin('1000');
  await assert.rejects(threadArchive(f.args({ 'thread-id': opened.threadId }), f.deps), /binding changed/);
  assert.deepEqual(f.archives, []);

  f.makeParent('1100');
  f.bindConductor('1100', NATIVE);
  unbindDuringLogin('1100');
  await assert.rejects(threadOpen(f.args({ 'channel-id': '1100', ticket: 'MOB-651' }), f.deps), /binding changed/);
  assert.equal(f.creates.length, 1);

  const rebind = nativeId => f.state.rebind({ channelId: '1000', guildId: 'guild', provider: 'codex', nativeId, workspace: f.dir,
    conductorId: 'conductor-1000', repoKey: 'repo:1000' }, { intakeCutoff: '0' });
  rebind(NATIVE);
  const generation = String(f.state.getBinding('1000').generation);
  f.onLogin.push(() => { f.state.unbind('1000', { expectedBinding: f.state.getBinding('1000') }); rebind(OTHER); });
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-650', generation }), f.deps), /binding changed/);
  assert.equal(f.state.getThreadEnrollment(opened.threadId).active, false, 'a stale caller must not enroll the thread for the new session');
});

test('opens of one ticket run one at a time, and a claim left by a stopped process does not block', async t => {
  const f = fixture(t);
  const outcomes = await Promise.allSettled([threadOpen(f.args({ ticket: 'MOB-653' }), f.deps), threadOpen(f.args({ ticket: 'MOB-653' }), f.deps)]);
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ['fulfilled', 'rejected']);
  assert.match(outcomes.find(outcome => outcome.status === 'rejected').reason.message, /Another thread-open for ticket MOB-653 may still be running/);
  assert.equal(f.creates.length, 1);

  f.state.receipt(null, 'ticket-thread-open-claimed', { channelId: '1000', ticket: 'MOB-654', claimId: 'stopped-process',
    ownerPid: 2147483646, ownerStartTime: null, ownerCommand: null });
  const opened = await threadOpen(f.args({ ticket: 'MOB-654' }), f.deps);
  assert.equal(opened.created, true);
});

test('an open interrupted while Discord creates the thread keeps the ticket locked until its process is gone', async t => {
  const f = fixture(t);
  const parent = f.channels.get('1000');
  const create = parent.threads.create;
  let started;
  const createStarted = new Promise(resolve => { started = resolve; });
  let finishCreate;
  parent.threads.create = options => {
    f.creates.push({ parentId: '1000', ...options });
    started();
    return new Promise(resolve => { finishCreate = () => resolve(f.makeThread('5100', '1000', options.name)); });
  };
  const before = new Set(process.listeners('SIGINT'));
  const interrupted = threadOpen(f.args({ ticket: 'MOB-657' }), f.deps);
  await createStarted;
  process.listeners('SIGINT').find(listener => !before.has(listener))('SIGINT');
  await assert.rejects(interrupted, /stopped/);
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-657' }), f.deps), /may still be running/);
  assert.equal(f.creates.length, 1);

  finishCreate();
  parent.threads.create = create;
  t.mock.method(SurfaceState.prototype, 'directPostOwnerEvidence', () => ({ status: OWNER_EVIDENCE.ABSENT }));
  const adopted = await threadOpen(f.args({ ticket: 'MOB-657' }), f.deps);
  assert.equal(adopted.threadId, '5100');
  assert.equal(adopted.created, false);
  assert.equal(f.creates.length, 1);
});

test('a create Discord refuses releases the ticket for the next open', async t => {
  const f = fixture(t);
  const parent = f.channels.get('1000');
  const create = parent.threads.create;
  parent.threads.create = async () => { throw Object.assign(new Error('Missing Access'), { status: 403, code: 50001 }); };
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-658' }), f.deps), /Missing Access/);
  parent.threads.create = create;
  const opened = await threadOpen(f.args({ ticket: 'MOB-658' }), f.deps);
  assert.equal(opened.created, true);
});

test('a claim whose owner cannot be proven gone refuses the open', async t => {
  const f = fixture(t);
  f.state.receipt(null, 'ticket-thread-open-claimed', { channelId: '1000', ticket: 'MOB-656', claimId: 'unknown-owner',
    ownerPid: 2147483646, ownerStartTime: null, ownerCommand: null });
  t.mock.method(SurfaceState.prototype, 'directPostOwnerEvidence', () => ({ status: OWNER_EVIDENCE.INDETERMINATE }));
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-656' }), f.deps), /may still be running in process 2147483646/);
  assert.equal(f.creates.length, 0);
});

test('after a new bind the same session archives a ticket thread only once it opens the ticket again', async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'MOB-652' }), f.deps);
  f.state.unbind('1000', { expectedBinding: f.state.getBinding('1000') });
  f.state.rebind({ channelId: '1000', guildId: 'guild', provider: 'codex', nativeId: NATIVE, workspace: f.dir,
    conductorId: 'conductor-1000', repoKey: 'repo:1000' }, { intakeCutoff: '0' });
  const generation = String(f.state.getBinding('1000').generation);
  assert.notEqual(generation, '1');
  await assert.rejects(threadArchive(f.args({ 'thread-id': opened.threadId, generation }), f.deps), /not opened by this session/);
  const again = await threadOpen(f.args({ ticket: 'MOB-652', generation }), f.deps);
  assert.equal(again.threadId, opened.threadId);
  const archived = await threadArchive(f.args({ 'thread-id': opened.threadId, generation }), f.deps);
  assert.equal(archived.archived, true);
});

test('a new ticket thread asks Discord for the 7-day auto-archive', async t => {
  const f = fixture(t);
  await threadOpen(f.args({ ticket: 'MOB-641' }), f.deps);
  assert.equal(f.creates[0].autoArchiveDuration, ONE_WEEK_MINUTES);
});

test('opening refuses without the Create Public Threads permission and creates nothing', async t => {
  const f = fixture(t);
  f.grants.create = false;
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-642' }), f.deps), /Create Public Threads/);
  assert.equal(f.creates.length, 0);
  f.grants.create = true;
  const opened = await threadOpen(f.args({ ticket: 'MOB-642' }), f.deps);
  assert.equal(opened.created, true);
});

test('opening refuses a caller that is not the bound session generation', async t => {
  const f = fixture(t);
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-643', generation: '2' }), f.deps), /binding/);
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-643', 'native-id': OTHER }), f.deps), /binding/);
  assert.equal(f.creates.length, 0);
});

test('the opening session archives its thread; nothing deletes or locks it and it stays connected', async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'MOB-644' }), f.deps);
  const archived = await threadArchive(f.args({ 'thread-id': opened.threadId }), f.deps);
  assert.equal(archived.archived, true);
  assert.deepEqual(f.archives, [{ threadId: opened.threadId, archived: true }]);
  assert.deepEqual(f.forbidden, []);
  assert.equal(f.channels.get(opened.threadId).locked, false);
  assert.equal(f.state.getThreadEnrollment(opened.threadId).active, true);

  const reopened = await threadOpen(f.args({ ticket: 'MOB-644' }), f.deps);
  assert.equal(reopened.threadId, opened.threadId, 'reopening an archived ticket returns its thread');
  assert.equal(f.creates.length, 1);
});

test('archiving refuses another binding\'s thread, a thread the session did not open, a stale caller and a missing permission', async t => {
  const f = fixture(t);
  f.makeParent('1100');
  f.bindConductor('1100', OTHER);
  const foreign = await threadOpen(f.args({ 'channel-id': '1100', 'native-id': OTHER, ticket: 'MOB-645' }), f.deps);
  const notUnderBinding = /not opened as a ticket thread under this binding/;
  await assert.rejects(threadArchive(f.args({ 'thread-id': foreign.threadId }), f.deps), notUnderBinding);

  const enrolledByHand = f.makeThread('4800', '1000', 'operator thread', 'operator');
  f.state.enrollThread({ threadId: enrolledByHand.id, parentChannelId: '1000', guildId: 'guild', adoptionCutoff: '0' }, f.state.getBinding('1000'));
  await assert.rejects(threadArchive(f.args({ 'thread-id': enrolledByHand.id }), f.deps), notUnderBinding);

  const earlierSession = f.makeThread('4850', '1000', 'MOB-648');
  recordTicketThreadOpened(f.state, { ...f.state.getBinding('1000'), nativeId: OTHER }, { ticket: 'MOB-648', threadId: earlierSession.id, created: true });
  await assert.rejects(threadArchive(f.args({ 'thread-id': earlierSession.id }), f.deps), /not opened by this session/);

  const own = await threadOpen(f.args({ ticket: 'MOB-646' }), f.deps);
  await assert.rejects(threadArchive(f.args({ 'thread-id': own.threadId, generation: '2' }), f.deps), /binding/);
  f.grants.manage = false;
  await assert.rejects(threadArchive(f.args({ 'thread-id': own.threadId }), f.deps), /Manage Threads/);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.forbidden, []);
});

test('after an archive a new message reopens the thread for the same session with no replay', async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'MOB-647' }), f.deps);
  const thread = f.channels.get(opened.threadId);
  await recoverReady(f, opened.threadId);
  const message = id => ({ id, guildId: 'guild', channelId: thread.id, content: `operator ${id}`, author: { id: 'operator', bot: false }, channel: thread });
  const first = message('6000');
  f.histories.get(thread.id).push(first);
  f.gateway.boundMessage(first);
  await settle(f);
  assert.deepEqual(f.dispatched.map(entry => entry.id), ['6000']);

  await threadArchive(f.args({ 'thread-id': thread.id }), f.deps);
  assert.equal(thread.archived, true);
  await recoverReady(f, thread.id);
  await settle(f);
  assert.deepEqual(f.dispatched.map(entry => entry.id), ['6000'], 'recovering the archived thread replays nothing');
  const later = message('6100');
  thread.archived = false;
  f.histories.get(thread.id).push(later);
  f.gateway.boundMessage(later);
  await settle(f);
  assert.deepEqual(f.dispatched.map(entry => entry.id), ['6000', '6100']);
  assert.deepEqual(f.dispatched.map(entry => [entry.nativeId, entry.generation]), [[NATIVE, 1], [NATIVE, 1]]);
  assert.ok(f.sends.some(sent => sent.channelId === thread.id && sent.content === 'ticket answer'));
  assert.ok(f.sends.every(sent => sent.channelId !== '1000'));
});

test('the runtime reference documents runnable open and archive commands, the close prompt and the auto-archive', () => {
  const reference = fs.readFileSync(path.join(__dirname, '..', 'docs', 'runtime-reference.md'), 'utf8');
  const section = reference.split('### One thread per ticket')[1].split('\n## ')[0];
  const commands = [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map(([, block]) => block.replace(/\\\n/g, ' ')
    .split(/\s+/).filter(Boolean).map(token => token.replace(/^"|"$/g, '')));
  assert.deepEqual(commands.map(tokens => tokens[tokens.indexOf('src/cli.js') + 1]), ['thread-open', 'thread-archive']);
  for (const tokens of commands) {
    const parsed = parseArgs(tokens.slice(tokens.indexOf('src/cli.js') + 1));
    validateFlags(parsed);
  }
  assert.match(section, /decision-present/);
  assert.match(section, /7 days/);
});

test('the ticket thread commands and the thread target of the post commands are accepted flags', () => {
  validateFlags({ command: 'thread-open', args: { 'channel-id': '1', 'native-id': NATIVE, generation: '1', ticket: 'MOB-1' } });
  validateFlags({ command: 'thread-archive', args: { 'channel-id': '1', 'native-id': NATIVE, generation: '1', 'thread-id': '2' } });
  for (const command of ['post', 'claude-post', 'ordinary-post', 'ordinary-claude-post']) {
    validateFlags({ command, args: { 'native-id': NATIVE, generation: '1', 'thread-id': '2', 'text-file': 'x', 'dedupe-key': 'k' } });
  }
  assert.throws(() => validateFlags({ command: 'thread-archive', args: { 'thread-id': '2', ticket: 'MOB-1' } }), /unknown --ticket/);
});
