'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS, createRecoveryHandoff } = require('../src/discord/recovery-handoff');

const flush = () => new Promise(resolve => setImmediate(resolve));

test('attempt runs the work now, and a throw reaches the caller and queues the recovery once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const handoff = createRecoveryHandoff({ logger: () => {} });
  const recovered = [];
  assert.equal(handoff.attempt('fine', () => 'result'), 'result');
  assert.throws(() => handoff.attempt('stranded', () => { throw new Error('database is locked'); }, () => recovered.push('first')),
    /database is locked/);
  handoff.retry('stranded', () => recovered.push('duplicate'));
  let idle = false;
  handoff.idle().then(() => { idle = true; });
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS - 1);
  await flush();
  assert.deepEqual({ recovered, idle }, { recovered: [], idle: false });
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual({ recovered, idle }, { recovered: ['first'], idle: true });
});

test('work that keeps failing runs again on a delay that doubles to a one minute cap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const lines = [];
  const handoff = createRecoveryHandoff({ logger: line => lines.push(line) });
  let failing = true;
  let runs = 0;
  handoff.retry('reply 101', () => {
    runs += 1;
    if (failing) throw new Error('database is locked');
  });
  const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
  assert.equal(delays[0], HANDOFF_INITIAL_DELAY_MS);
  assert.equal(delays.at(-1), HANDOFF_MAX_DELAY_MS);
  for (const [index, delay] of delays.entries()) {
    if (index === delays.length - 1) failing = false;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(runs, index, `no run before ${delay} ms`);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(runs, index + 1, `a run at ${delay} ms`);
  }
  assert.equal(lines.length, delays.length - 1);
  assert.equal(lines[0], 'recovery hand-off for reply 101 failed: database is locked');
  await handoff.idle();
  // After a quiet minute the delay starts over.
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS + 1);
  handoff.retry('reply 102', () => { runs += 1; });
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  await flush();
  assert.equal(runs, delays.length + 1);
});

test('a stopped hand-off drops its queue and takes no new work, so startup recovery owns it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let active = true;
  const ran = [];
  const handoff = createRecoveryHandoff({ logger: () => {}, active: () => active });
  handoff.retry('before stop', () => ran.push('before stop'));
  active = false;
  handoff.clear();
  handoff.retry('after stop', () => ran.push('after stop'));
  await handoff.idle();
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS * 2);
  await flush();
  assert.deepEqual(ran, []);
});
