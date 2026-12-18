'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
// Taken before any test mocks timers, so the operating-system test below waits in real time.
const { setTimeout: realDelay } = require('node:timers/promises');
const { HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS } = require('../src/discord/recovery-handoff');
const { MESSAGE_STATES, READINESS } = require('../src/state');
const { ids, obstruct, options, setup, startGateway, tick } = require('./resend-recovery-fixture');

const OS_NOTICE_BOUND_MS = 60_000;

test('a separate SQLite writer approves a resend without a wake or a successor', options, async t => {
  const { f, wake, approve, notice } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  await f.gateway.acknowledgments.drain();
  // The startup read runs first, so only the store notice can schedule the read that finds the approval.
  await tick(t, 50);
  approve('101');
  notice();
  await tick(t, 50);
  await tick(t, HANDOFF_INITIAL_DELAY_MS - 1);
  assert.deepEqual(ids(f), []);
  await tick(t, 1);
  assert.deepEqual(ids(f), ['101']);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.REPLIED);

  wake.request();
  await wake.wait();
  for (let check = 0; check < 9; check++) await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
});

test('a resend another connection approves is dispatched with no folder event and no wake', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  await f.gateway.acknowledgments.drain();
  // The start-up read and the poll's first look both run before the approval.
  await tick(t, 100);
  approve('101');
  // One poll turn, the watch's settle time, then the first owner check.
  await tick(t, 100);
  await tick(t, 50);
  await tick(t, HANDOFF_INITIAL_DELAY_MS);
  const soon = ids(f);
  for (let minute = 0; minute < 60; minute++) await tick(t, 60_000);
  assert.deepEqual({ soon, afterAnHour: ids(f) }, { soon: ['101'], afterAnHour: ['101'] });
});

test('the operating system reports a separate writer to the store folder watch', { timeout: 2 * OS_NOTICE_BOUND_MS }, async t => {
  const { f, approve } = setup(t, { realWatch: true });
  const watch = fs.watch;
  const reported = [];
  let heard;
  t.mock.method(fs, 'watch', (directory, listener) => watch(directory, (event, name) => {
    listener(event, name);
    reported.push(String(name));
    heard?.(true);
  }));
  await startGateway(f);
  obstruct(f, '101');
  await f.gateway.acknowledgments.drain();
  await tick(t, 50);
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  approve('101');
  const deadline = performance.now() + OS_NOTICE_BOUND_MS;
  let touches = 0;
  while (!f.gateway.recoveryHandoff.keys().length) {
    assert.ok(performance.now() < deadline, `the Gateway did not find the approval within ${OS_NOTICE_BOUND_MS} ms. `
      + `File events the operating system delivered for the store folder: ${[...new Set(reported)].join(', ') || 'none'}. `
      + 'With none, suspect the operating system file-event service (fseventsd on macOS), not the Gateway.');
    const event = new Promise(resolve => { heard = resolve; });
    if (await Promise.race([event, realDelay(1000, false, { ref: false })])) await tick(t, 50);
    else {
      // The operating system can drop an event outright, so each quiet second gets a fresh store-file change.
      const at = (performance.timeOrigin + performance.now()) / 1000;
      fs.utimesSync(f.state.dbPath, at, at);
      touches++;
    }
  }
  t.diagnostic(`store file touched ${touches} times before the Gateway noticed`);
  await tick(t, HANDOFF_INITIAL_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
});

test('idle Gateway keeps its baseline timers and a received wake dispatches immediately', options, async t => {
  const { f, scheduled, wake, approve } = setup(t);
  await startGateway(f);
  await tick(t, 50);
  const counts = [];
  for (let turn = 0; turn < 3; turn++) {
    const before = scheduled.mock.callCount();
    await tick(t, 100);
    counts.push(scheduled.mock.callCount() - before);
  }
  assert.deepEqual(counts, [1, 1, 1]);
  await f.gateway.acknowledgments.drain();
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  assert.deepEqual(ids(f), []);

  obstruct(f, '101');
  approve('101', true);
  await wake.wait();
  assert.deepEqual(ids(f), ['101']);
  const receipts = f.state.listReceipts().filter(row => row.discord_id === '101').map(row => row.kind);
  await f.gateway.acknowledgments.drain();
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
  assert.deepEqual(f.state.listReceipts().filter(row => row.discord_id === '101' && row.kind === 'dispatching').map(row => row.kind),
    receipts.filter(kind => kind === 'dispatching'));
});

test('the same owner check waits for binding readiness and preserves message order', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  obstruct(f, '102');
  f.state.markIntakeBoundary(f.parent.id, READINESS.PENDING, 'fixture holding intake');
  approve('102');
  approve('101');
  await f.gateway.acknowledgments.drain();
  for (const elapsed of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) await tick(t, elapsed);
  assert.deepEqual(ids(f), []);
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);

  f.state.markIntakeBoundary(f.parent.id, READINESS.READY);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101', '102']);
  await f.gateway.acknowledgments.drain();
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101', '102']);
});

test('startup finds an approved row and a stopped Gateway hands it back to SQLite', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  await f.gateway.acknowledgments.drain();
  obstruct(f, '101');
  approve('101');
  await f.gateway.acknowledgments.drain();
  assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
  await f.gateway.stop();
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), []);
  assert.equal(f.state.getMessage('101').state, MESSAGE_STATES.ACCEPTED);

  f.replaceStoppedGateway();
  await startGateway(f);
  await tick(t, 50);
  await tick(t, HANDOFF_MAX_DELAY_MS - 50);
  assert.deepEqual(ids(f), ['101']);
});

test('a busy store retries on elapsed time and a withdrawn approval is not dispatched', options, async t => {
  const { f, approve } = setup(t);
  await startGateway(f);
  obstruct(f, '101');
  approve('101');
  await f.gateway.acknowledgments.drain();
  const lookup = f.state.undispatchedResendApprovals.bind(f.state);
  let busy = true;
  t.mock.method(f.state, 'undispatchedResendApprovals', scope => {
    if (busy && scope?.includes('101')) throw Object.assign(new Error('fixture store busy'), { code: 'SQLITE_BUSY' });
    return lookup(scope);
  });
  await tick(t, 1000);
  assert.deepEqual(ids(f), []);
  busy = false;
  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() - 300_000);
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);

  obstruct(f, '102');
  approve('102');
  await f.gateway.acknowledgments.drain();
  f.state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REJECTED, '102');
  await tick(t, HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(ids(f), ['101']);
  assert.deepEqual(f.gateway.recoveryHandoff.keys(), []);
});

for (const order of ['wake first', 'owner check first', 'same tick']) {
  test(`the wake and owner check dispatch and claim once (${order})`, options, async t => {
    const { f, wake, approve } = setup(t);
    await startGateway(f);
    obstruct(f, '101');
    const claims = () => f.state.listReceiptsOfKind('dispatching', undefined, '101').length;
    const priorClaims = claims();
    approve('101');
    await f.gateway.acknowledgments.drain();
    assert.equal(f.gateway.recoveryHandoff.keys().length, 1);
    assert.deepEqual(ids(f), []);

    if (order === 'wake first') {
      wake.request();
      await wake.wait();
      assert.deepEqual(ids(f), ['101']);
      await tick(t, HANDOFF_INITIAL_DELAY_MS);
    } else if (order === 'owner check first') {
      await tick(t, HANDOFF_INITIAL_DELAY_MS);
      assert.deepEqual(ids(f), ['101']);
      wake.request();
      await wake.wait();
      obstruct(f, '102');
      approve('102');
      await f.gateway.acknowledgments.drain();
      await tick(t, HANDOFF_INITIAL_DELAY_MS);
      await tick(t, HANDOFF_INITIAL_DELAY_MS * 2);
      assert.equal(ids(f).filter(id => id === '102').length, 1);
    } else {
      const deadline = Date.now() + HANDOFF_INITIAL_DELAY_MS;
      t.mock.timers.setTime(deadline);
      wake.request();
      await wake.wait();
      assert.deepEqual(ids(f), ['101']);
      await tick(t, 0);
      assert.equal(Date.now(), deadline);
    }

    await tick(t, HANDOFF_INITIAL_DELAY_MS * 2);
    assert.equal(claims() - priorClaims, 1);
    assert.deepEqual(ids(f).filter(id => id === '101'), ['101']);
  });
}
