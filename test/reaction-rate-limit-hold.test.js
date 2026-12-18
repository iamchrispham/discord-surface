'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DiscordGateway } = require('../src/discord');
const { ACK, recordNativeAcknowledgment, watchAcknowledgments } = require('../src/acknowledgment');
const { SurfaceState } = require('../src/state');
const { noticeWait } = require('../src/state/notice-retries');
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
    const headers = new Headers({ 'retry-after': String(wait / 1000), 'x-ratelimit-scope': global ? 'global' : 'user', ...(named ? { 'x-ratelimit-global': 'true' } : {}) });
    const body = { message: 'You are being rate limited.', retry_after: (planned.bodyWait ?? wait) / 1000, global: named };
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

test('reactions are sent only from the shared request', () => {
  const root = path.join(__dirname, '..', 'src');
  const sites = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(js|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') &&
        /\.react\s*\(|\/reactions\//.test(fs.readFileSync(file, 'utf8'))) sites.push(path.relative(root, file));
    }
  };
  walk(root);
  assert.deepEqual(sites, [path.join('discord', 'transport-receipts.js')]);
});
