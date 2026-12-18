'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const discord = require('discord.js');
const { ChannelType, Client, PermissionFlagsBits, Routes } = discord;
const { fixture } = require('./helpers/intake-recovery-fixture');
const { withRateLimitWait } = require('../src/discord/rate-limit-wait');
const { createFenceCommand } = require('../src/cli/handoff-fence-command');
const { threadRefusalReason } = require('../src/discord/thread-enrollment');

const PARENT = '1000';
const THREAD = '2000';
const GUILD = 'guild';
const BOT = 'bot';
const ROLE = '3000';
const MINUTE = 60_000;
const API = 'https://fixture.invalid';
const ALL = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.SendMessages;
const THREAD_LOOKUP = `GET ${Routes.channel(THREAD)}`;
const THREAD_POST = `POST ${Routes.channelMessages(THREAD)}`;
const botUser = { id: BOT, username: 'surface', bot: true };
const parentData = { id: PARENT, guild_id: GUILD, type: ChannelType.GuildText, name: 'Bound parent', permission_overwrites: [] };
const threadData = { id: THREAD, type: ChannelType.PublicThread, guild_id: GUILD, parent_id: PARENT,
  thread_metadata: { locked: false, archived: false } };

const limited = (body, headers = {}) => new Response(JSON.stringify(body), {
  status: 429, headers: { 'content-type': 'application/json', ...headers } });
const LARGE = JSON.stringify({ retry_after: 2, padding: 'x'.repeat(70 * 1024) });

// A client as the package builds one, with a stubbed transport where the library's own would be.
function builtClient(makeRequest, { wait = true, ...rest } = {}) {
  const client = new Client({ intents: [], rest: { api: API, hashSweepInterval: 0, handlerSweepInterval: 0, makeRequest, ...rest } });
  client.rest.setToken('fixture');
  return wait ? withRateLimitWait(client) : client;
}

const send = (client, init = {}) => client.rest.options.makeRequest(`${API}/v10/channels/1`, { method: 'GET', ...init });

async function walkUntil(t, until, stepMs) {
  while (Date.now() < until) {
    t.mock.timers.tick(Math.min(stepMs, until - Date.now()));
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));
  }
}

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
  const tryRunning = () => rows.some(row => row.threadId === THREAD && row.nextTryAt === null && !row.retriesExhausted);
  return { f, heldAt: Date.now(), tryRunning };
}

// One timed retry of a held thread, its lookups answered by `answer` through a client built with or without the wait.
async function lookupTry(t, answer, { wait = true, deliver = false } = {}) {
  const { f, heldAt, tryRunning } = await holdThreadOnDelivery503(t);
  const requests = [];
  const client = builtClient(async (url, init) => {
    const request = `${init.method} ${new URL(url).pathname.replace(/^\/v\d+/, '')}`;
    if (init.signal?.aborted) throw init.signal.reason;
    requests.push({ request, at: Date.now(), duringTry: tryRunning() });
    if (request === THREAD_LOOKUP) return answer();
    assert.equal(request, THREAD_POST);
    return Response.json({ id: `${900 + requests.length}`, channel_id: THREAD, type: 0, content: 'reply', author: botUser,
      attachments: [], embeds: [], mentions: [], timestamp: new Date().toISOString() });
  }, { wait });
  client.user = client.users._add(botUser);
  const guild = client.guilds._add({ id: GUILD, owner_id: 'owner', name: 'Bound guild',
    roles: [{ id: GUILD, name: GUILD, permissions: '0' }, { id: ROLE, name: 'Surface bot', permissions: String(ALL) }] });
  guild.members._add({ user: botUser, roles: [ROLE], joined_at: '2026-01-01T00:00:00.000Z' });
  client.channels._add(parentData, guild);
  f.gateway.client = client;
  await walkUntil(t, heldAt + MINUTE + f.gateway.recoveryTimeoutMs + 5_000, 10);
  if (deliver) {
    await f.gateway.consumer.waitForNativeWork();
    await walkUntil(t, heldAt + 4 * MINUTE, 250);
  }
  const lookups = requests.filter(({ request, duringTry }) => request === THREAD_LOOKUP && duringTry);
  const gaps = lookups.slice(1).map(({ at }, index) => at - lookups[index].at);
  return { requests, lookups, gaps, tryMs: f.gateway.recoveryTimeoutMs };
}

for (const [name, answer, count, waitMs] of [
  ['no header and no body number waits 5 seconds', () => limited({ message: 'limited', global: false }), 6, 5000],
  ['no header and a body retry_after of 2 waits 2 seconds', () => limited({ message: 'limited', retry_after: 2 }), 15, 2000],
  ['a header of 0 counts as none and waits the body number', () => limited({ retry_after: 2 }, { 'retry-after': '0' }), 15, 2000],
  ['a header that is not a number counts as none', () => limited({ message: 'limited' }, { 'retry-after': 'soon' }), 6, 5000],
  ['a body that is not JSON waits 5 seconds', () => new Response('<html>slow down</html>', { status: 429 }), 6, 5000],
  ['an empty body waits 5 seconds', () => new Response(null, { status: 429 }), 6, 5000],
  ['a body over 64 KiB counts as naming no number', () => new Response(LARGE, { status: 429 }), 6, 5000]
]) {
  test(`a thread lookup 429 with ${name}`, { timeout: 120_000 }, async t => {
    const { lookups, gaps, tryMs } = await lookupTry(t, answer);
    t.diagnostic(`${lookups.length} thread requests inside one ${tryMs} ms try, first gaps ${JSON.stringify(gaps.slice(0, 5))}`);
    assert.equal(lookups.length, count);
    assert.ok(gaps.every(gap => gap >= waitMs && gap < waitMs + 1000), JSON.stringify(gaps));
  });
}

// The same try through a client built without the wait, as every client was on main, and through one built with it.
async function besideMain(t, answer, options) {
  const tries = {};
  for (const wait of [false, true]) {
    await t.test(wait ? 'built' : 'main', { timeout: 120_000 }, async st => { tries[wait] = await lookupTry(st, answer, { ...options, wait }); });
  }
  return { main: tries.false, built: tries.true };
}

test('a thread lookup 429 with a usable header waits what the header says, as on main', { timeout: 240_000 }, async t => {
  const { main, built } = await besideMain(t, () => limited({ message: 'limited', retry_after: 3 }, { 'retry-after': '1' }));
  t.diagnostic(`Retry-After 1: ${built.lookups.length} thread requests inside one try, ${main.lookups.length} on main`);
  assert.deepEqual(built.lookups.map(({ at }) => at), main.lookups.map(({ at }) => at));
  assert.ok(built.gaps.length > 0 && built.gaps.every(gap => gap >= 1000 && gap < 2000));
});

test('a thread lookup that meets no 429 makes the same requests at the same times as main', { timeout: 240_000 }, async t => {
  const { main, built } = await besideMain(t, () => Response.json(threadData), { deliver: true });
  assert.deepEqual(built.requests.map(({ request }) => request), [THREAD_LOOKUP, THREAD_POST]);
  assert.deepEqual(built.requests.map(({ request, at }) => [request, at]), main.requests.map(({ request, at }) => [request, at]));
});

test('an answer that is not a 429 without a usable header comes back as the same object', async () => {
  const answers = [Response.json({}), new Response('{}', { status: 404 }), new Response('', { status: 500 }),
    new Response('', { status: 503 }), limited({ retry_after: 7 }, { 'retry-after': '3' })];
  for (const answer of answers) {
    assert.equal(await send(builtClient(async () => answer)), answer, `status ${answer.status}`);
  }
});

test('a 429 that names no wait keeps its status, its headers and a readable body', async () => {
  const body = { message: 'limited', retry_after: 0.5, global: false };
  const answer = await send(builtClient(async () => limited(body, { 'x-ratelimit-scope': 'shared' })));
  assert.equal(answer.status, 429);
  assert.equal(answer.headers.get('retry-after'), '0.5');
  assert.equal(answer.headers.get('x-ratelimit-scope'), 'shared');
  assert.deepEqual(await answer.json(), body);
  const large = await send(builtClient(async () => new Response(LARGE, { status: 429 })));
  assert.equal(large.headers.get('retry-after'), '5');
  assert.equal(await large.text(), LARGE);
});

test('a 429 body that fails to read waits 5 seconds and is not thrown', async () => {
  const broken = new ReadableStream({ pull(controller) { controller.error(new Error('connection reset')); } });
  const answer = await send(builtClient(async () => new Response(broken, { status: 429 })));
  assert.equal(answer.status, 429);
  assert.equal(answer.headers.get('retry-after'), '5');
  assert.equal(await answer.text(), '');
});

test('a 429 body read stopped by its request signal rejects with the abort', async () => {
  const controller = new AbortController();
  const held = new ReadableStream({ start(stream) { controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason)); } });
  const answer = send(builtClient(async () => new Response(held, { status: 429 })), { signal: controller.signal });
  controller.abort();
  await assert.rejects(answer, { name: 'AbortError' });
});

for (const [name, headers, body, blocksOtherRoutes] of [
  ['a global 429 header', { 'x-ratelimit-global': 'true' }, { message: 'limited' }, true],
  ['only a body that says global', {}, { message: 'limited', global: true }, false]
]) {
  test(`${name} with no named wait ${blocksOtherRoutes ? 'holds' : 'does not hold'} the client's other routes`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
    const start = Date.now();
    const sent = [];
    const client = builtClient(async url => {
      const path = new URL(url).pathname.replace(/^\/v\d+/, '');
      sent.push({ path, at: Date.now() - start });
      return path === Routes.channel('1') && sent.length === 1 ? limited(body, headers) : Response.json({ id: '1' });
    });
    const first = client.rest.get(Routes.channel('1'));
    await walkUntil(t, start + 100, 10);
    const other = client.rest.get(Routes.guild('2'));
    await walkUntil(t, start + 10_000, 10);
    await Promise.all([first, other]);
    const otherAt = sent.find(({ path }) => path === Routes.guild('2')).at;
    assert.equal(sent.filter(({ path }) => path === Routes.channel('1')).length, 2);
    assert.ok(blocksOtherRoutes ? otherAt >= 5000 : otherAt < 1000, `other route sent at ${otherAt} ms`);
  });
}

test('a client without a REST transport is left as it is', () => {
  const fake = { rest: {} };
  assert.equal(withRateLimitWait(fake), fake);
  assert.deepEqual(fake, { rest: {} });
  assert.equal(withRateLimitWait(undefined), undefined);
});

test('the refused thread client keeps the one minute cooldown for a 429 that names no wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t, { refusalTick: () => Date.now() });
  f.enableDelivery();
  const binding = f.state.getBinding(PARENT);
  f.state.enrollThread({ threadId: THREAD, parentChannelId: PARENT, guildId: GUILD, adoptionCutoff: '100' }, binding);
  const denied = Object.assign(new Error('Missing access'), { status: 403, code: 50001 });
  f.state.markThreadBoundary(THREAD, 'unavailable', 'Missing access', null, null, binding,
    undefined, undefined, undefined, threadRefusalReason(denied));
  await f.gateway.start(f.secret);
  const requests = [];
  const client = builtClient(async url => {
    requests.push(url);
    return new Response(JSON.stringify({ message: 'limited' }), { status: 429 });
  });
  Object.defineProperty(client, 'user', { value: { id: BOT } });
  f.gateway.client = client;
  f.history.get(THREAD).push(f.message('101', THREAD));
  t.mock.timers.tick(MINUTE);
  await Promise.all([...f.gateway.inFlight]);
  const row = f.state.getReadiness().refusedThreads.find(({ threadId }) => threadId === THREAD);
  assert.equal(row.reason, 'missing-access');
  assert.equal(Date.parse(row.nextTryAt) - Date.now(), MINUTE);
  assert.equal(requests.length, 1);
});

test('the handoff fence still refuses a 429 that names no wait after one request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const requested = [];
  class FenceClient extends discord.Client {
    constructor(settings) {
      super(settings);
      this.rest.setToken('disposable-test-token');
      this.rest.options.makeRequest = async () => {
        requested.push(Date.now());
        return limited({ message: 'limited' });
      };
    }
  }
  const command = createFenceCommand('parent rebind', 'rebind', { requireInstalled: () => ({ ...discord, Client: FenceClient }) });
  t.after(async () => {
    await command.deleteFence();
    await command.client.destroy();
  });
  const post = command.post({ id: '123456789012345678', send: body => command.client.rest.post('/channels/123456789012345678/messages', { body }) });
  const result = assert.rejects(post, /rate limit \(no valid retry time\).*Run discord-surface rebind again/);
  await walkUntil(t, Date.now() + 10_000, 100);
  await result;
  assert.equal(requested.length, 1);
});
