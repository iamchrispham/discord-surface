'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HANDOFF_FAILURE_LOG_INTERVAL_MS, HANDOFF_INITIAL_DELAY_MS, HANDOFF_MAX_DELAY_MS, HANDOFF_NOT_RUN,
  createRecoveryHandoff } = require('../src/discord/recovery-handoff');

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
  assert.deepEqual(lines, [
    'recovery hand-off for reply 101 failed: database is locked',
    'recovery hand-off for reply 101 recovered after 3 minutes, 7 failed runs'
  ]);
  await handoff.idle();
  // After a quiet minute the delay starts over.
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS + 1);
  handoff.retry('reply 102', () => { runs += 1; });
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  await flush();
  assert.equal(runs, delays.length + 1);
});

test('a key failing at the one minute cap does not delay another key\'s first retry, and keeps its own cap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const handoff = createRecoveryHandoff({ logger: () => {} });
  let failingRuns = 0;
  handoff.retry('channel 1', () => {
    failingRuns += 1;
    throw new Error('database is locked');
  });
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) t.mock.timers.tick(delay);
  await flush();
  assert.equal(failingRuns, 7);
  const otherRuns = [];
  handoff.retry('reply 101', () => otherRuns.push(Date.now()));
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  await flush();
  assert.deepEqual(otherRuns, [123000 + HANDOFF_INITIAL_DELAY_MS]);
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS - HANDOFF_INITIAL_DELAY_MS - 1);
  assert.equal(failingRuns, 7);
  t.mock.timers.tick(1);
  assert.equal(failingRuns, 8);
  // The other key's success does not start the failing key's delay over.
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS - 1);
  assert.equal(failingRuns, 8);
  t.mock.timers.tick(1);
  assert.equal(failingRuns, 9);
  handoff.clear();
});

test('work running when stop begins is not queued again, after stop or after a restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let active = true;
  let runs = 0;
  const lines = [];
  const handoff = createRecoveryHandoff({ logger: line => lines.push(line), active: () => active });
  const rejects = [];
  handoff.retry('live intake 1000', () => {
    runs += 1;
    return new Promise((resolve, reject) => rejects.push(reject));
  });
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  assert.equal(runs, 1);
  // Stop drops the queue, then the Gateway's stop flag resets when stop ends and again on the next start.
  active = false;
  handoff.clear();
  active = true;
  rejects[0](new Error('database is locked'));
  await flush();
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS * 2);
  await flush();
  assert.equal(runs, 1);
  assert.deepEqual(lines, ['recovery hand-off for live intake 1000 failed: database is locked']);
  await handoff.idle();
  // Work handed off after the restart is still retried.
  handoff.retry('live intake 1000', () => { runs += 1; });
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  assert.equal(runs, 2);
});

test('a key starts again at the first delay after its quiet minute, and after stop even inside that minute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const handoff = createRecoveryHandoff({ logger: () => {} });
  const runs = [];
  const legacy = () => handoff.retry('legacy parent reconciliation', () => runs.push(Date.now()));
  legacy();
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  // Work that fails again in a later callback inside the quiet minute still backs off.
  legacy();
  t.mock.timers.tick(2 * HANDOFF_INITIAL_DELAY_MS);
  assert.deepEqual(runs, [1000, 3000]);
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS + 1);
  legacy();
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  assert.deepEqual(runs, [1000, 3000, 64001]);
  // Inside the quiet minute the next delay would double, but stop drops the key's delay with the queue.
  handoff.clear();
  legacy();
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  assert.deepEqual(runs, [1000, 3000, 64001, 65001]);
});

test('a key\'s delay entry is kept through its quiet minute and released after it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const handoff = createRecoveryHandoff({ logger: () => {} });
  handoff.retry('reply 101', () => {});
  t.mock.timers.tick(HANDOFF_INITIAL_DELAY_MS);
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS);
  handoff.retry('reply 102', () => {});
  assert.deepEqual(handoff.keys(), ['reply 101', 'reply 102']);
  t.mock.timers.tick(1);
  handoff.retry('reply 103', () => {});
  assert.deepEqual(handoff.keys(), ['reply 102', 'reply 103']);
  handoff.clear();
});

// Records each line with the mock clock's time, so a test reads when a line was written as well as what it says.
function timedLines() {
  const lines = [];
  return { lines, logger: line => lines.push([Date.now(), line]) };
}

// Ticks the mock clock one second at a time until it reaches `until`, letting each due run go first.
async function runUntil(t, until) {
  while (Date.now() < until) {
    t.mock.timers.tick(1000);
    await flush();
  }
}

test('a failure that repeats unchanged is logged when it starts, then once an hour, and once when it clears', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  const hour = HANDOFF_FAILURE_LOG_INTERVAL_MS;
  let message = 'canonical command not found';
  let failures = 0;
  let failing = true;
  handoff.retry('decision recovery 1000', () => {
    if (!failing) return;
    failures += 1;
    throw new Error(message);
  });
  await runUntil(t, 3 * hour + 2 * HANDOFF_MAX_DELAY_MS);
  const failedRuns = failures;
  assert.equal(failedRuns > 180, true, `${failedRuns} failed runs`);
  assert.deepEqual(lines.map(([at]) => at), [1000, 3_603_000, 7_203_000, 10_803_000]);
  assert.equal(lines[0][1], 'recovery hand-off for decision recovery 1000 failed: canonical command not found');
  assert.match(lines[1][1], /^recovery hand-off for decision recovery 1000 still failing after 1 hour, \d+ failed runs: canonical command not found$/);
  assert.match(lines[3][1], /still failing after 3 hours, \d+ failed runs: canonical command not found$/);
  // A changed text writes a line at once, and only the first change in an hour does.
  message = 'canonical child returned a different operation';
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  message = 'canonical settle exited with status 1';
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  failing = false;
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(lines.slice(4).map(([, line]) => line), [
    `recovery hand-off for decision recovery 1000 still failing after 3 hours, ${failedRuns + 1} failed runs: canonical child returned a different operation`,
    `recovery hand-off for decision recovery 1000 recovered after 3 hours, ${failedRuns + 2} failed runs`
  ]);
  // The next failure starts a new episode with its own first line.
  handoff.retry('decision recovery 1000', () => { throw new Error('canonical command not found'); });
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.equal(lines.at(-1)[1], 'recovery hand-off for decision recovery 1000 failed: canonical command not found');
  handoff.clear();
});

test('a failure whose text changes on every run still writes at most two lines an hour', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  let runs = 0;
  handoff.retry('reply 101', () => {
    runs += 1;
    throw new Error(`connect ETIMEDOUT 162.159.135.${runs}:443`);
  });
  await runUntil(t, 3 * HANDOFF_FAILURE_LOG_INTERVAL_MS);
  assert.equal(runs > 180, true, `${runs} runs`);
  assert.equal(lines.length <= 8, true, lines.map(([at, line]) => `${at} ${line}`).join('\n'));
  // Any three lines in a row span at least an hour.
  for (let index = 2; index < lines.length; index += 1) {
    assert.equal(lines[index][0] - lines[index - 2][0] >= HANDOFF_FAILURE_LOG_INTERVAL_MS, true, `lines ${index - 2} to ${index}`);
  }
  handoff.clear();
});

test('a failing key\'s line state outlives a slow run past its quiet minute, and stop releases it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  let active = true;
  const handoff = createRecoveryHandoff({ logger, active: () => active });
  // Each run takes two minutes on the mock clock before it fails.
  const slow = () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('canonical run timed out')), 2 * HANDOFF_MAX_DELAY_MS));
  handoff.retry('decision recovery 1000', slow);
  // A run that ends past the key's quiet minute starts its delay over, and that must not start the failure over.
  await runUntil(t, 10 * HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(lines.map(([, line]) => line), ['recovery hand-off for decision recovery 1000 failed: canonical run timed out']);
  // Stop releases it: once the run in flight has ended, the same failure after a restart is a new first line.
  active = false;
  handoff.clear();
  await runUntil(t, Date.now() + 2 * HANDOFF_MAX_DELAY_MS);
  active = true;
  const before = lines.length;
  handoff.retry('decision recovery 1000', () => { throw new Error('canonical run timed out'); });
  await runUntil(t, Date.now() + HANDOFF_INITIAL_DELAY_MS);
  assert.deepEqual(lines.slice(before).map(([, line]) => line), ['recovery hand-off for decision recovery 1000 failed: canonical run timed out']);
  handoff.clear();
});

test('a failure a caller hands over is logged by the same rule, and a run that hands its key back has not recovered', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  let handsBack = true;
  // Like a decision recovery whose catch hands its failure over while the rerun that started it is still running.
  const rerun = () => {
    if (handsBack) handoff.retry('decision recovery 1000', rerun, new Error('canonical command not found'));
  };
  rerun();
  rerun();
  await runUntil(t, 10 * HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(lines.map(([, line]) => line), ['recovery hand-off for decision recovery 1000 failed: canonical command not found']);
  handsBack = false;
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.match(lines.at(-1)[1], /^recovery hand-off for decision recovery 1000 recovered after 10 minutes, \d+ failed runs$/);
  assert.equal(lines.length, 2);
});

test('a run that hands its key back with a failure and then fails with it counts as one failed run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const lines = [];
  let failedRuns = 0;
  const handoff = createRecoveryHandoff({ logger: line => lines.push([line, failedRuns]) });
  let failing = true;
  // Like a decision rerun whose decision recovery hands its failure over before the rerun rejects with the same cause.
  const rerun = async () => {
    if (!failing) return;
    failedRuns += 1;
    const error = new Error('database is locked');
    handoff.retry('decision recovery all channels', rerun, error);
    throw error;
  };
  failedRuns += 1;
  handoff.retry('decision recovery all channels', rerun, new Error('database is locked'));
  await runUntil(t, HANDOFF_FAILURE_LOG_INTERVAL_MS + HANDOFF_MAX_DELAY_MS);
  failing = false;
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.equal(failedRuns > 60, true, `${failedRuns} failed runs`);
  const [first, hourly, last] = lines;
  assert.deepEqual(first, ['recovery hand-off for decision recovery all channels failed: database is locked', 1]);
  assert.equal(hourly[0], `recovery hand-off for decision recovery all channels still failing after 1 hour, ${hourly[1]} failed runs: database is locked`);
  assert.equal(last[0], `recovery hand-off for decision recovery all channels recovered after 1 hour, ${failedRuns} failed runs`);
  assert.equal(lines.length, 3);
});

test('a run whose work hands its key back with one failure and then fails with another logs its own text and counts once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  const key = 'decision recovery all channels';
  let failing = true;
  let runs = 0;
  // Like a decision rerun whose decision recovery hands back a locked database before the rerun's own pass gets a 503.
  const rerun = async () => {
    if (!failing) return;
    runs += 1;
    handoff.retry(key, rerun, new Error('database is locked'));
    await Promise.resolve();
    throw new Error('Discord HTTP 503');
  };
  handoff.retry(key, rerun, new Error('database is locked'));
  await runUntil(t, 10 * HANDOFF_MAX_DELAY_MS);
  failing = false;
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.equal(runs > 10, true, `${runs} runs`);
  assert.deepEqual(lines.map(([, line]) => line), [
    `recovery hand-off for ${key} failed: database is locked`,
    `recovery hand-off for ${key} still failing after 1 second, 2 failed runs: Discord HTTP 503`,
    `recovery hand-off for ${key} recovered after 10 minutes, ${runs + 1} failed runs`
  ]);
});

test('a failure another caller hands in while a run is in flight is counted, and so is the run\'s own failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  const key = 'decision recovery all channels';
  const rejects = [];
  handoff.retry(key, () => new Promise((resolve, reject) => rejects.push(reject)), new Error('database is locked'));
  await runUntil(t, HANDOFF_INITIAL_DELAY_MS);
  assert.equal(rejects.length, 1);
  handoff.retry(key, () => {}, new Error('database is locked'));
  rejects[0](new Error('Discord HTTP 503'));
  await flush();
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(lines.map(([, line]) => line), [
    `recovery hand-off for ${key} failed: database is locked`,
    `recovery hand-off for ${key} still failing after 1 second, 3 failed runs: Discord HTTP 503`,
    `recovery hand-off for ${key} recovered after 3 seconds, 3 failed runs`
  ]);
});

test('a key that failed writes one closing line when stop ends it, and a key that never failed writes none', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  let active = true;
  const handoff = createRecoveryHandoff({ logger, active: () => active });
  handoff.retry('reply 101', () => { throw new Error('database is locked'); }, new Error('database is locked'));
  await runUntil(t, 3 * HANDOFF_MAX_DELAY_MS);
  handoff.retry('reply 102', () => {});
  active = false;
  handoff.clear();
  handoff.clear();
  assert.deepEqual(lines.map(([, line]) => line), [
    'recovery hand-off for reply 101 failed: database is locked',
    'recovery hand-off for reply 101 ended without recovering after 3 minutes, 8 failed runs: stopped'
  ]);
});

test('a run that tries no work writes no recovered line and ends the failure, unless it hands its key back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  const failure = () => new Error('Discord HTTP 503');
  let outcome;
  const rerun = key => () => {
    if (outcome === 'fail') throw failure();
    if (outcome === 'not run') return HANDOFF_NOT_RUN;
    if (outcome === 'not run later') return Promise.resolve(HANDOFF_NOT_RUN);
    if (outcome === 'hand back') {
      outcome = 'done';
      handoff.retry(key, rerun(key));
      return HANDOFF_NOT_RUN;
    }
  };
  const key = 'intake boundary retry 1000';
  // The second pass writes a first line again, so the first pass's rerun that tried nothing ended the failure.
  for (const notRun of ['not run', 'not run later']) {
    const before = lines.length;
    outcome = 'fail';
    handoff.retry(key, rerun(key), failure());
    await runUntil(t, Date.now() + 10_000);
    outcome = notRun;
    await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
    const [first, closing, ...rest] = lines.slice(before).map(([, line]) => line);
    assert.deepEqual({ first, rest }, { first: `recovery hand-off for ${key} failed: Discord HTTP 503`, rest: [] });
    assert.match(closing, new RegExp(`^recovery hand-off for ${key} ended without recovering after \\d+ seconds, \\d+ failed runs?: ` +
      'another recovery owns the work$'));
  }
  const handsBack = 'live attachment release 1000';
  outcome = 'fail';
  handoff.retry(handsBack, rerun(handsBack), failure());
  await runUntil(t, Date.now() + 10_000);
  outcome = 'hand back';
  await runUntil(t, Date.now() + HANDOFF_MAX_DELAY_MS);
  assert.deepEqual(lines.slice(4).map(([, line]) => line), [
    `recovery hand-off for ${handsBack} failed: Discord HTTP 503`,
    `recovery hand-off for ${handsBack} recovered after 31 seconds, 4 failed runs`
  ]);
  handoff.clear();
});

test('a caught value that is not an Error is a failure, and is logged by the same rule', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { lines, logger } = timedLines();
  const handoff = createRecoveryHandoff({ logger });
  const unreadableMessage = { get message() { throw new Error('message getter failed'); } };
  const caught = [undefined, undefined, Object.create(null), unreadableMessage, 0];
  let runs = 0;
  const rerun = () => Promise.reject(caught[Math.min(runs++, caught.length - 1)]);
  // A caller that caught undefined still hands over a failure.
  handoff.retry('reply 101', rerun, undefined);
  await runUntil(t, 10 * HANDOFF_MAX_DELAY_MS);
  assert.equal(runs > 10, true, `${runs} runs`);
  assert.deepEqual(lines, [
    [0, 'recovery hand-off for reply 101 failed: undefined'],
    [7000, 'recovery hand-off for reply 101 still failing after 7 seconds, 4 failed runs: a value that cannot be printed']
  ]);
  handoff.clear();
});

test('a stopped hand-off drops its queue and takes no new work, so startup recovery owns it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let active = true;
  const ran = [];
  const lines = [];
  const handoff = createRecoveryHandoff({ logger: line => lines.push(line), active: () => active });
  handoff.retry('before stop', () => ran.push('before stop'));
  active = false;
  handoff.clear();
  handoff.retry('after stop', () => ran.push('after stop'));
  // A catch that hands over its failure after stop has no line of its own, so the hand-off writes it once.
  handoff.retry('reconnect recovery 2', () => ran.push('after stop'), new Error('database is locked'));
  await handoff.idle();
  t.mock.timers.tick(HANDOFF_MAX_DELAY_MS * 2);
  await flush();
  assert.deepEqual(ran, []);
  assert.deepEqual(lines, ['recovery hand-off for reconnect recovery 2 failed: database is locked']);
});
