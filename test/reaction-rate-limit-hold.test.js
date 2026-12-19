'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DiscordGateway } = require('../src/discord');
const { ACK, recordNativeAcknowledgment, watchAcknowledgments } = require('../src/acknowledgment');
const { SurfaceState } = require('../src/state');
const { sendDiscordMessage } = require('../src/discord/http-transport');
const { noticeWait } = require('../src/state/notice-retries');
const { activeGlobalWait, reactionHold, storeRateLimitWait } = require('../src/state/transport-receipts');
const { fixture: threadFixture } = require('./issue-thread-fixture');
const { CLAUDE_ID, CODEX_ID, bindBoth, fixture } = require('./surface-fixtures');

const CODEX = 'channel-codex';
const CLAUDE = 'channel-claude';
const START = 1_800_000_000_000;
const REACTION_WAIT = channelId => `transport-receipt-rate-limit:reaction:${channelId}`;

// Discord: per channel, one bucket for reactions and one for messages, plus one global limit, each answering 429 until it ends.
function simulatedDiscord(t) {
  const sim = { requests: [], limited: [], plan: [], until: new Map(), globalUntil: 0 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const [, , , , channelId, , messageId, , emoji] = new URL(url).pathname.split('/');
    const bucket = `${channelId}:${options.method === 'PUT' ? 'reactions' : 'messages'}`;
    const now = Date.now();
    const request = { method: options.method, channelId, messageId, emoji: emoji && decodeURIComponent(emoji) };
    sim.requests.push(request);
    let wait = Math.max(sim.globalUntil, sim.until.get(bucket) ?? 0) - now;
    let global = sim.globalUntil > now;
    let planned = {};
    if (wait <= 0) {
      planned = sim.plan.shift();
      if (planned?.status === 503) return new Response(null, { status: 503 });
      if (!planned) return options.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ id: `text-${sim.requests.length}` });
      ({ wait, global } = planned);
      const until = now + Math.max(wait, planned.bodyWait ?? 0);
      if (global) sim.globalUntil = until;
      else sim.until.set(bucket, until);
    }
    sim.limited.push(request);
    const named = global && !planned.scopeOnly;
    const headers = new Headers(planned.headers ??
      { 'retry-after': String(wait / 1000), 'x-ratelimit-scope': global ? 'global' : 'user', ...(named ? { 'x-ratelimit-global': 'true' } : {}) });
    const body = planned.body ?? { message: 'You are being rate limited.', retry_after: (planned.bodyWait ?? wait) / 1000, global: named };
    if (planned.bodyGate) {
      return { ok: false, status: 429, headers, body: { cancel: async () => {} },
        json: async () => { planned.bodyRead.resolve(); await planned.bodyGate.promise; return body; } };
    }
    if (!planned.stallBody) return new Response(JSON.stringify(body), { status: 429, headers });
    return { ok: false, status: 429, headers, body: { cancel: async () => {} }, json: () => { planned.stallBody.resolve(); return new Promise(() => {}); } };
  });
  return sim;
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const { dir, state } = fixture();
  bindBoth(state, dir);
  for (const channelId of [CODEX, CLAUDE]) state.setBindingReadiness(channelId, 'ready');
  const sim = simulatedDiscord(t);
  const gateway = new DiscordGateway({
    state,
    client: { rest: {}, user: { id: 'bot-1' }, on() {}, off() {}, channels: { fetch: async id => ({ id }) }, async destroy() {} }
  });
  gateway.discordToken = 'fixture-token';
  const watcher = watchAcknowledgments({ state, deliver: gateway.deliverAcknowledgment, watchFactory: () => ({ on() {}, close() {} }) });
  t.after(async () => {
    await watcher.stop();
    await gateway.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { state, gateway, sim, watcher };
}

function accept(state, channelId, id) {
  state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId, authorId: 'operator-1', isBot: false, content: id });
  return state.getMessage(id);
}

function pickedUp(state, channelId, id) {
  accept(state, channelId, id);
  state.claimDispatch(id);
  const [provider, nativeId] = channelId === CODEX ? ['codex', CODEX_ID] : ['claude', CLAUDE_ID];
  recordNativeAcknowledgment(state, { provider, messageId: id, nativeId, generation: 1 });
}

function pickupOutcomes(state, id) {
  return state.listReceipts().filter(row => row.discord_id === id && row.kind === ACK.OUTCOME).map(row => JSON.parse(row.detail));
}

const latestPickup = (state, id) => pickupOutcomes(state, id).at(-1);
const counts = sim => ({ requests: sim.requests.length, limited: sim.limited.length });

// The watcher's timer only starts a pass, so later passes are awaited by hand on the mocked clock.
async function passes(watcher) {
  for (let pass = 0; pass < 3; pass += 1) await watcher.drain();
}

test('a 429 on one pickup mark holds the other four in its channel until retry_after has passed', async t => {
  const { state, sim, watcher } = setup(t);
  const ids = ['201', '202', '203', '204', '205'];
  for (const id of ids) pickedUp(state, CODEX, id);
  sim.plan.push({ wait: 2000, global: false });
  await passes(watcher);
  assert.deepEqual(counts(sim), { requests: 1, limited: 1 });
  for (const id of ids.slice(1)) {
    const held = latestPickup(state, id);
    assert.deepEqual([held.outcome, held.held, held.retryAt, held.firstAttemptAt], ['unknown', true, START + 2000, START], id);
  }
  t.mock.timers.tick(1999);
  await passes(watcher);
  assert.deepEqual(counts(sim), { requests: 1, limited: 1 });
  t.mock.timers.tick(1);
  await passes(watcher);
  assert.deepEqual(counts(sim), { requests: 6, limited: 1 });
  assert.deepEqual(ids.map(id => latestPickup(state, id).outcome), ids.map(() => 'sent'));
});

test('a pickup mark 429 holds the saved-receipt mark for the same channel', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '301');
  const saved = accept(state, CODEX, '302');
  sim.plan.push({ wait: 2000, global: false });
  await passes(watcher);
  const held = await gateway.consumer.issueTransportReceipt(saved);
  assert.deepEqual(counts(sim), { requests: 1, limited: 1 });
  assert.deepEqual([held.outcome.outcome, held.outcome.requestSkipped, held.outcome.retryable], ['not_sent', true, true]);
  t.mock.timers.tick(2000);
  await passes(watcher);
  const sent = await gateway.consumer.issueTransportReceipt(saved, { retryOnly: true });
  assert.equal(sent.outcome.outcome, 'sent');
  assert.equal(latestPickup(state, '301').outcome, 'sent');
  assert.deepEqual(sim.requests.map(request => [request.messageId, request.emoji]), [['301', '👀'], ['301', '👀'], ['302', '📥']]);
  assert.deepEqual(counts(sim), { requests: 3, limited: 1 });
});

for (const scopeOnly of [false, true]) test(`a global 429 named by ${scopeOnly ? 'its scope header alone' : 'its body and headers'} holds both marks on every channel and the notices with them`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '401');
  pickedUp(state, CLAUDE, '402');
  sim.plan.push({ wait: 2000, global: true, scopeOnly });
  await passes(watcher);
  const saved = await gateway.consumer.issueTransportReceipt(accept(state, CLAUDE, '403'));
  assert.deepEqual(counts(sim), { requests: 1, limited: 1 });
  assert.deepEqual([latestPickup(state, '402').held, latestPickup(state, '402').retryAt], [true, START + 2000]);
  assert.deepEqual([saved.outcome.outcome, saved.outcome.requestSkipped, saved.outcome.retryable], ['not_sent', true, true]);
  assert.equal(noticeWait(state, CLAUDE), START + 2000);
  t.mock.timers.tick(2000);
  await passes(watcher);
  const retried = await gateway.consumer.issueTransportReceipt(state.getMessage('403'), { retryOnly: true });
  assert.equal(retried.outcome.outcome, 'sent');
  assert.deepEqual(['401', '402'].map(id => latestPickup(state, id).outcome), ['sent', 'sent']);
  assert.deepEqual(counts(sim), { requests: 4, limited: 1 });
});

test('waiting out holds is not an attempt, so a later failure is still the first attempt', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  // Driven one try at a time, so each hold is set before the try that meets it.
  await watcher.stop();
  pickedUp(state, CODEX, '501');
  for (let hold = 0; hold < 8; hold += 1) {
    state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)').run(REACTION_WAIT(CODEX), String(Date.now() + 1000));
    await gateway.deliverAcknowledgment('501');
    assert.equal(latestPickup(state, '501').held, true);
    t.mock.timers.tick(1000);
  }
  sim.plan.push({ status: 503 });
  await gateway.deliverAcknowledgment('501');
  const failed = latestPickup(state, '501');
  assert.deepEqual([failed.attempt, failed.terminal, failed.retryAt], [1, undefined, Date.now() + 250]);
  assert.deepEqual(counts(sim), { requests: 1, limited: 0 });
});

test('a hold that ends past the 60 second window gives the reaction up as a rate-limited retry would be', async t => {
  const { state, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '601');
  state.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(REACTION_WAIT(CODEX), String(START + 61_000));
  await passes(watcher);
  const given = latestPickup(state, '601');
  assert.deepEqual([given.outcome, given.terminal, given.reason, 'retryAt' in given],
    ['unknown', true, 'retry window expired under a rate limit', false]);
  t.mock.timers.tick(61_000);
  await passes(watcher);
  assert.deepEqual(counts(sim), { requests: 0, limited: 0 });
});

test('a hold survives a Gateway restart on a reopened store', async t => {
  const { state, sim, watcher, gateway } = setup(t);
  pickedUp(state, CODEX, '701');
  sim.plan.push({ wait: 2000, global: false });
  await passes(watcher);
  await watcher.stop();
  await gateway.stop();
  const reopened = new SurfaceState(state.dbPath);
  pickedUp(reopened, CODEX, '702');
  const restarted = new DiscordGateway({
    state: reopened, client: { rest: {}, user: { id: 'bot-1' }, on() {}, off() {}, channels: { fetch: async id => ({ id }) }, async destroy() {} }
  });
  restarted.discordToken = 'fixture-token';
  try {
    await restarted.deliverAcknowledgment('702');
    assert.deepEqual([latestPickup(reopened, '702').held, counts(sim)], [true, { requests: 1, limited: 1 }]);
    t.mock.timers.tick(2000);
    await restarted.deliverAcknowledgment('702');
    assert.equal(latestPickup(reopened, '702').outcome, 'sent');
  } finally {
    await restarted.stop();
    reopened.close();
  }
});

test('a saved-receipt retry held after its thread lookup keeps its retry', async t => {
  const f = threadFixture(t);
  f.ready();
  f.gateway.discordToken = 'fixture-token';
  f.client.rest = {};
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const sim = simulatedDiscord(t);
  f.state.acceptDiscordMessage({ id: '1201', channelId: f.child.id, guildId: 'guild', authorId: 'operator', content: 'question' });
  const message = f.state.getMessage('1201');
  const fetchChannel = f.client.channels.fetch;
  let lookups = 0;
  f.client.channels.fetch = async (...args) => {
    if (++lookups === 1) throw Object.assign(new Error('fixture rate limit'), { status: 429, retryAfterMs: 1000 });
    return fetchChannel(...args);
  };
  const first = await f.gateway.consumer.issueTransportReceipt(message);
  assert.deepEqual([first.outcome.outcome, first.outcome.retryable], ['not_sent', true]);
  t.mock.timers.tick(1000);
  f.state.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(REACTION_WAIT(f.child.id), String(Date.now() + 1000));
  const held = await f.gateway.consumer.issueTransportReceipt(message, { retryOnly: true });
  assert.deepEqual([held.outcome.outcome, held.outcome.requestSkipped, held.outcome.retryable, lookups, sim.requests.length],
    ['not_sent', true, true, 2, 0]);
  t.mock.timers.tick(1000);
  const sent = await f.gateway.consumer.issueTransportReceipt(message, { retryOnly: true });
  assert.deepEqual([sent.outcome.outcome, sim.requests.length], ['sent', 1]);
});

test('as on main: a 429 in a parent channel holds no reaction in its thread', async t => {
  const f = threadFixture(t);
  f.ready();
  f.state.setBindingReadiness(f.parent.id, 'ready');
  f.gateway.discordToken = 'fixture-token';
  f.client.rest = {};
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const sim = simulatedDiscord(t);
  sim.plan.push({ wait: 2000, global: false });
  const message = (id, channelId) => {
    f.state.acceptDiscordMessage({ id, channelId, guildId: 'guild', authorId: 'operator', content: 'question' });
    return f.state.getMessage(id);
  };
  const parent = await f.gateway.consumer.issueTransportReceipt(message('1101', f.parent.id));
  const thread = await f.gateway.consumer.issueTransportReceipt(message('1102', f.child.id));
  assert.deepEqual([parent.outcome.outcome, thread.outcome.outcome], ['rate_limited', 'sent']);
  assert.deepEqual(sim.requests.map(request => [request.channelId, request.messageId]), [[f.parent.id, '1101'], [f.child.id, '1102']]);
});

test('as on main: with no 429 every mark is sent at once, in order, with the same records', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '801');
  pickedUp(state, CLAUDE, '802');
  await passes(watcher);
  const saved = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '803'));
  state.setBindingReadiness(CLAUDE, 'pending');
  const text = await gateway.consumer.issueTransportReceipt(accept(state, CLAUDE, '804'));
  assert.deepEqual(sim.requests.map(request => [request.method, request.channelId, request.messageId, request.emoji]),
    [['PUT', CODEX, '801', '👀'], ['PUT', CLAUDE, '802', '👀'], ['PUT', CODEX, '803', '📥'], ['POST', CLAUDE, undefined, undefined]]);
  assert.deepEqual(['801', '802'].map(id => pickupOutcomes(state, id)), ['801', '802'].map(id => [
    { outcome: 'sent', reaction: '👀', targetMessageId: id }
  ]));
  assert.deepEqual([saved.outcome.outcome, saved.outcome.reaction, saved.outcome.targetMessageId], ['sent', '📥', '803']);
  assert.deepEqual([text.outcome.outcome, text.outcome.receiptMessageId], ['sent', 'text-4']);
});

test('as on main: a saved mark 429 holds receipts to its destination through the receipt wait', async t => {
  const { state, gateway, sim } = setup(t);
  sim.plan.push({ wait: 2000, global: false });
  const first = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '1301'));
  state.setBindingReadiness(CODEX, 'pending');
  const skipped = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '1302'));
  assert.equal(first.outcome.outcome, 'rate_limited');
  assert.deepEqual([skipped.outcome.outcome, skipped.outcome.requestSkipped, skipped.outcome.retryable, counts(sim)],
    ['not_sent', true, true, { requests: 1, limited: 1 }]);
  t.mock.timers.tick(2000);
  const sent = await gateway.consumer.issueTransportReceipt(state.getMessage('1302'), { retryOnly: true });
  assert.deepEqual([sent.outcome.outcome, sim.requests.at(-1).method], ['sent', 'POST']);
});

test('as on main: a text receipt after a pickup mark 429 in its channel is sent at once', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '1401');
  sim.plan.push({ wait: 2000, global: false });
  await passes(watcher);
  state.setBindingReadiness(CODEX, 'pending');
  const text = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '1402'));
  assert.deepEqual([text.outcome.outcome, sim.requests.map(request => request.method)], ['sent', ['PUT', 'POST']]);
});

test('as on main: a pickup mark after a 61 second text receipt wait in its channel is sent', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  state.setBindingReadiness(CODEX, 'pending');
  sim.plan.push({ wait: 61_000, global: false });
  const text = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '1501'));
  state.setBindingReadiness(CODEX, 'ready');
  pickedUp(state, CODEX, '1502');
  await passes(watcher);
  assert.equal(text.outcome.outcome, 'rate_limited');
  assert.deepEqual([latestPickup(state, '1502').outcome, sim.requests.map(request => request.method)], ['sent', ['POST', 'PUT']]);
});

for (const global of [false, true]) test(`a ${global ? 'global' : 'channel'} 429 holds the next reaction from its headers while its body has not arrived`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  pickedUp(state, CODEX, '1601');
  pickedUp(state, global ? CLAUDE : CODEX, '1602');
  const bodyRead = Promise.withResolvers();
  sim.plan.push({ wait: 2000, global, stallBody: bodyRead });
  const first = gateway.deliverAcknowledgment('1601');
  await bodyRead.promise;
  await gateway.deliverAcknowledgment('1602');
  assert.deepEqual([latestPickup(state, '1602').held, latestPickup(state, '1602').retryAt, counts(sim)],
    [true, START + 2000, { requests: 1, limited: 1 }]);
  t.mock.timers.tick(gateway.recoveryTimeoutMs);
  await first;
  assert.equal(latestPickup(state, '1601').status, 429);
});

test('the hold keeps the longer of the header and body waits', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  pickedUp(state, CODEX, '1701');
  pickedUp(state, CODEX, '1702');
  sim.plan.push({ wait: 1000, bodyWait: 3000, global: false });
  await gateway.deliverAcknowledgment('1701');
  t.mock.timers.tick(1500);
  await gateway.deliverAcknowledgment('1702');
  assert.deepEqual([latestPickup(state, '1702').retryAt, counts(sim)], [START + 3000, { requests: 1, limited: 1 }]);
});

test('a reaction global 429 holds a text receipt, which is sent when its message is replayed', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '1801');
  sim.plan.push({ wait: 2000, global: true });
  await passes(watcher);
  state.setBindingReadiness(CLAUDE, 'pending');
  const held = await gateway.consumer.issueTransportReceipt(accept(state, CLAUDE, '1802'));
  assert.deepEqual([held.outcome.outcome, held.outcome.requestSkipped, held.outcome.retryable, counts(sim)],
    ['not_sent', true, true, { requests: 1, limited: 1 }]);
  t.mock.timers.tick(2000);
  const sent = await gateway.consumer.issueTransportReceipt(state.getMessage('1802'), { retryOnly: true });
  assert.deepEqual([sent.outcome.outcome, sim.requests.at(-1).method], ['sent', 'POST']);
});

test('a text receipt global 429 holds the next reaction until the wait ends', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  state.setBindingReadiness(CLAUDE, 'pending');
  sim.plan.push({ wait: 2000, global: true });
  const text = await gateway.consumer.issueTransportReceipt(accept(state, CLAUDE, '1901'));
  pickedUp(state, CODEX, '1902');
  await passes(watcher);
  assert.deepEqual([text.outcome.outcome, latestPickup(state, '1902').held, counts(sim)], ['rate_limited', true, { requests: 1, limited: 1 }]);
  t.mock.timers.tick(2000);
  await passes(watcher);
  assert.deepEqual([latestPickup(state, '1902').outcome, counts(sim)], ['sent', { requests: 2, limited: 1 }]);
});

// The body arrives 100 ms after the headers, naming a shorter wait or a longer one.
for (const [wait, bodyWait] of [[2000, 1800], [1000, 3000]]) test(`a body naming a ${bodyWait < wait ? 'shorter' : 'longer'} wait 100 ms after the headers leaves the hold counted from the headers`, async t => {
  const end = Math.max(wait, bodyWait);
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  pickedUp(state, CODEX, '2001');
  pickedUp(state, CODEX, '2002');
  const bodyRead = Promise.withResolvers();
  const bodyGate = Promise.withResolvers();
  sim.plan.push({ wait, bodyWait, global: false, bodyRead, bodyGate });
  const first = gateway.deliverAcknowledgment('2001');
  await bodyRead.promise;
  t.mock.timers.tick(100);
  bodyGate.resolve();
  await first;
  t.mock.timers.tick(end - 150);
  await gateway.deliverAcknowledgment('2002');
  assert.deepEqual([latestPickup(state, '2002').held, latestPickup(state, '2002').retryAt], [true, START + end]);
  t.mock.timers.tick(100);
  const saved = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '2003'));
  assert.deepEqual([saved.outcome.outcome, counts(sim)], ['sent', { requests: 2, limited: 1 }]);
});

for (const scopeOnly of [false, true]) test(`a text receipt global 429 ${scopeOnly ? 'named by its scope header alone ' : ''}holds other channels before its body arrives`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  state.setBindingReadiness(CLAUDE, 'pending');
  pickedUp(state, CODEX, '2101');
  const stallBody = Promise.withResolvers();
  sim.plan.push({ wait: 2000, global: true, scopeOnly, stallBody });
  const text = gateway.consumer.issueTransportReceipt(accept(state, CLAUDE, '2102'));
  await stallBody.promise;
  await gateway.deliverAcknowledgment('2101');
  const saved = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '2103'));
  assert.deepEqual([latestPickup(state, '2101').held, saved.outcome.outcome, saved.outcome.requestSkipped, counts(sim)],
    [true, 'not_sent', true, { requests: 1, limited: 1 }]);
  t.mock.timers.tick(gateway.recoveryTimeoutMs);
  assert.equal((await text).outcome.outcome, 'rate_limited');
});

test('a 429 with only X-RateLimit-Reset-After holds its channel for that wait', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  pickedUp(state, CODEX, '2201');
  pickedUp(state, CODEX, '2202');
  sim.plan.push({ wait: 4000, global: false, headers: { 'x-ratelimit-reset-after': '4' }, body: { message: 'You are being rate limited.' } });
  await gateway.deliverAcknowledgment('2201');
  t.mock.timers.tick(2000);
  await gateway.deliverAcknowledgment('2202');
  assert.deepEqual([latestPickup(state, '2202').held, latestPickup(state, '2202').retryAt, counts(sim)],
    [true, START + 4000, { requests: 1, limited: 1 }]);
});

test('a text receipt is checked against the global wait again after its thread lookup', async t => {
  const f = threadFixture(t);
  f.ready();
  f.state.markThreadBoundary(f.child.id, 'pending', 'fixture paused delivery', null, null, f.state.getBinding(f.parent.id));
  f.gateway.discordToken = 'fixture-token';
  f.client.rest = {};
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const sim = simulatedDiscord(t);
  f.state.acceptDiscordMessage({ id: '2301', channelId: f.child.id, guildId: 'guild', authorId: 'operator', content: 'question' });
  const message = f.state.getMessage('2301');
  const fetchChannel = f.client.channels.fetch;
  const lookup = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.client.channels.fetch = async (...args) => {
    lookup.resolve();
    await release.promise;
    return fetchChannel(...args);
  };
  const first = f.gateway.consumer.issueTransportReceipt(message);
  await lookup.promise;
  storeRateLimitWait(f.state, { global: true }, { retryAfterMs: 2000, at: START });
  release.resolve();
  const held = await first;
  assert.deepEqual([held.outcome.outcome, held.outcome.requestSkipped, held.outcome.retryable, sim.requests.length], ['not_sent', true, true, 0]);
  t.mock.timers.tick(2000);
  const sent = await f.gateway.consumer.issueTransportReceipt(message, { retryOnly: true });
  assert.deepEqual([sent.outcome.outcome, sim.requests.map(request => request.method)], ['sent', ['POST']]);
});

test('as on main: a channel 429 holds no other channel, and a 503 keeps its own backoff and holds nothing', async t => {
  const { state, sim, watcher } = setup(t);
  pickedUp(state, CODEX, '901');
  pickedUp(state, CODEX, '902');
  pickedUp(state, CLAUDE, '903');
  sim.plan.push({ status: 503 }, { wait: 2000, global: false });
  await passes(watcher);
  const failed = latestPickup(state, '901');
  assert.deepEqual([failed.attempt, failed.status, failed.retryAt], [1, 503, START + 250]);
  const limited = latestPickup(state, '902');
  assert.deepEqual([limited.attempt, limited.retryAfterMs, limited.retryAt], [1, 2000, START + 2000]);
  assert.equal(latestPickup(state, '903').outcome, 'sent');
  assert.deepEqual(sim.requests.map(request => request.messageId), ['901', '902', '903']);
});

function failedDispatch(state, gateway, channelId, id) {
  accept(state, channelId, id);
  state.claimDispatch(id);
  state.markDispatchFailed(id, new Error('listener refused'));
  gateway.started = gateway.transportReady = true;
}

async function settled(gateway, work) {
  await work;
  await Promise.all([...gateway.inFlight]);
}

test('a notice global 429 whose body comes 100 ms late holds from its headers, so a saved mark at 2,050 ms is sent', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2401');
  const bodyRead = Promise.withResolvers();
  const bodyGate = Promise.withResolvers();
  sim.plan.push({ wait: 2000, global: true, bodyRead, bodyGate });
  const notice = gateway.reconcilePending();
  await bodyRead.promise;
  t.mock.timers.tick(100);
  bodyGate.resolve();
  await settled(gateway, notice);
  assert.deepEqual([activeGlobalWait(state), counts(sim)], [START + 2000, { requests: 1, limited: 1 }]);
  t.mock.timers.tick(1950);
  const saved = await gateway.consumer.issueTransportReceipt(accept(state, CLAUDE, '2402'));
  assert.deepEqual([saved.outcome.outcome, sim.requests.map(request => request.method)], ['sent', ['POST', 'PUT']]);
});

test('as on main: a notice global 429 body naming a longer wait extends the global wait', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2411');
  sim.plan.push({ wait: 1000, bodyWait: 3000, global: true });
  await settled(gateway, gateway.reconcilePending());
  assert.deepEqual([activeGlobalWait(state), counts(sim)], [START + 3000, { requests: 1, limited: 1 }]);
});

test('a rate-limit callback that throws leaves the caller the 429 with its wait, and its body is cancelled', async () => {
  let cancelled = false;
  await assert.rejects(sendDiscordMessage({
    token: 'fixture-token', channelId: CODEX, content: 'question', nonce: 'fixture',
    fetchImpl: async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '2' }),
      body: { cancel: async () => { cancelled = true; } }, json: async () => ({ retry_after: 3, global: true }) }),
    onRateLimit: () => { throw new Error('fixture store refused the hold'); }
  }), error => {
    assert.deepEqual([error.status, error.outcome, error.retryAfterMs, error.globalRateLimit], [429, 'rate_limited', 3000, true]);
    return true;
  });
  assert.equal(cancelled, true);
});

for (const global of [false, true]) test(`a ${global ? 'global' : 'channel'} wait over the one hour cap ends an hour after the headers, not after the body`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  pickedUp(state, CODEX, '2501');
  const bodyRead = Promise.withResolvers();
  const bodyGate = Promise.withResolvers();
  sim.plan.push({ wait: 2 * 3_600_000, global, bodyRead, bodyGate });
  const first = gateway.deliverAcknowledgment('2501');
  await bodyRead.promise;
  t.mock.timers.tick(100);
  bodyGate.resolve();
  await first;
  assert.deepEqual([reactionHold(state, CODEX), activeGlobalWait(state) ?? 0], [START + 3_600_000, global ? START + 3_600_000 : 0]);
});

const storedWait = (state, key) => Number(state.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? 0);
const RECEIPT_WAIT = channelId => `transport-receipt-rate-limit:${channelId}`;
const RESET_ONLY = { headers: { 'x-ratelimit-reset-after': '4' }, body: { message: 'You are being rate limited.' } };

async function drained(gateway) {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all([...gateway.inFlight]);
  }
}

async function withLateBody(t, sim, planned, work, beforeBody = () => {}, lateMs = 100) {
  const bodyRead = Promise.withResolvers();
  const bodyGate = Promise.withResolvers();
  sim.plan.push({ ...planned, bodyRead, bodyGate });
  const running = work();
  await bodyRead.promise;
  t.mock.timers.tick(lateMs);
  beforeBody();
  bodyGate.resolve();
  return running;
}

for (const late of [false, true]) test(`${late ? '' : 'as on main: '}a text receipt 429 whose body comes ${late ? '100 ms late' : 'at once'} stores its destination wait from the headers`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  state.setBindingReadiness(CODEX, 'pending');
  const text = await withLateBody(t, sim, { wait: 2000, global: false },
    () => gateway.consumer.issueTransportReceipt(accept(state, CODEX, '2601')), undefined, late ? 100 : 0);
  assert.deepEqual([text.outcome.outcome, text.outcome.rateLimitedUntil, storedWait(state, RECEIPT_WAIT(CODEX))],
    ['rate_limited', START + 2000, START + 2000]);
});

test('a text receipt 429 with only X-RateLimit-Reset-After holds its destination for that wait', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  state.setBindingReadiness(CODEX, 'pending');
  sim.plan.push({ wait: 4000, global: false, ...RESET_ONLY });
  const text = await gateway.consumer.issueTransportReceipt(accept(state, CODEX, '2611'));
  assert.deepEqual([text.outcome.outcome, storedWait(state, RECEIPT_WAIT(CODEX))], ['rate_limited', START + 4000]);
});

for (const late of [false, true]) test(`${late ? '' : 'as on main: '}a notice 429 whose body comes ${late ? '100 ms late' : 'at once'} stores its destination wait from the headers`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2621');
  await withLateBody(t, sim, { wait: 2000, global: false }, () => settled(gateway, gateway.reconcilePending()), undefined, late ? 100 : 0);
  assert.deepEqual([noticeWait(state, CODEX), activeGlobalWait(state), counts(sim)], [START + 2000, null, { requests: 1, limited: 1 }]);
});

for (const readiness of ['pending', 'ready']) test(`a saved ${readiness === 'ready' ? 'mark' : 'text receipt'} 429 that is not global stores its destination wait before its body arrives`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  state.setBindingReadiness(CODEX, readiness);
  let beforeBody;
  const saved = await withLateBody(t, sim, { wait: 2000, global: false },
    () => gateway.consumer.issueTransportReceipt(accept(state, CODEX, '2631')), () => { beforeBody = storedWait(state, RECEIPT_WAIT(CODEX)); });
  assert.deepEqual([beforeBody, saved.outcome.outcome, storedWait(state, RECEIPT_WAIT(CODEX))], [START + 2000, 'rate_limited', START + 2000]);
});

test('a notice 429 that is not global stores its destination wait before its body arrives', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2641');
  let beforeBody;
  await withLateBody(t, sim, { wait: 2000, global: false }, () => settled(gateway, gateway.reconcilePending()),
    () => { beforeBody = [noticeWait(state, CODEX), activeGlobalWait(state)]; });
  assert.deepEqual([beforeBody, noticeWait(state, CODEX)], [[START + 2000, null], START + 2000]);
});

test('as on main: a notice 429 naming less than a second keeps the notice destination floor of one second', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2622');
  sim.plan.push({ wait: 250, global: false });
  await settled(gateway, gateway.reconcilePending());
  assert.equal(noticeWait(state, CODEX), START + 1000);
});

test('a notice 429 with only X-RateLimit-Reset-After is not tried again before that wait', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2631');
  sim.plan.push({ wait: 4000, global: false, ...RESET_ONLY });
  await settled(gateway, gateway.reconcilePending());
  assert.equal(noticeWait(state, CODEX), START + 4000);
  t.mock.timers.tick(1100);
  await drained(gateway);
  assert.deepEqual(counts(sim), { requests: 1, limited: 1 });
  t.mock.timers.tick(2900);
  await drained(gateway);
  assert.deepEqual(counts(sim), { requests: 2, limited: 1 });
});

for (const lateMs of [0, 100]) test(`${lateMs ? '' : 'as on main: '}an older 429 whose body arrives ${lateMs} ms after a newer one-hour hold leaves that hold whole`, async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  pickedUp(state, CODEX, '2641');
  const newer = START + lateMs + 3_600_000;
  // What a newer 429 on the same channel stores at its own headers, after the first one's headers.
  await withLateBody(t, sim, { wait: 2000, global: false }, () => gateway.deliverAcknowledgment('2641'),
    () => state.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)').run(REACTION_WAIT(CODEX), String(newer)), lateMs);
  assert.equal(reactionHold(state, CODEX), newer);
});

test('a notice global 429 reported without the shared hold still leaves the global wait', async t => {
  const { state, gateway, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2651');
  t.mock.method(gateway, 'sendTransportReceipt', async () => {
    throw Object.assign(new Error('Discord direct post request rejected'),
      { status: 429, outcome: 'rate_limited', retryAfterMs: 2000, globalRateLimit: true });
  });
  await settled(gateway, gateway.reconcilePending());
  assert.deepEqual([activeGlobalWait(state), noticeWait(state, CLAUDE)], [START + 2000, START + 2000]);
});

test('a notice global 429 whose two hold writes failed is held by its outcome, still from the headers', async t => {
  const { state, gateway, sim, watcher } = setup(t);
  await watcher.stop();
  failedDispatch(state, gateway, CODEX, '2661');
  state.db.exec(`CREATE TEMP TRIGGER refuse_global_wait_871 BEFORE INSERT ON meta WHEN NEW.key = 'delivery-notice-rate-limit::global'
    BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END`);
  const record = state.recordNotSubmittedNoticeOutcome.bind(state);
  t.mock.method(state, 'recordNotSubmittedNoticeOutcome', (...args) => {
    state.db.exec('DROP TRIGGER IF EXISTS refuse_global_wait_871');
    return record(...args);
  });
  await withLateBody(t, sim, { wait: 2000, global: true }, () => settled(gateway, gateway.reconcilePending()));
  assert.deepEqual([activeGlobalWait(state), counts(sim)], [START + 2000, { requests: 1, limited: 1 }]);
});

const SRC = path.join(__dirname, '..', 'src');

function sourcesMatching(pattern, dir = SRC) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesMatching(pattern, file);
    const source = /\.(js|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? fs.readFileSync(file, 'utf8') : '';
    return pattern.test(source) ? [path.relative(SRC, file)] : [];
  });
}

test('reactions are sent only from the shared request', () => {
  assert.deepEqual(sourcesMatching(/\.react\s*\(|\/reactions\//), [path.join('discord', 'transport-receipts.js')]);
});

// The top-level statement holding each line that matches, so a use moved into another function shows.
function topLevelOf(file, pattern) {
  const lines = fs.readFileSync(path.join(SRC, file), 'utf8').split('\n');
  const labels = new Set();
  lines.forEach((line, index) => {
    if (!pattern.test(line)) return;
    let top = index;
    while (top > 0 && !/^[A-Za-z]/.test(lines[top])) top -= 1;
    labels.add(/^const \{.*\} = require\(/.test(lines[top]) ? 'require'
      : lines[top].match(/^(?:async\s+)?function\s+\w+|^(?:const|let)\s+\w+|^[\w.]+/)[0]);
  });
  return [...labels].sort();
}

test('every wait a 429 leaves is stored by the one shared function', () => {
  const owner = path.join('state', 'transport-receipts.js');
  const notices = path.join('state', 'notice-retries.js');
  const schedule = path.join('state', 'decision', 'answer-notice-schedule.js');
  assert.deepEqual(Object.keys(require('../src/state/transport-receipts')).sort(), ['FAILED_NOTICE_TRIES', 'RECEIPT_WAIT_MAX_MS',
    'activeGlobalWait', 'createTransportReceiptHandlers', 'rateLimitWaitEnd', 'reactionHold', 'receiptDestination', 'storeRateLimitWait']);
  assert.deepEqual(Object.keys(require('../src/state/notice-retries')).sort(), ['FAILED_NOTICE_TRIES', 'GLOBAL_WAIT_KEY', 'NOTICE_GAPS_MS',
    'WAIT_PREFIX', 'noticeWait', 'spentNoticeAttemptsSql']);
  const writers = /\b(extendNoticeWait|extendReceiptWait)\b/;
  assert.deepEqual(sourcesMatching(writers), [owner]);
  assert.deepEqual(topLevelOf(owner, writers), ['function extendNoticeWait', 'function extendReceiptWait', 'function storeRateLimitWait']);
  const keys = /\b(rateLimitKey|RECEIPT_WAIT_PREFIX|WAIT_PREFIX|GLOBAL_WAIT_KEY)\b|transport-receipt-rate-limit:|delivery-notice-rate-limit:/;
  assert.deepEqual(sourcesMatching(keys).sort(), [schedule, notices, owner].sort());
  assert.deepEqual(topLevelOf(owner, keys), ['const RECEIPT_WAIT_PREFIX', 'const rateLimitKey', 'function activeReceiptWait',
    'function extendNoticeWait', 'function extendReceiptWait', 'function pruneExpiredReceiptWaits', 'require']);
  assert.deepEqual(topLevelOf(notices, keys), ['const GLOBAL_WAIT_KEY', 'const WAIT_PREFIX', 'function noticeWait', 'module.exports']);
  assert.deepEqual(topLevelOf(schedule, keys), ['function nextAnswerNoticeTry', 'require']);
});

test('every Gateway sender stores its own waits as the headers arrive, before the body', () => {
  const call = /(?<!function )\bsendDiscordMessage\(/g;
  const gatewaySenders = ['operator-town-hall.js', 'transport-receipts.js', 'unrecorded-answer-notice.js'].map(file => path.join('discord', file));
  // The command-line senders run outside the Gateway and keep no shared hold.
  assert.deepEqual(sourcesMatching(new RegExp(call.source)).sort(),
    ['decision-present.ts', ...gatewaySenders, 'direct-post.ts', 'town-hall-send.js'].sort());
  for (const site of gatewaySenders) {
    const source = fs.readFileSync(path.join(SRC, site), 'utf8');
    const held = source.match(/onRateLimit: \(error, response\) => hold(AtHeaders|FromHeaders)\(/g)?.length ?? 0;
    assert.equal(held, source.match(call).length, site);
    // A hold given null or no waits would store nothing for a 429 that is not global.
    const holds = source.match(/(?<!function )\bholdAtHeaders\(/g) ?? [];
    const named = source.match(/\bholdAtHeaders\([\w.]+, (\[\{ (notice|receipt|reaction): [\w.]+ \}\]|waits\(\)), error/g) ?? [];
    assert.equal(named.length, holds.length, site);
  }
});

test('each wait for a 429 body stores the hold from the headers before it awaits the body', () => {
  const sites = sourcesMatching(/await\s+extendRetryAfter\s*\(/).sort();
  assert.deepEqual(sites, [path.join('discord', 'http-transport.js'), path.join('discord', 'transport-receipts.js')]);
  const before = { 'http-transport.js': /onRateLimit\?\.\([^;]*\);\s*await\s+extendRetryAfter\s*\(/g,
    'transport-receipts.js': /holdFromHeaders\([^;]*\);\s*await\s+extendRetryAfter\s*\(/g };
  for (const site of sites) {
    const source = fs.readFileSync(path.join(SRC, site), 'utf8');
    assert.equal(source.match(before[path.basename(site)])?.length, source.match(/await\s+extendRetryAfter\s*\(/g).length, site);
  }
});
