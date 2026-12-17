'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType, Client, PermissionFlagsBits, Routes } = require('discord.js');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const GUILD = 'guild';
const BOT = 'bot';
const ROLE = '3000';
const MINUTE = 60_000;
const ALL = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.SendMessages;
const THREAD_LOOKUP = `GET ${Routes.channel(THREAD)}`;
const THREAD_POST = `POST ${Routes.channelMessages(THREAD)}`;
const botUser = { id: BOT, username: 'surface', bot: true };
const NEW_THREAD = '2600';
const PARENT_LOOKUP = `GET ${Routes.channel(PARENT)}`;
const NEW_THREAD_LOOKUP = `GET ${Routes.channel(NEW_THREAD)}`;
const parentData = { id: PARENT, guild_id: GUILD, type: ChannelType.GuildText, name: 'Bound parent', permission_overwrites: [] };
const threadData = { id: THREAD, type: ChannelType.PublicThread, guild_id: GUILD, parent_id: PARENT,
  thread_metadata: { locked: false, archived: false } };
const newThreadData = { ...threadData, id: NEW_THREAD, owner_id: 'operator' };

const limited = retryAfterS => new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: retryAfterS, global: false }), {
  status: 429,
  headers: { 'content-type': 'application/json', 'retry-after': String(retryAfterS), 'x-ratelimit-limit': '5',
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': String(retryAfterS), 'x-ratelimit-bucket': 'thread-lookup' }
});
const limitedWithoutHeader = () => new Response(JSON.stringify({ message: 'You are being rate limited.', global: false }),
  { status: 429, headers: { 'content-type': 'application/json' } });

async function holdThreadOnDelivery503(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  let rows = [];
  const f = fixture(t, { onThreadDeadlineRetries: value => { rows = value; } });
  f.enableDelivery();
  await f.gateway.start(f.secret);
  const message = { ...f.message('101', THREAD), authorId: 'operator', isBot: false, attachments: [] };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding(PARENT) }).accepted, true);
  f.history.get(THREAD).push(message);
  f.fail({ id: THREAD, kind: 'channel', status: 503 });
  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [THREAD] });
  f.fail(null);
  const heldAt = Date.now();
  const schedule = () => rows.map(({ attempts, nextTryAt }) => [attempts, nextTryAt]);
  assert.deepEqual(schedule(), [[0, new Date(heldAt + MINUTE).toISOString()]]);
  // A row's nextTryAt is null only while its try runs (exhausted rows carry retriesExhausted).
  const tryRunning = () => rows.some(row => row.threadId === THREAD && row.nextTryAt === null && !row.retriesExhausted);
  return { f, heldAt, schedule, tryRunning };
}

// A real discord.js client whose REST answers through a stubbed makeRequest. Threads are not cached, so their lookups go to REST.
function installClient(f, waiting, answers, { cacheParent = true } = {}) {
  const requests = [];
  const refused = [];
  const answered = new Map();
  const client = new Client({ intents: [], rest: { api: 'https://fixture.invalid', hashSweepInterval: 0, handlerSweepInterval: 0,
    async makeRequest(url, init) {
      const request = `${init.method} ${new URL(url).pathname.replace(/^\/v\d+/, '')}`;
      // undici refuses an already aborted signal before it writes the request.
      if (init.signal?.aborted) {
        refused.push(request);
        throw init.signal.reason;
      }
      requests.push({ request, at: Date.now(), duringWait: waiting() });
      if (answers[request]) {
        const count = answered.get(request) ?? 0;
        answered.set(request, count + 1);
        return answers[request](count);
      }
      assert.equal(request, THREAD_POST, `Unexpected Discord fixture request ${request}`);
      return Response.json({ id: `${900 + requests.length}`, channel_id: THREAD, type: 0, content: 'reply', author: botUser,
        attachments: [], embeds: [], mentions: [], timestamp: new Date().toISOString() });
    } } });
  client.rest.setToken('fixture');
  client.user = client.users._add(botUser);
  const guild = client.guilds._add({ id: GUILD, owner_id: 'owner', name: 'Bound guild',
    roles: [{ id: GUILD, name: GUILD, permissions: '0' }, { id: ROLE, name: 'Surface bot', permissions: String(ALL) }] });
  guild.members._add({ user: botUser, roles: [ROLE], joined_at: '2026-01-01T00:00:00.000Z' });
  if (cacheParent) client.channels._add(parentData, guild);
  f.gateway.client = client;
  const of = request => requests.filter(item => item.request === request);
  return {
    requests,
    refused,
    cacheThread: () => client.channels._add(threadData, guild),
    during: request => of(request).filter(({ duringWait }) => duringWait),
    after: request => of(request).filter(({ duringWait }) => !duringWait)
  };
}

// Small steps keep the library's own timers close to real pacing, since a timer's continuation reads the clock after the tick.
async function walkUntil(t, until, stepMs = 250) {
  while (Date.now() < until) {
    t.mock.timers.tick(Math.min(stepMs, until - Date.now()));
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));
  }
}

test('a 429 that keeps coming makes no thread request after the try ends, and the timed retry keeps its schedule', { timeout: 120_000 }, async t => {
  const { f, heldAt, schedule, tryRunning } = await holdThreadOnDelivery503(t);
  const rest = installClient(f, tryRunning, { [THREAD_LOOKUP]: () => limited(1) });
  await walkUntil(t, heldAt + 12 * MINUTE);
  const during = rest.during(THREAD_LOOKUP).length;
  const after = rest.after(THREAD_LOOKUP);
  t.diagnostic(`Retry-After 1 for 12 minutes: ${during + after.length} thread requests, ${during} during a try, ` +
    `${after.length} after a try ended, ${rest.refused.length} refused with an aborted signal`);
  assert.deepEqual(schedule(), [[3, new Date(heldAt + 15 * MINUTE).toISOString()]]);
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  assert.ok(during > 0);
  assert.deepEqual(after.map(({ at }) => new Date(at).toISOString()), []);
});

test('two 429s then the thread inside the try make one lookup that delivers', { timeout: 120_000 }, async t => {
  const { f, heldAt, schedule, tryRunning } = await holdThreadOnDelivery503(t);
  const rest = installClient(f, tryRunning, { [THREAD_LOOKUP]: n => (n < 2 ? limited(1) : Response.json(threadData)) });
  await walkUntil(t, heldAt + MINUTE + f.gateway.recoveryTimeoutMs);
  await f.gateway.consumer.waitForNativeWork();
  await walkUntil(t, heldAt + 4 * MINUTE);
  assert.deepEqual(rest.requests.map(({ request }) => request), [THREAD_LOOKUP, THREAD_LOOKUP, THREAD_LOOKUP, THREAD_POST]);
  assert.equal(rest.during(THREAD_LOOKUP).length, 3);
  assert.deepEqual(rest.refused, []);
  assert.deepEqual(f.dispatched.map(({ id }) => id), ['101']);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(schedule(), []);
});

test('a cached thread delivers inside the try with no thread request', { timeout: 120_000 }, async t => {
  const { f, heldAt, schedule, tryRunning } = await holdThreadOnDelivery503(t);
  const rest = installClient(f, tryRunning, { [THREAD_LOOKUP]: () => Response.json(threadData) });
  rest.cacheThread();
  await walkUntil(t, heldAt + MINUTE + f.gateway.recoveryTimeoutMs);
  await f.gateway.consumer.waitForNativeWork();
  await walkUntil(t, heldAt + 4 * MINUTE);
  assert.deepEqual(rest.requests.map(({ request }) => request), [THREAD_POST]);
  assert.deepEqual(f.dispatched.map(({ id }) => id), ['101']);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(schedule(), []);
});

test('a 429 with no Retry-After makes no thread request after its try ends', { timeout: 120_000 }, async t => {
  const { f, heldAt, schedule, tryRunning } = await holdThreadOnDelivery503(t);
  const rest = installClient(f, tryRunning, { [THREAD_LOOKUP]: limitedWithoutHeader });
  await walkUntil(t, heldAt + MINUTE + f.gateway.recoveryTimeoutMs + 5_000, 10);
  const firstTry = rest.during(THREAD_LOOKUP).length;
  t.diagnostic(`429 with no Retry-After: ${firstTry} thread requests inside one ${f.gateway.recoveryTimeoutMs} ms try`);
  await walkUntil(t, heldAt + 3 * MINUTE - 250);
  assert.deepEqual(schedule(), [[1, new Date(heldAt + 3 * MINUTE).toISOString()]]);
  assert.ok(firstTry > 0);
  assert.equal(rest.during(THREAD_LOOKUP).length, firstTry);
  assert.equal(rest.after(THREAD_LOOKUP).length, 0);
});

async function startAutoEnrollment(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  const f = fixture(t);
  f.history.set(NEW_THREAD, []);
  assert.equal(f.state.ensureAutoEnrollmentMarker(PARENT, '2500'), '2500');
  await f.gateway.start(f.secret);
  const startedAt = Date.now();
  const enroll = () => f.gateway.autoEnrollThread({ id: NEW_THREAD, type: ChannelType.PublicThread, guildId: GUILD,
    parentId: PARENT, ownerId: 'operator' });
  return { f, startedAt, enroll, waiting: () => f.gateway.autoEnrollments.has(NEW_THREAD) };
}

for (const [name, lookup, cacheParent] of [['parent', PARENT_LOOKUP, false], ['thread', NEW_THREAD_LOOKUP, true]]) {
  test(`automatic enrollment makes no ${name} request after its wait gives up on a 429 that keeps coming`, { timeout: 120_000 }, async t => {
    const { f, startedAt, enroll, waiting } = await startAutoEnrollment(t);
    const rest = installClient(f, waiting, { [lookup]: () => limited(1) }, { cacheParent });
    assert.equal(enroll(), true);
    await walkUntil(t, startedAt + f.gateway.recoveryTimeoutMs + 2 * MINUTE);
    const during = rest.during(lookup).length;
    const after = rest.after(lookup);
    t.diagnostic(`${name} lookup, Retry-After 1: ${during} requests while enrollment waited, ${after.length} after it gave up`);
    assert.equal(f.gateway.autoEnrollments.has(NEW_THREAD), false);
    assert.equal(f.state.getThreadEnrollment(NEW_THREAD), null);
    assert.ok(during > 0);
    assert.deepEqual(after.map(({ at }) => new Date(at).toISOString()), []);
  });
}

test('automatic enrollment whose lookups succeed after a 429 inside the wait enrolls the thread', { timeout: 120_000 }, async t => {
  const { f, startedAt, enroll, waiting } = await startAutoEnrollment(t);
  const rest = installClient(f, waiting, {
    [PARENT_LOOKUP]: n => (n < 1 ? limited(1) : Response.json(parentData)),
    [NEW_THREAD_LOOKUP]: n => (n < 1 ? limited(1) : Response.json(newThreadData)),
    [THREAD_LOOKUP]: () => Response.json(threadData)
  }, { cacheParent: false });
  assert.equal(enroll(), true);
  await walkUntil(t, startedAt + f.gateway.recoveryTimeoutMs + MINUTE);
  const enrollmentLookups = rest.requests.filter(({ request }) => request !== THREAD_LOOKUP);
  assert.deepEqual(enrollmentLookups.map(({ request, duringWait }) => [request, duringWait]),
    [[PARENT_LOOKUP, true], [PARENT_LOOKUP, true], [NEW_THREAD_LOOKUP, true], [NEW_THREAD_LOOKUP, true]]);
  assert.deepEqual(rest.refused, []);
  assert.equal(f.state.getThreadEnrollment(NEW_THREAD)?.active, true);
});
