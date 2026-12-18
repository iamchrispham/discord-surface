'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType, Client, PermissionFlagsBits, Routes } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { withRateLimitWait } = require('../src/discord/rate-limit-wait');
const { fixture } = require('./helpers/intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const GUILD = 'guild';
const BOT = 'bot';
const ROLE = '3000';
const MINUTE = 60_000;
const ALL = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.SendMessages | PermissionFlagsBits.SendMessagesInThreads;
const LOOKUP = `GET ${Routes.channel(PARENT)}`;
const HISTORY = `GET ${Routes.channelMessages(PARENT)}`;
const THREAD_LOOKUP = `GET ${Routes.channel(THREAD)}`;
const THREAD_HISTORY = `GET ${Routes.channelMessages(THREAD)}`;
const botUser = { id: BOT, username: 'surface', bot: true };
const parentData = { id: PARENT, guild_id: GUILD, type: ChannelType.GuildText, name: 'Bound parent', permission_overwrites: [] };
const threadData = { id: THREAD, type: ChannelType.PublicThread, guild_id: GUILD, parent_id: PARENT,
  thread_metadata: { locked: false, archived: false } };
// The fixture's enrolled thread is recovered after its parent and answers at once.
const threadAnswers = { [THREAD_LOOKUP]: () => Response.json(threadData), [THREAD_HISTORY]: () => Response.json([]) };

const limited = () => new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 1, global: false }), {
  status: 429,
  headers: { 'content-type': 'application/json', 'retry-after': '1', 'x-ratelimit-limit': '5',
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '1', 'x-ratelimit-bucket': 'recovery-read' }
});

// A real discord.js client whose REST transport is a stub beneath the Gateway's own wrapper, as the Gateway builds it.
function restClient(waiting, answers, { cacheParent }) {
  const client = new Client({ intents: [], rest: { hashSweepInterval: 0, handlerSweepInterval: 0 } });
  const requests = [];
  const refused = [];
  client.rest.options.api = 'https://fixture.invalid';
  client.rest.options.makeRequest = async (url, init) => {
    const { pathname, search } = new URL(url);
    const request = `${init.method} ${pathname.replace(/^\/v\d+/, '')}`;
    // undici refuses an already aborted signal before it writes the request.
    if (init.signal?.aborted) {
      refused.push(request);
      throw init.signal.reason;
    }
    const count = requests.filter(item => item.request === request).length;
    requests.push({ request, search, at: Date.now(), duringWait: waiting() });
    assert.ok(answers[request], `Unexpected Discord fixture request ${request}`);
    return answers[request](count, init);
  };
  withRateLimitWait(client);
  client.rest.setToken('fixture');
  client.user = client.users._add(botUser);
  const guild = client.guilds._add({ id: GUILD, owner_id: 'owner', name: 'Bound guild',
    roles: [{ id: GUILD, name: GUILD, permissions: '0' }, { id: ROLE, name: 'Surface bot', permissions: String(ALL) }] });
  guild.members._add({ user: botUser, roles: [ROLE], joined_at: '2026-01-01T00:00:00.000Z' });
  if (cacheParent) client.channels._add(parentData, guild);
  const of = request => requests.filter(item => item.request === request);
  return { client, requests, refused, of, during: request => of(request).filter(item => item.duringWait),
    after: request => of(request).filter(item => !item.duringWait) };
}

// Small steps keep the library's own timers close to real pacing, since a timer's continuation reads the clock after the tick.
async function walkUntil(t, until, stepMs = 250) {
  while (Date.now() < until) {
    t.mock.timers.tick(Math.min(stepMs, until - Date.now()));
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));
  }
}

// Runs one intake recovery of the bound channel through a Gateway that reads history with the library, as the runtime does.
async function recoverThroughRest(t, answers, { cacheParent, walkMs }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  const f = fixture(t);
  let settled = null;
  const rest = restClient(() => !settled, { ...threadAnswers, ...answers }, { cacheParent });
  const reads = t.mock.method(rest.client.rest, 'get');
  const gateway = new DiscordGateway({ state: f.state, client: rest.client, recoveryOptions: { pageLimit: 1 } });
  try {
    const startedAt = Date.now();
    gateway.recoverInbound(new AbortController().signal, 'restart').then(({ error, ...result }) => {
      settled = { ...result, ...(error ? { error: error.message, kind: error.recoveryKind } : {}), at: Date.now() - startedAt };
    });
    await walkUntil(t, startedAt + walkMs);
    const routes = reads.mock.calls.map(({ arguments: [route] }) => route);
    return { rest, settled, routes, startedAt, timeoutMs: gateway.recoveryTimeoutMs, boundary: f.state.getIntakeWatermark(PARENT) };
  } finally {
    await gateway.stop();
  }
}

for (const [name, route, cacheParent, answers] of [
  ['channel lookup', LOOKUP, false, { [LOOKUP]: limited }],
  ['history read', HISTORY, true, { [HISTORY]: limited }]
]) {
  test(`an intake ${name} that meets a 429 that keeps coming makes no request after its recovery wait gives up`,
    { timeout: 120_000 }, async t => {
      const { rest, settled, routes, timeoutMs, boundary } = await recoverThroughRest(t, answers,
        { cacheParent, walkMs: 30_000 + 2 * MINUTE });
      const during = rest.during(route).length;
      const after = rest.after(route);
      t.diagnostic(`${name}, Retry-After 1: ${during} requests while recovery waited, ${after.length} in the ` +
        `${2 * MINUTE / 1000} s after it gave up, ${rest.refused.length} refused with an aborted signal`);
      assert.deepEqual(settled, { ready: false, state: 'unavailable', error: 'Discord recovery deadline exceeded',
        kind: 'deadline', at: timeoutMs });
      assert.deepEqual(routes.filter(path => path === route.replace(/^GET /, '')).length, 1, 'the library was asked once');
      assert.equal(boundary.state, 'unavailable');
      assert.match(boundary.detail, /^Discord recovery deadline: /);
      assert.ok(during > 0);
      assert.deepEqual(after.map(({ at }) => new Date(at).toISOString()), []);
    });
}

test('an intake channel lookup and history read that answer inside the wait make the same requests at the same times as main',
  { timeout: 120_000 }, async t => {
    const { rest, settled, startedAt, boundary } = await recoverThroughRest(t, {
      [LOOKUP]: n => (n < 2 ? limited() : Response.json(parentData)),
      [HISTORY]: n => (n < 1 ? limited() : Response.json([]))
    }, { cacheParent: false, walkMs: 20_000 });
    assert.deepEqual(rest.requests.map(({ request, search, at, duringWait }) => [request, search, at - startedAt, duringWait]), [
      [LOOKUP, '', 250, true],
      [LOOKUP, '', 1500, true],
      [LOOKUP, '', 2750, true],
      [HISTORY, '?limit=1&after=100', 2750, true],
      [HISTORY, '?limit=1&after=100', 4000, true],
      [THREAD_LOOKUP, '', 4000, true],
      [THREAD_HISTORY, '?limit=1&after=100', 4000, true]
    ]);
    assert.deepEqual(rest.refused, []);
    assert.deepEqual(settled, { ready: true, state: 'ready', at: 4000 });
    assert.equal(boundary.state, 'ready');
  });

test('a Town Hall history page still on the wire when its wait gives up is aborted and asked for no more', { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  const room = '5000';
  const f = fixture(t);
  f.state.setConfig({ townHallChannelId: room });
  let settled = false;
  let aborted = 0;
  const history = `GET ${Routes.channelMessages(room)}`;
  const rest = restClient(() => !settled, {
    [`GET ${Routes.channel(room)}`]: () => Response.json({ ...parentData, id: room }),
    [history]: (_count, init) => new Promise((resolve, reject) => {
      const answer = setTimeout(() => resolve(Response.json([])), 1500);
      init.signal.addEventListener('abort', () => {
        aborted += 1;
        clearTimeout(answer);
        reject(init.signal.reason);
      }, { once: true });
    })
  }, { cacheParent: false });
  const gateway = new DiscordGateway({ state: f.state, client: rest.client, recoveryOptions: { timeoutMs: 1000 } });
  try {
    const startedAt = Date.now();
    const work = gateway.operatorTownHall.recover().finally(() => { settled = true; });
    await walkUntil(t, startedAt + 1750, 50);
    await work;
    assert.equal(rest.during(history).length, 1);
    assert.equal(aborted, 1, 'the transport saw the abort');
    assert.deepEqual(rest.after(history).map(({ at }) => at - startedAt), []);
  } finally {
    await gateway.stop();
  }
});
