'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const discord = require('discord.js');
const { threadOpen } = require('../src/cli');
const { addTicketThreadOperator } = require('../src/cli/ticket-thread-operator');
const { SurfaceState, RECOVERY_LIMITS } = require('../src/state');
const { recordTicketThreadOpened } = require('../src/state/ticket-threads');

const NATIVE = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const CHANNEL = '1000';
const THREAD = '2000';
const OPERATOR = '3000';
const GUILD = '4000';
const BOT = '5000';
const TICKET = 'TEST-784';
const MEMBER_ROUTE = discord.Routes.threadMembers(THREAD, OPERATOR);

async function openWithRateLimit(t, readStatus, outcome) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-operator-784-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  state.setConfig({ operatorId: OPERATOR, guildId: GUILD, secretFile: path.join(dir, 'unused.secret') });
  state.bind({ channelId: CHANNEL, guildId: GUILD, provider: 'codex', nativeId: NATIVE, workspace: dir,
    conductorId: 'conductor', repoKey: 'repo' }, { intakeCutoff: '0' });
  const binding = state.getBinding(CHANNEL);
  recordTicketThreadOpened(state, binding, { ticket: TICKET, threadId: THREAD, created: true });
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const reads = [];
  const writes = [];
  const firstPut = Promise.withResolvers();
  let put;
  let readingBindingForDispatch = false;
  let destroyed = false;
  const release = () => state.unbind(CHANNEL, { expectedBinding: binding });
  if (outcome === 'clock-at-dispatch') {
    const bindingCurrent = SurfaceState.prototype.directPostBindingCurrent;
    t.mock.method(SurfaceState.prototype, 'directPostBindingCurrent', function (...args) {
      const current = bindingCurrent.apply(this, args);
      if (readingBindingForDispatch) {
        readingBindingForDispatch = false;
        t.mock.timers.setTime(1000 + RECOVERY_LIMITS.timeoutMs);
      }
      return current;
    });
  }
  const retryMs = outcome === 'deadline' ? RECOVERY_LIMITS.timeoutMs + 1000 : 200;
  const rest = new discord.REST({
    api: 'https://fixture.invalid', offset: 0, hashSweepInterval: 0, handlerSweepInterval: 0,
    async makeRequest(url, options) {
      assert.equal(url, `https://fixture.invalid/v10${MEMBER_ROUTE}`);
      if (options.method === 'GET') {
        reads.push(readStatus);
        if (outcome === 'preflight-release' && (readStatus === 404 || reads.length === 4)) release();
        if (readStatus === 404) return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 });
        return new Response(null, { status: 503, statusText: 'Service Unavailable' });
      }
      assert.equal(options.method, 'PUT');
      writes.push({ bound: Boolean(state.getBinding(CHANNEL)?.active), destroyed });
      firstPut.resolve();
      if (writes.length === 1) {
        return new Response(null, { status: 429, headers: { 'Retry-After': String(retryMs / 1000) } });
      }
      return new Response(null, { status: 204 });
    }
  });
  const thread = {
    id: THREAD, guildId: GUILD, parentId: CHANNEL, type: discord.ChannelType.PublicThread,
    archived: false, isThread: () => true, permissionsFor: () => ({ has: () => true }),
    members: {
      fetch: () => rest.get(MEMBER_ROUTE),
      add() {
        if (outcome === 'before-first') release();
        if (outcome === 'clock-at-dispatch') readingBindingForDispatch = true;
        put = rest.put(MEMBER_ROUTE);
        return put;
      }
    }
  };
  class Client {
    user = { id: BOT };
    rest = rest;
    channels = { async fetch(id) {
      return id === THREAD ? thread : { id, guildId: GUILD, type: discord.ChannelType.GuildText };
    } };
    login() { rest.setToken('fixture-token'); }
    destroy() { destroyed = true; rest.setToken(null); }
  }
  const open = threadOpen({ db: state.dbPath, 'state-dir': dir, 'channel-id': CHANNEL,
    'native-id': NATIVE, generation: String(binding.generation), ticket: TICKET }, {
    requireInstalled: () => ({ ...discord, Client }),
    readSecret: () => 'fixture-token',
    requestGatewayRecovery: () => null,
    print() {}
  });
  const finished = open.then(value => ({ value }), cause => ({ cause }));
  await Promise.race([firstPut.promise, finished]);
  await new Promise(resolve => setImmediate(resolve));
  if (outcome === 'deadline') {
    t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs);
    await finished;
    t.mock.timers.tick(1000);
  } else {
    if (outcome === 'release') release();
    t.mock.timers.tick(retryMs);
  }
  const { value, cause } = await finished;
  await Promise.allSettled([put]);
  assert.deepEqual(reads, readStatus === 404 ? [404] : [503, 503, 503, 503], cause?.stack);
  assert.equal(destroyed, true);
  return { membership: value?.operatorMembership, cause, writes };
}

for (const [read, label, success] of [[404, 'confirmed absence', 'added'], [503, 'unreadable membership', 'add-sent']]) {
  for (const outcome of ['deadline', 'release', 'before-first']) {
    test(`#810 ${label}: ${outcome} prevents the next PUT`, { timeout: 4000 }, async t => {
      const { membership, cause, writes } = await openWithRateLimit(t, read, outcome);
      assert.deepEqual(writes, outcome === 'before-first' ? [] : [{ bound: true, destroyed: false }]);
      assert.equal(cause, undefined);
      assert.equal(membership.status, 'not-added');
      assert.match(membership.reason, outcome === 'before-first' ? /no add request was sent/i : /next add request was not sent/i);
      if (read === 503) assert.match(membership.reason, /could not check operator membership/i);
    });
  }

  test(`#810 ${label}: the clock is checked after reading the binding`, { timeout: 4000 }, async t => {
    const { membership, cause, writes } = await openWithRateLimit(t, read, 'clock-at-dispatch');
    assert.deepEqual(writes, []);
    assert.equal(cause, undefined);
    assert.equal(membership.status, 'not-added');
    assert.match(membership.reason, /deadline exceeded.*no add request was sent/i);
  });

  test(`#810 ${label}: an add stopped by the initial binding check reports unsent`, { timeout: 4000 }, async t => {
    const { cause, writes } = await openWithRateLimit(t, read, 'preflight-release');
    assert.deepEqual(writes, []);
    assert.match(cause?.message, /binding changed.*no add request was sent/i);
  });

  test(`#810 ${label}: a 429 retries successfully while authorized`, { timeout: 4000 }, async t => {
    const { membership, cause, writes } = await openWithRateLimit(t, read, 'retry');
    assert.deepEqual(writes, [{ bound: true, destroyed: false }, { bound: true, destroyed: false }]);
    assert.equal(cause, undefined);
    assert.equal(membership.status, success);
  });
}

// Node can run a timer while Date.now() still reads up to a millisecond before its due time.
async function addAtDeadline(t, readStatus, firstPut, { earlyMs = 0, stop = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const mockedNow = Date.now;
  let early = 0;
  t.mock.method(Date, 'now', () => mockedNow() - early);
  const dispatched = Promise.withResolvers();
  let put;
  const rest = new discord.REST({
    api: 'https://fixture.invalid', offset: 0, hashSweepInterval: 0, handlerSweepInterval: 0,
    timeout: RECOVERY_LIMITS.timeoutMs * 2,
    async makeRequest(url, { method, signal }) {
      if (method === 'GET') {
        if (readStatus === 404) return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 });
        return new Response(null, { status: 503, statusText: 'Service Unavailable' });
      }
      dispatched.resolve();
      if (firstPut === 'rate-limited') {
        return new Response(null, { status: 429, headers: { 'Retry-After': String(RECOVERY_LIMITS.timeoutMs / 1000 + 1) } });
      }
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  });
  rest.setToken('fixture-token');
  const thread = {
    id: THREAD, archived: false, permissionsFor: () => ({ has: () => true }),
    members: { fetch: () => rest.get(MEMBER_ROUTE), add() { put = rest.put(MEMBER_ROUTE); return put; } }
  };
  const client = { user: { id: BOT }, rest, channels: { fetch: async () => thread } };
  const controller = new AbortController();
  const outcome = addTicketThreadOperator(client, thread, OPERATOR, discord, {
    signal: controller.signal, deadline: Date.now() + RECOVERY_LIMITS.timeoutMs, assertBound() {}
  }).then(membership => ({ membership }), cause => ({ cause }));
  await Promise.race([dispatched.promise, outcome]);
  await new Promise(resolve => setImmediate(resolve));
  if (stop) controller.abort();
  else {
    early = earlyMs;
    t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs);
  }
  const result = await outcome;
  early = 0;
  t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs + 1000);
  await Promise.allSettled([put]);
  return result;
}

for (const [read, label] of [[404, 'confirmed absence'], [503, 'unreadable membership']]) {
  const priorRead = read === 503 ? 'Could not check operator membership (Service Unavailable). ' : '';
  const unknown = read === 404
    ? 'No answer from Discord (Discord recovery deadline exceeded), so the operator may or may not be a member. Open the ticket again to check.'
    : `${priorRead}The add failed (Discord recovery deadline exceeded). As a result, the operator may or may not be a member.`;
  for (const [timing, earlyMs] of [['one millisecond early', 1], ['on time', 0], ['one millisecond late', -1]]) {
    test(`#824 ${label}: a deadline timer ${timing} during a 429 wait reports the add as not sent`, { timeout: 4000 }, async t => {
      const { membership, cause } = await addAtDeadline(t, read, 'rate-limited', { earlyMs });
      assert.equal(cause, undefined, cause?.stack);
      assert.deepEqual(membership, { status: 'not-added', reopen: 'not-attempted',
        reason: `${priorRead}Ticket thread open deadline exceeded. The next add request was not sent.` });
    });

    test(`#824 ${label}: a deadline timer ${timing} with the add unanswered reports membership as unknown`, { timeout: 4000 }, async t => {
      const { membership, cause } = await addAtDeadline(t, read, 'unanswered', { earlyMs });
      assert.equal(cause, undefined, cause?.stack);
      assert.deepEqual(membership, { status: 'not-added', reopen: 'not-attempted', reason: unknown });
    });
  }

  test(`#824 ${label}: a stop during a 429 wait reports the stop`, { timeout: 4000 }, async t => {
    const { membership, cause } = await addAtDeadline(t, read, 'rate-limited', { stop: true });
    assert.equal(cause, undefined, cause?.stack);
    assert.deepEqual(membership, { status: 'not-added', reopen: 'not-attempted',
      reason: `${priorRead}Ticket thread open stopped. The next add request was not sent.` });
  });

  test(`#824 ${label}: a stop with the add unanswered says the add was sent`, { timeout: 4000 }, async t => {
    const { membership, cause } = await addAtDeadline(t, read, 'unanswered', { stop: true });
    assert.equal(membership, undefined);
    assert.equal(cause?.message,
      `${priorRead}Discord recovery was stopped. The add request was sent, and the operator may or may not be a member.`);
  });
}

// The write in flight at the deadline is answered 503 on a later turn, so the SDK sends its retry through the guard at once.
async function retryAfterDeadline(t, write, skew) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const mockedNow = Date.now;
  let behind = 0;
  t.mock.method(Date, 'now', () => mockedNow() - behind);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-operator-854-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  state.setConfig({ operatorId: OPERATOR, guildId: GUILD, secretFile: path.join(dir, 'unused.secret') });
  state.bind({ channelId: CHANNEL, guildId: GUILD, provider: 'codex', nativeId: NATIVE, workspace: dir,
    conductorId: 'conductor', repoKey: 'repo' }, { intakeCutoff: '0' });
  const binding = state.getBinding(CHANNEL);
  recordTicketThreadOpened(state, binding, { ticket: TICKET, threadId: THREAD, created: true });
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const requests = [];
  const sent = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const rest = new discord.REST({
    api: 'https://fixture.invalid', offset: 0, hashSweepInterval: 0, handlerSweepInterval: 0, timeout: RECOVERY_LIMITS.timeoutMs * 2,
    async makeRequest(url, { method }) {
      requests.push(`${method} ${new URL(url).pathname.replace('/v10', '')}`);
      if (method === 'GET') return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 });
      if (method === write && requests.filter(request => request.startsWith(write)).length === 1) {
        sent.resolve();
        return answer.promise;
      }
      return method === 'PATCH' ? Response.json({ id: THREAD }) : new Response(null, { status: 204 });
    }
  });
  const thread = {
    id: THREAD, guildId: GUILD, parentId: CHANNEL, type: discord.ChannelType.PublicThread,
    archived: write === 'PATCH', locked: false, isThread: () => true, permissionsFor: () => ({ has: () => true }),
    async setArchived(archived) {
      await rest.patch(discord.Routes.channel(THREAD), { body: { archived } });
      thread.archived = archived;
      return thread;
    },
    members: { fetch: () => rest.get(MEMBER_ROUTE), add: () => rest.put(MEMBER_ROUTE) }
  };
  class Client {
    user = { id: BOT };
    rest = rest;
    channels = { async fetch(id) {
      return id === THREAD ? thread : { id, guildId: GUILD, type: discord.ChannelType.GuildText };
    } };
    login() { rest.setToken('fixture-token'); }
    destroy() { rest.setToken(null); }
  }
  const finished = threadOpen({ db: state.dbPath, 'state-dir': dir, 'channel-id': CHANNEL,
    'native-id': NATIVE, generation: String(binding.generation), ticket: TICKET }, {
    requireInstalled: () => ({ ...discord, Client }),
    readSecret: () => 'fixture-token',
    requestGatewayRecovery: () => null,
    print() {}
  }).then(value => ({ membership: value.operatorMembership }), cause => ({ cause }));
  await Promise.race([sent.promise, finished]);
  await new Promise(resolve => setImmediate(resolve));
  behind = skew;
  t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs);
  // The 503 arrives on a later turn, while the clock still reads the same millisecond.
  await new Promise(resolve => setImmediate(resolve));
  answer.resolve(new Response(null, { status: 503, statusText: 'Service Unavailable' }));
  const result = await finished;
  await new Promise(resolve => setImmediate(resolve));
  return { ...result, requests };
}

for (const [write, outcome] of [['PATCH', 'the thread may or may not be active'], ['PUT', 'the operator may or may not be a member']]) {
  for (const [timing, skew] of [['one millisecond early', 1], ['one millisecond late', -1]]) {
    test(`#854 a ${write} answered 503 after a deadline timer ${timing} is not retried`, { timeout: 4000 }, async t => {
      const { membership, cause, requests } = await retryAfterDeadline(t, write, skew);
      assert.equal(cause, undefined, cause?.stack);
      assert.deepEqual(membership, { status: 'not-added', reopen: write === 'PATCH' ? 'unknown' : 'not-attempted',
        reason: `No answer from Discord (Discord recovery deadline exceeded), so ${outcome}. Open the ticket again to check.` });
      const member = `GET ${MEMBER_ROUTE}`;
      assert.deepEqual(requests, write === 'PATCH' ? [member, `PATCH ${discord.Routes.channel(THREAD)}`] : [member, `PUT ${MEMBER_ROUTE}`]);
    });
  }
}
