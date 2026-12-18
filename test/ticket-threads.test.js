const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const discordJs = require('discord.js');
const { ChannelType, MessageType, PermissionFlagsBits } = discordJs;
const { SurfaceState, READINESS, RECOVERY_LIMITS } = require('../src/state');
const { THREAD_STATES } = require('../src/state/thread-enrollment');
const { DiscordGateway, waitForRecoveryOperation } = require('../src/discord');
const { recoverThread } = require('../src/discord/thread-enrollment');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { parseArgs, threadOpen, threadArchive } = require('../src/cli');
const { OPERATOR_MEMBERSHIP } = require('../src/cli/ticket-thread-commands');
const { findTicketThread, findTicketThreadById, recordTicketThreadOpened, TICKET_THREAD_RECEIPT_KINDS } = require('../src/state/ticket-threads');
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
  const grants = { create: true, manage: true, threadSend: true };
  // One counter for threads and notices, so a notice sorts after its thread and before later messages, as on Discord.
  let nextDiscordId = 5000;
  const permissionsFor = () => ({ has: flag =>
    (flag !== PermissionFlagsBits.CreatePublicThreads || grants.create) && (flag !== PermissionFlagsBits.ManageThreads || grants.manage) &&
    (flag !== PermissionFlagsBits.SendMessagesInThreads || grants.threadSend) });
  const historyOf = id => histories.get(id) || [];
  const threadMembers = new Map(), memberAdds = [], memberChecks = [];
  const unknownMember = () => Object.assign(new Error('Unknown Member'), { name: 'DiscordAPIError[10007]', status: 404, code: 10007 });
  // Discord's add notice: type 1, no text, written by whoever added the member.
  const addNotice = threadId => ({ id: String(nextDiscordId++), type: MessageType.RecipientAdd, guildId: 'guild', channelId: threadId,
    content: '', author: { id: 'bot', bot: true }, channel: channels.get(threadId) });
  const memberApi = {
    async fetch(threadId, userId) {
      if (deleted.has(threadId)) throw unknownChannel();
      if (!threadMembers.get(threadId)?.has(userId)) throw unknownMember();
      return { id: userId };
    },
    async add(threadId, userId) {
      memberAdds.push({ threadId, userId });
      threadMembers.set(threadId, new Set([...(threadMembers.get(threadId) || []), userId]));
      historyOf(threadId).push(addNotice(threadId));
      return userId;
    }
  };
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
      members: {
        fetch(options) { memberChecks.push({ threadId: id, ...options }); return memberApi.fetch(id, options.member); },
        add: userId => client.rest.options.makeRequest(
          `https://fixture.invalid${discordJs.Routes.threadMembers(id, userId)}`, { method: 'PUT' }
        )
      },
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
          return makeThread(String(nextDiscordId++), id, options.name);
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
    rest: { options: { async makeRequest(url) {
      const [, , threadId, , userId] = new URL(url).pathname.split('/');
      await memberApi.add(threadId, userId);
      return new Response(null, { status: 204 });
    } } },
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
    client, bindConductor, makeParent, makeThread, deleted, onLogin, threadMembers, memberAdds, memberChecks, memberApi, addNotice };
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

test('#659 A3 a binding change during the archive request prevents an archive record', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'T-659' }), f.deps);
  const thread = f.channels.get(opened.threadId);
  const setArchived = thread.setArchived;
  thread.setArchived = async archived => {
    await setArchived(archived);
    f.state.rebind({ ...f.state.getBinding('1000'), nativeId: OTHER }, { intakeCutoff: '0' });
    return thread;
  };

  const outcome = await threadArchive(f.args({ 'thread-id': thread.id }), f.deps)
    .then(result => ({ result }), error => ({ error: error.message }));
  assert.equal(thread.archived, true, 'Discord accepted the archive');
  const receipts = f.state.db.prepare('SELECT COUNT(*) AS total FROM receipts WHERE kind=?');
  assert.equal(receipts.get(TICKET_THREAD_RECEIPT_KINDS.ARCHIVED).total, 0, 'the stale binding did not record the archive');
  assert.match(outcome.error, /binding changed while the command waited on Discord/);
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

  const own = await threadOpen(f.args({ ticket: 'MOB-646' }), f.deps);
  await assert.rejects(threadArchive(f.args({ 'thread-id': own.threadId, generation: '2' }), f.deps), /binding/);
  f.grants.manage = false;
  await assert.rejects(threadArchive(f.args({ 'thread-id': own.threadId }), f.deps), /Manage Threads/);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.forbidden, []);

  const earlierSession = f.makeThread('4850', '1000', 'MOB-648');
  recordTicketThreadOpened(f.state, f.state.getBinding('1000'), { ticket: 'MOB-648', threadId: earlierSession.id, created: true });
  f.state.unbind('1100', { expectedBinding: f.state.getBinding('1100') });
  rebindTicket(f);
  await assert.rejects(threadArchive(f.args({ 'thread-id': earlierSession.id, 'native-id': OTHER, generation: '2' }), f.deps),
    /not opened by this session/);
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

const operatorNotices = (f, threadId) => f.histories.get(threadId).filter(message => message.type === MessageType.RecipientAdd);
const rejectedIntake = (f, id) => f.state.db.prepare(
  "SELECT 1 FROM receipts WHERE kind='intake-rejected' AND json_extract(detail, '$.discordId')=?").get(id);

test('M1 an open that creates or adopts a thread adds the operator once the thread is recorded and enrolled', async t => {
  const f = fixture(t);
  const atAdd = [];
  const add = f.memberApi.add;
  f.memberApi.add = (threadId, userId) => {
    atAdd.push({ recorded: Boolean(findTicketThreadById(f.state, '1000', threadId)), enrolled: f.state.getThreadEnrollment(threadId)?.active });
    return add(threadId, userId);
  };
  const created = await threadOpen(f.args({ ticket: 'MOB-660' }), f.deps);
  f.makeThread('4901', '1000', 'MOB-661');
  const adopted = await threadOpen(f.args({ ticket: 'MOB-661' }), f.deps);
  assert.deepEqual(f.memberAdds, [{ threadId: created.threadId, userId: 'operator' }, { threadId: '4901', userId: 'operator' }]);
  assert.deepEqual(atAdd, [{ recorded: true, enrolled: true }, { recorded: true, enrolled: true }]);
  assert.equal(created.created, true);
  assert.equal(adopted.created, false);
  for (const opened of [created, adopted]) assert.deepEqual(opened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'not-attempted' });
});

test('M2 the open posts nothing, and the notice Discord writes for the add never reaches the session', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const opened = await threadOpen(f.args({ ticket: 'MOB-662' }), f.deps);
  assert.deepEqual(f.memberAdds.map(entry => entry.userId), ['operator']);
  assert.deepEqual(f.sends, [], 'the open itself posts nothing, so it mentions nobody');
  const thread = f.channels.get(opened.threadId);
  const [notice] = operatorNotices(f, thread.id);
  const assertRefused = id => {
    assert.equal(f.state.getMessage(id), null, `notice ${id} was taken in`);
    assert.ok(rejectedIntake(f, id), `no intake rejection recorded for notice ${id}`);
  };
  await recoverReady(f, thread.id);
  assertRefused(notice.id);
  const live = { ...f.addNotice(thread.id), content: 'bot added operator to the thread' };
  f.gateway.boundMessage(live);
  await Promise.all([...f.gateway.inFlight]);
  assertRefused(live.id);
  const later = { id: '7000', type: MessageType.Default, guildId: 'guild', channelId: thread.id, content: 'operator 7000',
    author: { id: 'operator', bot: false }, channel: thread };
  f.histories.get(thread.id).push(later);
  f.gateway.boundMessage(later);
  await settle(f);
  assert.deepEqual(f.dispatched.map(entry => entry.id), ['7000']);
  const enrollment = f.state.getThreadEnrollment(thread.id);
  assert.equal(enrollment.state, THREAD_STATES.READY);
  assert.equal(enrollment.lastAcceptedId, '7000');
});

test('M3 opening the ticket again asks Discord and adds the operator only when they are not a member', async t => {
  const f = fixture(t);
  const first = await threadOpen(f.args({ ticket: 'MOB-663' }), f.deps);
  const again = await threadOpen(f.args({ ticket: 'MOB-663' }), f.deps);
  assert.equal(f.memberAdds.length, 1);
  assert.equal(operatorNotices(f, first.threadId).length, 1, 'a repeat open writes no second notice');
  assert.deepEqual(again.operatorMembership, { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER, reopen: 'not-attempted' });
  assert.deepEqual(f.memberChecks.map(check => [check.member, check.force]), [['operator', true], ['operator', true]]);
  f.threadMembers.get(first.threadId).delete('operator');
  const afterLeaving = await threadOpen(f.args({ ticket: 'MOB-663' }), f.deps);
  assert.equal(f.memberAdds.length, 2);
  assert.deepEqual(afterLeaving.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'not-attempted' });
});

test('M4 an add that cannot happen leaves the thread created, recorded and enrolled, and the result says why', async t => {
  const f = fixture(t);
  const assertRecorded = (opened, ticket) => {
    assert.equal(f.state.getThreadEnrollment(opened.threadId).active, true);
    assert.equal(findTicketThread(f.state, '1000', ticket).threadId, opened.threadId);
  };
  const assertOpenedWithout = (opened, ticket, reason) => {
    assertRecorded(opened, ticket);
    assert.equal(opened.operatorMembership.status, OPERATOR_MEMBERSHIP.NOT_ADDED);
    assert.match(opened.operatorMembership.reason, reason);
  };
  const add = f.memberApi.add;
  f.memberApi.add = async () => { throw Object.assign(new Error('Unknown Member'), { status: 404, code: 10007 }); };
  const operatorGone = await threadOpen(f.args({ ticket: 'MOB-664' }), f.deps);
  assert.equal(operatorGone.created, true);
  assertOpenedWithout(operatorGone, 'MOB-664', /Unknown Member/);
  f.memberApi.add = add;

  const fetch = f.memberApi.fetch;
  f.memberApi.fetch = async () => { throw Object.assign(new Error('Internal Server Error'), { status: 500 }); };
  const unanswered = await threadOpen(f.args({ ticket: 'MOB-665' }), f.deps);
  assertRecorded(unanswered, 'MOB-665');
  assert.deepEqual(f.memberAdds, [{ threadId: unanswered.threadId, userId: 'operator' }]);
  assert.equal(unanswered.operatorMembership.status, OPERATOR_MEMBERSHIP.ADD_SENT);
  assert.equal(unanswered.operatorMembership.reopen, 'not-attempted');
  assert.match(unanswered.operatorMembership.reason, /Internal Server Error.*Membership before the add is unknown/);
  f.memberApi.fetch = fetch;

  f.grants.threadSend = false;
  assertOpenedWithout(await threadOpen(f.args({ ticket: 'MOB-664' }), f.deps), 'MOB-664', /Send Messages in Threads/);
  assert.deepEqual(f.memberAdds, [{ threadId: unanswered.threadId, userId: 'operator' }]);
});

test('#784 a first 503 on an active thread sends the add without reopening', async t => {
  const f = fixture(t);
  const thread = f.makeThread('4901', '1000', 'T-784');
  f.memberApi.fetch = async () => { throw Object.assign(new Error('Membership read unavailable'), { status: 503 }); };

  const opened = await threadOpen(f.args({ ticket: 'T-784' }), f.deps);

  assert.equal(opened.threadId, thread.id);
  assert.deepEqual(f.memberAdds, [{ threadId: thread.id, userId: 'operator' }]);
  assert.deepEqual(f.archives, []);
  assert.equal(opened.operatorMembership.status, OPERATOR_MEMBERSHIP.ADD_SENT);
  assert.equal(opened.operatorMembership.reopen, 'not-attempted');
  assert.match(opened.operatorMembership.reason, /Membership read unavailable.*Membership before the add is unknown/);
});

test('#784 a first 403 on an active thread sends no add', async t => {
  const f = fixture(t);
  f.memberApi.fetch = async () => { throw Object.assign(new Error('Missing Access'), { status: 403 }); };

  const opened = await threadOpen(f.args({ ticket: 'T-784' }), f.deps);

  assert.deepEqual(f.memberAdds, []);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(opened.operatorMembership, {
    status: OPERATOR_MEMBERSHIP.NOT_ADDED, reopen: 'not-attempted', reason: 'Missing Access'
  });
});

test('#784 a first read failure sends no write if the refreshed thread is archived', async t => {
  const f = fixture(t);
  const thread = f.makeThread('4901', '1000', 'T-784');
  f.memberApi.fetch = async () => { throw Object.assign(new Error('Membership read unavailable'), { status: 503 }); };
  const fetchChannel = f.client.channels.fetch;
  f.client.channels.fetch = async (id, options) => {
    if (id === thread.id && options?.force && f.memberChecks.length === 1) thread.archived = true;
    return fetchChannel(id, options);
  };

  const opened = await threadOpen(f.args({ ticket: 'T-784' }), f.deps);

  assert.equal(thread.archived, true);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);
  assert.equal(opened.operatorMembership.status, OPERATOR_MEMBERSHIP.NOT_ADDED);
  assert.equal(opened.operatorMembership.reopen, 'not-attempted');
});

test('#784 reports both failures when the first active read and the add fail', async t => {
  const f = fixture(t);
  f.memberApi.fetch = async () => { throw Object.assign(new Error('Membership read unavailable'), { status: 503 }); };
  const requests = [];
  f.memberApi.add = async (threadId, userId) => {
    requests.push({ threadId, userId });
    throw Object.assign(new Error('Missing Access'), { status: 403 });
  };

  const opened = await threadOpen(f.args({ ticket: 'T-784' }), f.deps);

  assert.deepEqual(requests, [{ threadId: opened.threadId, userId: 'operator' }]);
  assert.equal(f.threadMembers.has(opened.threadId), false);
  assert.equal(opened.operatorMembership.status, OPERATOR_MEMBERSHIP.NOT_ADDED);
  assert.equal(opened.operatorMembership.reopen, 'not-attempted');
  assert.match(opened.operatorMembership.reason, /Membership read unavailable.*add failed.*Missing Access/i);
});

test('M4 an add whose answer is lost says the operator may be a member, and the next open finds the member', async t => {
  const f = fixture(t);
  const add = f.memberApi.add;
  f.memberApi.add = async (threadId, userId) => {
    await add(threadId, userId);
    throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  };
  const lost = await threadOpen(f.args({ ticket: 'MOB-667' }), f.deps);
  assert.equal(lost.operatorMembership.status, OPERATOR_MEMBERSHIP.NOT_ADDED);
  assert.match(lost.operatorMembership.reason, /may or may not be a member/);
  f.memberApi.add = add;
  const again = await threadOpen(f.args({ ticket: 'MOB-667' }), f.deps);
  assert.deepEqual(again.operatorMembership, { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER, reopen: 'not-attempted' });
  assert.equal(operatorNotices(f, lost.threadId).length, 1);
});

async function archivedFixture(t, { member = false } = {}) {
  const f = fixture(t);
  const args = f.args({ ticket: 'T-659' });
  const initial = await threadOpen(args, f.deps);
  const thread = f.channels.get(initial.threadId);
  if (!member) f.threadMembers.get(thread.id).delete('operator');
  await threadArchive(f.args({ 'thread-id': thread.id }), f.deps);
  f.archives.length = 0;
  f.memberChecks.length = 0;
  f.memberAdds.length = 0;
  return { f, args, thread };
}

function rebindTicket(f, nativeId = OTHER) {
  return f.state.rebind({ ...f.state.getBinding('1000'), nativeId }, { intakeCutoff: '0' });
}

test('#659 A1 plain open reopens the same archived ticket and adds the missing operator once', async t => {
  const { f, args, thread } = await archivedFixture(t);
  f.grants.manage = false;
  const reopened = await threadOpen(args, f.deps);
  assert.deepEqual(reopened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'confirmed' });
  assert.equal(reopened.threadId, thread.id);
  assert.equal(f.creates.length, 1);
  assert.equal(thread.archived, false);
  assert.deepEqual(f.archives.map(call => call.archived), [false]);
  assert.equal(f.memberChecks.length, 2);
  assert.deepEqual(f.memberAdds, [{ threadId: thread.id, userId: 'operator' }]);

  const repeat = await threadOpen(args, f.deps);
  assert.deepEqual(repeat.operatorMembership, { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER, reopen: 'not-attempted' });
  assert.equal(f.memberAdds.length, 1);
});

test('#659 A1 archived tickets with a member stay archived', async t => {
  const { f, args, thread } = await archivedFixture(t, { member: true });
  const opened = await threadOpen(args, f.deps);
  assert.deepEqual(opened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER, reopen: 'not-attempted' });
  assert.equal(thread.archived, true);
  assert.equal(f.memberChecks.length, 1);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);
});

for (const [description, code, archived] of [
  ['an archived thread gets a code-less 404', undefined, true],
  ['an archived thread gets Unknown User', 10013, true],
  ['an active thread gets a code-less 404', undefined, false]
]) {
  test(`#659 round 3 F1 ${description} on the first membership read`, async t => {
    const { f, args, thread } = await archivedFixture(t);
    thread.archived = archived;
    const message = code === 10013 ? 'Unknown User' : 'Not Found';
    const error = Object.assign(new Error(message), { status: 404 });
    if (code !== undefined) error.code = code;
    f.memberApi.fetch = async () => { throw error; };

    const opened = await threadOpen(args, f.deps);
    assert.deepEqual(f.archives, []);
    assert.deepEqual(f.memberAdds, []);
    assert.equal(thread.archived, archived);
    assert.equal(f.memberChecks.length, 1);
    assert.deepEqual(opened.operatorMembership, {
      status: OPERATOR_MEMBERSHIP.NOT_ADDED,
      reopen: 'not-attempted',
      reason: `Discord returned ${message}, so the command could not check operator membership. Open the ticket again to check.`
    });
  });
}

test('#659 round 3 F1 a code-less 404 after reopen sends no add', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const fetch = f.memberApi.fetch;
  f.memberApi.fetch = async (...args) => {
    if (f.memberChecks.length === 2) throw Object.assign(new Error('Not Found'), { status: 404 });
    return fetch(...args);
  };

  const opened = await threadOpen(args, f.deps);
  assert.deepEqual(f.memberAdds, []);
  assert.equal(thread.archived, false);
  assert.equal(f.memberChecks.length, 2);
  assert.deepEqual(opened.operatorMembership, {
    status: OPERATOR_MEMBERSHIP.NOT_ADDED,
    reopen: 'confirmed',
    reason: 'Discord returned Not Found, so the command could not check operator membership. Open the ticket again to check.'
  });
});

for (const [failure, readError] of [
  ['server error', Object.assign(new Error('Internal Server Error'), { status: 500 })],
  ['rate limit', Object.assign(new Error('RateLimitError[/channels/:id/thread-members/:id]'), { name: 'RateLimitError' })],
  ['timeout', Object.assign(new Error('Membership request timed out'), { name: 'TimeoutError' })],
  ['network error', new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })]
]) {
  test(`#784 sends the add after a ${failure} reading membership after reopen`, async t => {
    const { f, args, thread } = await archivedFixture(t);
    const fetch = f.memberApi.fetch;
    f.memberApi.fetch = async (...params) => {
      if (f.memberChecks.length === 2) throw readError;
      return fetch(...params);
    };
    const printed = [];

    const opened = await threadOpen(args, { ...f.deps, print: result => printed.push(result) });

    assert.deepEqual(f.memberAdds, [{ threadId: thread.id, userId: 'operator' }]);
    assert.deepEqual(printed, [opened]);
    assert.equal(opened.operatorMembership.status, 'add-sent');
    assert.equal(opened.operatorMembership.reopen, 'confirmed');
    assert.match(opened.operatorMembership.reason, /membership before the add is unknown/i);
  });
}

test('#784 reports both failures when the membership read after reopen and the add fail', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const fetch = f.memberApi.fetch;
  f.memberApi.fetch = async (...params) => {
    if (f.memberChecks.length === 2) throw Object.assign(new Error('Membership read unavailable'), { status: 503 });
    return fetch(...params);
  };
  const requests = [];
  f.memberApi.add = async (threadId, userId) => {
    requests.push({ threadId, userId });
    throw Object.assign(new Error('Missing Access'), { status: 403 });
  };

  const opened = await threadOpen(args, f.deps);

  assert.deepEqual(requests, [{ threadId: thread.id, userId: 'operator' }]);
  assert.equal(f.threadMembers.get(thread.id).has('operator'), false);
  assert.equal(opened.operatorMembership.status, OPERATOR_MEMBERSHIP.NOT_ADDED);
  assert.equal(opened.operatorMembership.reopen, 'confirmed');
  assert.match(opened.operatorMembership.reason, /Membership read unavailable.*add failed.*Missing Access/i);
});

test('#659 F1 an archived lookup refusal and an add refusal after reopen print different outcomes', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const printed = [];
  const deps = { ...f.deps, print: result => printed.push(result.operatorMembership) };
  const fetch = f.memberApi.fetch;
  const missingAccess = Object.assign(new Error('Missing Access'), { status: 403 });
  f.memberApi.fetch = async () => { throw missingAccess; };
  await threadOpen(args, deps);
  assert.equal(thread.archived, true);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);

  f.memberApi.fetch = fetch;
  let attempts = 0;
  f.memberApi.add = async () => { attempts++; throw missingAccess; };
  await threadOpen(args, deps);
  assert.deepEqual(printed, [
    { status: OPERATOR_MEMBERSHIP.NOT_ADDED, reason: 'Missing Access', reopen: 'not-attempted' },
    { status: OPERATOR_MEMBERSHIP.NOT_ADDED, reason: 'Missing Access', reopen: 'confirmed' }
  ]);
  assert.equal(thread.archived, false);
  assert.equal(attempts, 1);
});

test('#659 F1 a failed first membership read sends no write', async t => {
  const { f, args, thread } = await archivedFixture(t);
  f.memberApi.fetch = async () => { throw Object.assign(new Error('503 Service Unavailable'), { status: 503 }); };
  const opened = await threadOpen(args, f.deps);
  assert.equal(opened.operatorMembership.reopen, 'not-attempted');
  assert.match(opened.operatorMembership.reason, /503 Service Unavailable.*could not check operator membership/);
  assert.equal(thread.archived, true);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);
});

test('#659 F1 a local deadline before reopen says no request was sent', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const now = Date.now();
  let expired = false;
  t.mock.method(Date, 'now', () => expired ? now + 31_000 : now);
  const fetch = f.memberApi.fetch;
  f.memberApi.fetch = (...args) => { expired = true; return fetch(...args); };

  const opened = await threadOpen(args, f.deps);
  assert.equal(opened.operatorMembership.reopen, 'not-attempted');
  assert.equal(opened.operatorMembership.reason, 'Ticket thread open deadline exceeded. No reopen request was sent.');
  assert.equal(thread.archived, true);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);
});

test('#659 F1 a 503 on reopen leaves archive state uncertain and sends no add', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const setArchived = thread.setArchived;
  thread.setArchived = async archived => {
    await setArchived(archived);
    throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
  };
  const opened = await threadOpen(args, f.deps);
  assert.equal(opened.operatorMembership.reopen, 'unknown');
  assert.match(opened.operatorMembership.reason, /503 Service Unavailable.*thread may or may not be active/);
  assert.doesNotMatch(opened.operatorMembership.reason, /may or may not be a member/);
  assert.equal(thread.archived, false);
  assert.deepEqual(f.memberAdds, []);
  const resumed = await threadOpen(args, f.deps);
  assert.deepEqual(resumed.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'not-attempted' });
  assert.deepEqual(f.archives, [{ threadId: thread.id, archived: false }]);
});

test('#659 F1 a reopen that outlasts the deadline cannot start another request', { timeout: 5000 }, async t => {
  const { f, args, thread } = await archivedFixture(t);
  const setArchived = thread.setArchived;
  let finishReopen;
  let enteredReopen;
  const entered = new Promise(resolve => { enteredReopen = resolve; });
  thread.setArchived = async archived => {
    await setArchived(archived);
    return new Promise(resolve => {
      finishReopen = () => resolve(thread);
      enteredReopen();
    });
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = threadOpen(args, f.deps);
  // If a regression never starts the PATCH, report its returned result.
  assert.equal(await Promise.race([entered.then(() => 'PATCH'), pending.then(result => result.operatorMembership)]), 'PATCH');
  t.mock.timers.tick(31_000);
  const opened = await pending;
  finishReopen();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.operatorMembership.reopen, 'unknown');
  assert.match(opened.operatorMembership.reason, /deadline exceeded.*thread may or may not be active/);
  assert.equal(thread.archived, false);
  assert.equal(f.memberChecks.length, 1);
  assert.deepEqual(f.memberAdds, []);
});

// Node can run a timer while Date.now() still reads a millisecond before its due time, and also run it late.
for (const [timing, skew] of [['one millisecond early', 1], ['one millisecond late', -1]]) {
  test(`#854 a reopen answered after a deadline timer ${timing} sends no membership read and no add`, { timeout: 5000 }, async t => {
    const { f, args, thread } = await archivedFixture(t);
    const setArchived = thread.setArchived;
    const entered = Promise.withResolvers();
    const answer = Promise.withResolvers();
    thread.setArchived = async archived => {
      await setArchived(archived);
      entered.resolve();
      await answer.promise;
      return thread;
    };
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const mockedNow = Date.now;
    let behind = 0;
    t.mock.method(Date, 'now', () => mockedNow() - behind);
    const pending = threadOpen(args, f.deps);
    assert.equal(await Promise.race([entered.promise.then(() => 'PATCH'), pending.then(result => result.operatorMembership)]), 'PATCH');
    behind = skew;
    t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs);
    // The reopen answer arrives on a later turn, while the clock still reads the same millisecond.
    await new Promise(resolve => setImmediate(resolve));
    answer.resolve();
    const opened = await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened.operatorMembership, { status: 'not-added', reopen: 'unknown',
      reason: 'No answer from Discord (Discord recovery deadline exceeded), so the thread may or may not be active. Open the ticket again to check.' });
    assert.deepEqual(f.archives, [{ threadId: thread.id, archived: false }]);
    assert.equal(f.memberChecks.length, 1);
    assert.deepEqual(f.memberAdds, []);
  });
}

test('#659 F2 a fresh active and unlocked thread skips the reopen and its permission check', async t => {
  const { f, args, thread } = await archivedFixture(t);
  f.grants.manage = false;
  const fetchChannel = f.client.channels.fetch;
  const stale = { ...thread, archived: true, locked: true };
  let reads = 0;
  f.client.channels.fetch = (id, options) => {
    if (id !== thread.id) return fetchChannel(id, options);
    reads++;
    if (options?.force) {
      assert.equal(f.memberChecks.length, 1, 'the fresh read follows confirmed nonmembership');
      return fetchChannel(id, options);
    }
    return Promise.resolve(stale);
  };
  await thread.send({ content: 'A post resumes the ticket' });
  const opened = await threadOpen(args, f.deps);
  assert.deepEqual(opened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'not-attempted' });
  assert.equal(reads, 2);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, [{ threadId: thread.id, userId: 'operator' }]);
});

test('#659 F2 an already enrolled locked thread reaches the Manage Threads check', async t => {
  const { f, args, thread } = await archivedFixture(t);
  thread.locked = true;
  f.grants.manage = false;
  const refused = await threadOpen(args, f.deps);
  assert.equal(refused.operatorMembership.reopen, 'not-attempted');
  assert.match(refused.operatorMembership.reason, /Manage Threads/);
  assert.equal(thread.archived, true);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);

  f.grants.manage = true;
  const reopened = await threadOpen(args, f.deps);
  assert.deepEqual(reopened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'confirmed' });
  assert.equal(thread.archived, false);
});

test('#659 F4 rebind after the fresh thread read prevents the reopen', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const fetchChannel = f.client.channels.fetch;
  f.client.channels.fetch = async (id, options) => {
    const result = await fetchChannel(id, options);
    if (id === thread.id && options?.force) rebindTicket(f);
    return result;
  };
  await assert.rejects(threadOpen(args, f.deps), /binding changed/);
  assert.equal(thread.archived, true);
  assert.deepEqual(f.archives, []);
  assert.deepEqual(f.memberAdds, []);
});

test('#659 F4 rebinding during an accepted reopen prevents even the second membership read', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const setArchived = thread.setArchived;
  thread.setArchived = async archived => {
    await setArchived(archived);
    rebindTicket(f);
    return thread;
  };

  await assert.rejects(threadOpen(args, f.deps), error => {
    const bindingChanged = 'The binding changed while the command waited on Discord';
    assert.equal(error.message, `${bindingChanged}. The thread was reopened.`);
    assert.equal(error.cause?.message, bindingChanged);
    return true;
  });
  assert.equal(thread.archived, false);
  assert.equal(f.memberChecks.length, 1);
  assert.deepEqual(f.memberAdds, []);
});

for (const [stage, expected, added] of [
  ['after reopen', 'Ticket thread open stopped. No add request was sent. The thread was reopened.', false],
  ['during reopen', 'Ticket thread open stopped. No add request was sent. The thread may have been reopened.', false],
  ['during add', 'Discord recovery was stopped. The add request was sent, and the operator may or may not be a member. The thread was reopened.', true]
]) {
  test(`#659 round 3 F2 stop ${stage} reports the request outcomes`, async t => {
    const { f, args, thread } = await archivedFixture(t);
    const previous = new Set(process.listeners('SIGINT'));
    const stop = () => {
      const handler = process.listeners('SIGINT').find(listener => !previous.has(listener));
      assert.ok(handler);
      handler();
    };
    if (stage === 'during reopen') {
      const setArchived = thread.setArchived;
      thread.setArchived = async (...args) => {
        const reopened = await setArchived(...args);
        stop();
        return reopened;
      };
    }
    if (stage === 'after reopen') {
      const fetch = f.memberApi.fetch;
      f.memberApi.fetch = (...args) => {
        if (f.memberChecks.length === 2) stop();
        return fetch(...args);
      };
    }
    if (stage === 'during add') {
      const add = f.memberApi.add;
      f.memberApi.add = async (...args) => {
        const member = await add(...args);
        stop();
        return member;
      };
    }

    await assert.rejects(threadOpen(args, f.deps), error => {
      assert.equal(error.message, expected);
      assert.equal(error.cause?.message, 'Discord recovery was stopped');
      return true;
    });
    assert.equal(thread.archived, false);
    assert.equal(f.memberAdds.length, Number(added));
    assert.equal(f.memberChecks.length, stage === 'during reopen' ? 1 : 2);
  });
}

test('#659 F4 a reopen response still showing archived prevents a membership read or add', async t => {
  const { f, args, thread } = await archivedFixture(t);
  let attempts = 0;
  thread.setArchived = async () => { attempts++; return thread; };
  const opened = await threadOpen(args, f.deps);
  assert.equal(opened.operatorMembership.reopen, 'unknown');
  assert.match(opened.operatorMembership.reason, /did not confirm the thread reopened/);
  assert.equal(attempts, 1);
  assert.equal(f.memberChecks.length, 1);
  assert.deepEqual(f.memberAdds, []);
});

test('#659 A1 the operator joining during a reopen does not trigger another add', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const setArchived = thread.setArchived;
  thread.setArchived = async archived => {
    await setArchived(archived);
    f.threadMembers.get(thread.id).add('operator');
    return thread;
  };

  const reopened = await threadOpen(args, f.deps);
  assert.deepEqual(reopened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER, reopen: 'confirmed' });
  assert.equal(thread.archived, false);
  assert.equal(f.memberChecks.length, 2);
  assert.deepEqual(f.memberAdds, []);
});

test('#659 F4 rebind on the second membership read prevents the add', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const fetch = f.memberApi.fetch;
  f.memberApi.fetch = (...args) => {
    if (f.memberChecks.length === 2) rebindTicket(f);
    return fetch(...args);
  };
  await assert.rejects(threadOpen(args, f.deps), /binding changed/);
  assert.equal(thread.archived, false);
  assert.equal(f.memberChecks.length, 2);
  assert.deepEqual(f.memberAdds, []);
});

test('#659 F1 a 503 after the reopened thread accepts the add leaves membership uncertain', async t => {
  const { f, args, thread } = await archivedFixture(t);
  const add = f.memberApi.add;
  f.memberApi.add = async (...args) => {
    await add(...args);
    throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
  };
  const opened = await threadOpen(args, f.deps);
  assert.equal(opened.operatorMembership.reopen, 'confirmed');
  assert.match(opened.operatorMembership.reason, /503 Service Unavailable.*may or may not be a member/);
  assert.equal(thread.archived, false);
  const retry = await threadOpen(args, f.deps);
  assert.deepEqual(retry.operatorMembership, { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER, reopen: 'not-attempted' });
  assert.equal(f.memberAdds.length, 1);
});

test('#659 the unreleased reopen flag is refused by the CLI', () => {
  assert.throws(() => parseArgs(['thread-open', '--reopen-for-operator']), /unknown --reopen-for-operator for thread-open/);
});

for (const operation of ['archive', 'create', 'adopt', 'successor']) {
  test('#659 F3 ' + operation + ' rejects a rebind at the receipt transaction boundary', async t => {
    const f = fixture(t);
    const args = f.args({ ticket: 'T-659' });
    const { ARCHIVED, OPENED } = TICKET_THREAD_RECEIPT_KINDS;
    const receipts = kind => f.state.db.prepare('SELECT detail FROM receipts WHERE kind=? ORDER BY id').all(kind);
    const kind = operation === 'archive' ? ARCHIVED : OPENED;
    let run = () => threadOpen(args, f.deps);
    let next = OTHER;
    let thread;
    if (operation === 'adopt') thread = f.makeThread('4902', '1000', args.ticket);
    if (operation === 'archive' || operation === 'successor') {
      const opened = await threadOpen(args, f.deps);
      thread = f.channels.get(opened.threadId);
      if (operation === 'archive') run = () => threadArchive(f.args({ 'thread-id': thread.id }), f.deps);
      else {
        rebindTicket(f);
        next = NATIVE;
        run = () => threadOpen({ ...args, 'native-id': OTHER, generation: '2' }, f.deps);
      }
    }
    const before = receipts(kind);
    const transaction = SurfaceState.prototype.transaction;
    const writer = operation === 'archive' ? 'recordTicketThreadArchived' : 'recordTicketThreadOpened';
    let interposed = false;
    t.mock.method(SurfaceState.prototype, 'transaction', function (...args) {
      if (!interposed && this !== f.state && new Error().stack.includes(writer)) {
        interposed = true;
        rebindTicket(f, next);
      }
      return transaction.apply(this, args);
    });

    const outcome = await run().then(result => ({ result }), error => ({ error: error.message }));
    assert.equal(interposed, true);
    assert.deepEqual(receipts(kind), before, 'the stale binding wrote no receipt');
    assert.match(outcome.error, /binding changed while the command waited on Discord/);
    if (operation === 'archive') assert.equal(thread.archived, true);
  });
}

test('#659 A2 a 5xx after an add preserves the HTTP text and reports uncertain membership', async t => {
  const f = fixture(t);
  const args = f.args({ ticket: 'T-659' });
  const add = f.memberApi.add;
  f.memberApi.add = async (threadId, userId) => {
    await add(threadId, userId);
    throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
  };

  const reported = await threadOpen(args, f.deps);
  assert.equal(reported.operatorMembership.status, OPERATOR_MEMBERSHIP.NOT_ADDED);
  assert.match(reported.operatorMembership.reason, /503 Service Unavailable.*may or may not be a member/);
  const retry = await threadOpen(args, f.deps);
  assert.equal(retry.operatorMembership.status, OPERATOR_MEMBERSHIP.ALREADY_MEMBER);
  assert.equal(f.memberAdds.length, 1);
});

test('a stop, or a binding change while the membership check waits, ends the open with the thread kept and adds nobody', async t => {
  const f = fixture(t);
  const fetch = f.memberApi.fetch;
  const before = new Set(process.listeners('SIGINT'));
  f.memberApi.fetch = () => {
    process.listeners('SIGINT').find(listener => !before.has(listener))('SIGINT');
    return new Promise(() => {});
  };
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-668' }), f.deps), /stopped/);
  f.memberApi.fetch = fetch;
  const stopped = findTicketThread(f.state, '1000', 'MOB-668');
  assert.equal(f.state.getThreadEnrollment(stopped.threadId).active, true);
  const resumed = await threadOpen(f.args({ ticket: 'MOB-668' }), f.deps);
  assert.equal(resumed.threadId, stopped.threadId);
  assert.deepEqual(resumed.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'not-attempted' });

  f.memberApi.fetch = (threadId, userId) => {
    f.state.unbind('1000', { expectedBinding: f.state.getBinding('1000') });
    return fetch(threadId, userId);
  };
  await assert.rejects(threadOpen(f.args({ ticket: 'MOB-669' }), f.deps), /binding changed/);
  assert.equal(f.memberAdds.length, 1);
  assert.ok(findTicketThread(f.state, '1000', 'MOB-669'), 'the thread stays recorded');
});

test('M5 opening a ticket whose thread was opened before the operator was added brings it into line', async t => {
  const f = fixture(t);
  const binding = f.state.getBinding('1000');
  const earlier = f.makeThread('4950', '1000', 'MOB-670');
  recordTicketThreadOpened(f.state, binding, { ticket: 'MOB-670', threadId: earlier.id, created: true });
  f.state.enrollThread({ threadId: earlier.id, parentChannelId: '1000', guildId: 'guild', adoptionCutoff: earlier.id }, binding);
  const opened = await threadOpen(f.args({ ticket: 'MOB-670' }), f.deps);
  assert.equal(opened.threadId, earlier.id);
  assert.equal(f.creates.length, 0);
  assert.deepEqual(f.memberAdds, [{ threadId: earlier.id, userId: 'operator' }]);
  assert.deepEqual(opened.operatorMembership, { status: OPERATOR_MEMBERSHIP.ADDED, reopen: 'not-attempted' });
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
  assert.match(section, /adds the operator/);
  const permissions = section.split('\n\n').find(paragraph => paragraph.startsWith('The bot needs'));
  assert.match(permissions?.replace(/\s+/g, ' '), /Adding the operator needs Send Messages in Threads/);
  assert.match(permissions?.replace(/\s+/g, ' '), /Reopening a locked thread also needs Manage Threads/);
  for (const status of Object.values(OPERATOR_MEMBERSHIP)) assert.match(section, new RegExp(`\`${status}\``));
});

test('#659 A5 the instructions for earlier tickets include the archived case alongside them', () => {
  const reference = fs.readFileSync(path.join(__dirname, '..', 'docs', 'runtime-reference.md'), 'utf8');
  const section = reference.split('### One thread per ticket')[1].split('\n## ')[0];
  const instructions = section.split('\n\n').find(paragraph => paragraph.includes('open its ticket again.'));
  const paragraph = instructions?.replace(/\s+/g, ' ');
  assert.match(paragraph, /open its ticket again\. If the thread is archived and Discord confirms the operator is missing, the command reopens it/);
  assert.match(paragraph, /moves the ticket out of the archived list.*even if the add fails/);
  assert.match(paragraph, /If a post reopens.*the operator stays out until the next open.*adds them without reopening/);
  assert.match(paragraph, /opened before PR 658.*whose add failed/);
});

test('the runtime reference describes startup discovery, exclusions, retry and the scan budget', () => {
  const reference = fs.readFileSync(path.join(__dirname, '..', 'docs', 'runtime-reference.md'), 'utf8');
  const section = reference.split('## Issue and ticket threads')[1].split('### One thread per ticket')[0].replace(/\s+/g, ' ');
  assert.match(section, /At startup, the Gateway requests one active thread listing per server/);
  assert.match(section, /active bound text channel for active public threads the operator created after the marker/);
  assert.match(section, /messages posted after the fence belong to the new binding, including those posted before the change is saved/);
  assert.match(section, /A refused ordinary handoff retains receipts for the intake pause and restore/);
  assert.match(section, /Fence deletion has its own 30-second limit/);
  assert.match(section, /reads that parent's active threads and their history without waiting for another Discord event/);
  assert.match(section, /Discovery runs in a pass of its own.*leaves previously enrolled threads to their own recovery/);
  assert.match(section, /A full recovery pass reads enrolled threads before discovery/);
  assert.match(section, /If a listing fails or times out, discovery retries on the existing backoff/);
  assert.match(section, /HTTP 500, 503, or 429, a timeout, a connection reset, or an expired read deadline/);
  assert.match(section, /starts at one second and doubles up to one minute/);
  assert.match(section, /HTTP 403 with Discord code 50001 or 50013.*unavailable and schedules an automatic retry/);
  assert.match(section, /Messages remain in Discord history.*reads them in order from the existing cursor/);
  assert.match(section, /thread that has been due longest goes first/);
  assert.match(section, /limit of ten in any rolling minute/);
  assert.match(section, /saved retry time survives restart/);
  assert.match(section, /includes it once in that order, even if Discord omits it from history/);
  assert.match(section, /`status` lists each automatically retried thread's reason, first refusal time, attempts, next scheduled try and `recover --intake-channel-id` command/);
  assert.match(section, /100 outstanding threads.*discovery scan for that parent/);
  assert.match(section, /saves one restart record per held thread before attempting enrollment/);
  assert.match(section, /next successful active-thread scan uses the record to read forward from the first eligible held message/);
  assert.match(section, /issues\/691/);
  assert.match(section, /After a reconnect that starts a new Discord session, the Gateway lists active threads again/);
  assert.match(section, /a resume adds zero listings/);
  assert.match(section, /The first ready connection uses the startup listing, even if earlier login attempts failed/);
  assert.match(section, /reads a parent at most once per scan when a listed thread has no enrollment and qualifies by its own metadata, even if the permission check then refuses access/);
  assert.match(section, /A scan that joins a listing already in progress, such as overflow recovery during a reconnect, reads the parent for itself as it does without a reconnect/);
  assert.match(section, /While access stays refused, each new session repeats one read for each such parent, bounded by the number of bound parents/);
  assert.match(section, /When every listed thread is already enrolled or excluded by its metadata, reconnect discovery adds zero parent or history reads/);
  assert.match(section, /Stop does not wait for an outstanding parent or history read/);
  assert.match(section, /misses the event on a connection that never drops.*Post another message to trigger enrollment, or restart the Gateway/);
  assert.match(section, /A refused transition can also advance the previous binding's history cursor over messages already accounted for in the store/);
  assert.match(section, /waits out one Discord rate limit if the retry time fits within the remaining deadline/);
  assert.match(section, /An unbind on its own leaves the held messages without a destination/);
  assert.match(section, /Archived threads are excluded/);
  assert.match(section, /next Gateway start retries failed scans and scans parents skipped for a handoff/);
  assert.match(section, /full recovery timeout.*up to 30 seconds before normal recovery/);
  assert.match(section, /scan deadline in the log followed by a fast recovery pass/);
});

test('the ticket thread commands and the thread target of the post commands are accepted flags', () => {
  validateFlags({ command: 'thread-open', args: { 'channel-id': '1', 'native-id': NATIVE, generation: '1', ticket: 'MOB-1' } });
  validateFlags({ command: 'thread-archive', args: { 'channel-id': '1', 'native-id': NATIVE, generation: '1', 'thread-id': '2' } });
  for (const command of ['post', 'claude-post', 'ordinary-post', 'ordinary-claude-post']) {
    validateFlags({ command, args: { 'native-id': NATIVE, generation: '1', 'thread-id': '2', 'text-file': 'x', 'dedupe-key': 'k' } });
  }
  assert.throws(() => validateFlags({ command: 'thread-archive', args: { 'thread-id': '2', ticket: 'MOB-1' } }), /unknown --ticket/);
});
