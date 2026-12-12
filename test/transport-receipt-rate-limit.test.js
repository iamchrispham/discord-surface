'use strict';
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const path = require('node:path');
const test = require('node:test');
const { fixture } = require('./issue-thread-fixture');
const { recoverThread } = require('../src/discord/thread-enrollment');
const { waitForRecoveryOperation } = require('../src/discord');
const { sendDiscordMessage } = require('../src/discord/http-transport');
const { SurfaceState } = require('../src/state');

const limit = fields => Object.assign(new Error('fixture rate limit'), { status: 429, ...fields });
const run = (name, body) => test(name, { timeout: 8000 }, body);
const waitKey = id => `transport-receipt-rate-limit:${id}`;
const row = (state, id) => state.db.prepare('SELECT value FROM meta WHERE key=?').get(waitKey(id));
function accept(f, id) {
  assert.equal(f.state.acceptDiscordMessage({
    id, channelId: f.child.id, guildId: 'guild', authorId: 'operator', content: 'question'
  }).accepted, true);
  return f.message(id);
}

run('all twenty marks survive two successive lookup rate limits', async t => {
  const f = fixture(t);
  f.ready();
  const messages = Array.from({ length: 20 }, (_, index) => accept(f, String(101 + index)));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let reads = 0;
  const fetchMessage = f.child.messages.fetch;
  f.child.messages.fetch = async id => {
    if (++reads <= 2) throw limit({ retryAfterMs: 60000 });
    return fetchMessage(id);
  };
  const deliver = (message, retryOnly = false) => f.gateway.consumer.issueTransportReceipt(message, { retryOnly });
  await Promise.all(messages.map(message => deliver(message)));
  await Promise.all(messages.map(message => deliver(message, true)));
  assert.equal(reads, 1);
  t.mock.timers.tick(60000);
  await deliver(messages[1], true);
  await Promise.all(messages.map(message => deliver(message, true)));
  assert.equal(reads, 2);
  t.mock.timers.tick(60000);
  await Promise.all(messages.map(message => deliver(message, true)));
  assert.deepEqual(f.reactions.map(x => x.messageId).sort(), messages.map(x => x.id));
  assert.equal(reads, 22);
});

run('stalled bare 429 body keeps the status and blocks another POST', async t => {
  const f = fixture(t, { timeoutMs: 1000 });
  f.ready();
  const [a, b] = ['101', '102'].map(id => accept(f, id));
  f.state.markThreadBoundary(f.child.id, 'pending', 'fixture paused delivery', null, null, f.state.getBinding(f.parent.id));
  f.gateway.discordToken = 'fixture-token';
  f.client.rest = {};
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.method, 'POST');
    if (++posts === 1) return { status: 429, headers: {}, json: () => new Promise(() => {}) };
    return { ok: true, json: async () => ({ id: 'receipt-102' }) };
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await f.gateway.consumer.issueTransportReceipt(a);
  await f.gateway.consumer.issueTransportReceipt(b);
  assert.deepEqual({ outcome: first.outcome.outcome, posts }, { outcome: 'rate_limited', posts: 1 });
  assert.equal(Number(row(f.state, f.child.id)?.value), Date.now() + 1000);
});

run('a longer body wait extends the header and a shorter one cannot', async () => {
  for (const [retryAfter, expected] of [[8, 8000], [1, 4250]]) {
    await assert.rejects(sendDiscordMessage({
      token: 'fixture-token', channelId: 'fixture', content: 'question', nonce: 'fixture', timeoutMs: 300,
      fetchImpl: async () => ({ status: 429, headers: { 'retry-after': '4.25' }, json: async () => ({ retry_after: retryAfter }) })
    }), error => {
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterMs, expected);
      return true;
    });
  }
});

run('a stalled bare 429 reaction response still holds the destination', async t => {
  const f = fixture(t, { timeoutMs: 1000 });
  f.ready();
  const [first, second] = ['101', '102'].map(id => accept(f, id));
  const writes = [];
  f.gateway.discordToken = 'fixture-token';
  f.client.rest = {};
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'PUT');
    writes.push(new URL(url).pathname.split('/')[6]);
    return writes.length === 1
      ? { status: 429, json: () => new Promise(() => {}) }
      : new Response(null, { status: 204 });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const refused = await f.gateway.consumer.issueTransportReceipt(first);
  assert.equal(refused.outcome.outcome, 'rate_limited');
  t.mock.timers.tick(999);
  await f.gateway.consumer.issueTransportReceipt(second);
  assert.deepEqual(writes, ['101']);
  t.mock.timers.tick(1);
  const sent = await f.gateway.consumer.issueTransportReceipt(second, { retryOnly: true });
  assert.equal(sent.outcome.outcome, 'sent');
  assert.deepEqual(writes, ['101', '102']);
});

run('Gateway stop drains queued receipts and ignores a late SDK lookup failure', async t => {
  const f = fixture(t, { timeoutMs: 1000 });
  f.ready();
  const [a, b] = ['101', '102'].map(id => accept(f, id));
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  let calls = 0;
  f.client.channels.fetch = () => {
    calls++;
    started.resolve();
    return blocked.promise;
  };
  const first = f.gateway.consumer.issueTransportReceipt({ id: a.id });
  await started.promise;
  const second = f.gateway.consumer.issueTransportReceipt({ id: b.id });
  try {
    await f.gateway.stop();
    const [active, queued] = await Promise.all([first, second]);
    assert.equal(active.outcome.outcome, 'not_sent');
    assert.match(active.outcome.error, /stopped/);
    assert.deepEqual({ outcome: queued.outcome.outcome, calls }, { outcome: 'not_sent', calls: 1 });
    assert.match(queued.outcome.reason, /Gateway stopped/);
  } finally {
    blocked.reject(Object.assign(new Error('late unknown channel'), { code: 10003 }));
    await nextTurn();
  }
  assert.equal(f.state.getThreadEnrollment(f.child.id).active, true);
  assert.equal(f.reactions.length, 0);
});

run('Gateway stop fences receipt requests while recovery drains', async t => {
  const f = fixture(t, { timeoutMs: 1000 });
  f.ready();
  const [a, b] = ['101', '102'].map(id => accept(f, id));
  const recoveryStarted = Promise.withResolvers();
  const drainRecovery = Promise.withResolvers();
  f.gateway.recoverInbound = async () => {
    recoveryStarted.resolve();
    await drainRecovery.promise;
    return { ready: false, state: 'stopped' };
  };
  const recovery = f.gateway.recoverTransport('fixture recovery');
  const lookupStarted = Promise.withResolvers();
  const channelLookup = Promise.withResolvers();
  f.client.channels.fetch = () => {
    lookupStarted.resolve();
    return channelLookup.promise;
  };
  const targetReads = [];
  const fetchMessage = f.child.messages.fetch;
  f.child.messages.fetch = id => {
    targetReads.push(id);
    return fetchMessage(id);
  };
  const draining = [recovery];
  try {
    await recoveryStarted.promise;
    const first = f.gateway.consumer.issueTransportReceipt({ id: a.id });
    draining.push(first);
    await lookupStarted.promise;
    draining.push(f.gateway.consumer.issueTransportReceipt({ id: b.id }), f.gateway.stop());
    assert.equal(f.gateway.stopping, true);
    channelLookup.resolve(f.child);
    await first;
    const { outcome, retryable } = f.state.getTransportReceipt(a.id).outcome;
    assert.deepEqual({ targetReads, writes: f.reactions.length + f.sends.length, outcome, retryable }, {
      targetReads: [], writes: 0, outcome: 'not_sent', retryable: true
    });
  } finally {
    channelLookup.resolve(f.child);
    drainRecovery.resolve();
    await Promise.all(draining);
  }
  const queued = f.state.getTransportReceipt(b.id).outcome;
  assert.deepEqual([queued.outcome, queued.requestSkipped, queued.retryable], ['not_sent', true, true]);
});

run('clock jumps can release receipt waits early or extend them to the cap', async t => {
  const f = fixture(t);
  f.ready();
  const [short, long] = ['101', '102'].map(id => accept(f, id));
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const oneHour = 3600000;
  const reads = [];
  const fetchMessage = f.child.messages.fetch;
  f.child.messages.fetch = async id => {
    const firstRead = !reads.includes(id);
    reads.push(id);
    if (firstRead) throw limit({ retryAfterMs: id === short.id ? 1000 : oneHour });
    return fetchMessage(id);
  };
  const deliver = (message, retryOnly = false) => f.gateway.consumer.issueTransportReceipt(message, { retryOnly });
  await deliver(short);
  assert.equal((await deliver(short, true)).reason, 'rate-limited');
  t.mock.timers.setTime(now + 60000);
  const afterJump = await deliver(short, true);
  assert.deepEqual([afterJump.outcome.outcome, reads], ['sent', [short.id, short.id]]);

  await deliver(long);
  t.mock.timers.setTime(now - 10000);
  assert.equal((await deliver(long, true)).reason, 'rate-limited');
  t.mock.timers.tick(oneHour - 1);
  assert.equal((await deliver(long, true)).reason, 'rate-limited');
  t.mock.timers.tick(1);
  const atCap = await deliver(long, true);
  assert.deepEqual([atCap.outcome.outcome, reads], ['sent', [short.id, short.id, long.id, long.id]]);
});

run('storage caps extreme waits and removes an expired dormant row', async t => {
  const f = fixture(t);
  f.ready();
  const message = accept(f, '101');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  f.state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(waitKey('3000'), String(now - 1));
  f.child.messages.fetch = async () => { throw limit({ retryAfterMs: 1e12 }); };
  await f.gateway.consumer.issueTransportReceipt(message);
  assert.deepEqual({
    duration: Number(row(f.state, f.child.id)?.value) - now,
    expired: row(f.state, '3000')?.value
  }, { duration: 3600000, expired: undefined });
});

run('a backwards clock step persists a one-hour clamp on reread', async t => {
  const f = fixture(t);
  f.ready();
  const message = accept(f, '101');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  let reads = 0;
  const fetchMessage = f.child.messages.fetch;
  f.child.messages.fetch = async id => {
    if (++reads === 1) throw limit({ retryAfterMs: 3600000 });
    return fetchMessage(id);
  };
  await f.gateway.consumer.issueTransportReceipt(message);
  t.mock.timers.setTime(now - 10000);
  const reopened = new SurfaceState(f.state.dbPath);
  try {
    assert.equal(reopened.beginTransportReceipt('101', { retryOnly: true }).reason, 'rate-limited');
    assert.equal(Number(row(reopened, f.child.id)?.value), Date.now() + 3600000);
    t.mock.timers.tick(3600000);
    await f.gateway.consumer.issueTransportReceipt(message, { retryOnly: true });
    assert.equal(reads, 2);
    assert.equal(row(reopened, f.child.id), undefined);
  } finally {
    reopened.close();
  }
});

run('Gateway startup sweeps expired receipt waits without removing active waits', async t => {
  const f = fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const insert = f.state.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
  insert.run(waitKey('3000'), String(now));
  insert.run(waitKey('4000'), String(now + 2000));
  await assert.rejects(f.gateway.start(path.join(f.dir, 'missing.secret')), /secret file does not exist/);
  assert.deepEqual([row(f.state, '3000')?.value, row(f.state, '4000')?.value], [undefined, String(now + 2000)]);
});

for (const [name, code, active, state] of [
  ['deleted channel', 10003, false, undefined],
  ['missing access', 50001, true, 'unavailable'],
  ['missing permission', 50013, true, 'unavailable']
]) {
  run(`mixed 429 and ${name} keeps the existing disposition in both lookup owners`, async t => {
    const recovery = fixture(t);
    recovery.ready('100');
    recovery.client.channels.fetch = async () => { throw limit({ code }); };
    await recoverThread(recovery.gateway, recovery.state.getThreadEnrollment(recovery.child.id), new AbortController().signal,
      recovery.gateway.lifecycleEpoch, waitForRecoveryOperation);
    const outbound = fixture(t);
    outbound.ready();
    accept(outbound, '101');
    outbound.client.channels.fetch = async () => { throw limit({ code }); };
    await outbound.gateway.consumer.issueTransportReceipt({ id: '101' });
    for (const f of [recovery, outbound]) {
      const enrollment = f.state.getThreadEnrollment(f.child.id);
      assert.equal(Boolean(enrollment?.active), active);
      if (active) assert.equal(enrollment.state, state);
    }
  });
}
