'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { SnowflakeUtil } = require('discord.js');
const { noticeWait } = require('../src/state/notice-retries');
const { setup, reconcile, DAY, START } = require('./notice-history-fixture');

const ROUTES = ['dispatch', 'uncertain', 'decision', 'parent'];
const DUE = START + 60_000;
const FINAL = START + 4_260_000 + DAY;
const ACCEPTED = { ok: true, json: async () => ({ id: 'accepted' }) };
const UNAVAILABLE = { ok: false, status: 503 };

function writerFor(t, h, gateway) {
  const writer = new DatabaseSync(h.dbPath);
  if (!gateway.state.recordRecoveredNotice) gateway.state.db.exec('PRAGMA busy_timeout=0');
  let locked = false;
  t.after(() => {
    if (locked) writer.exec('ROLLBACK');
    writer.close();
  });
  return {
    begin() {
      writer.exec('BEGIN IMMEDIATE');
      locked = true;
    },
    release() {
      if (!locked) return;
      writer.exec('ROLLBACK');
      locked = false;
    }
  };
}

function trackTry(t, h, gateway) {
  const trace = { starts: [], authorizations: [] };
  const begin = gateway.state.beginNotSubmittedNotice.bind(gateway.state);
  t.mock.method(gateway.state, 'beginNotSubmittedNotice', (...args) => {
    trace.starts.push({ at: Date.now(), firstRequest: h.requests.length });
    return begin(...args);
  });
  const original = gateway.state.authorizeNotSubmittedNoticeAttempt?.bind(gateway.state);
  gateway.state.authorizeNotSubmittedNoticeAttempt = (...args) => {
    trace.authorizations.push(Date.now());
    return original ? original(...args) : true;
  };
  return trace;
}

function waits(h) {
  return [noticeWait(h.state, h.destination), noticeWait(h.state, 'other')];
}

async function prepareFinalTry(t, h, gateway) {
  h.accepts = false;
  const lose = t.mock.method(gateway.state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost POST outcome'); });
  for (const offset of [0, 60_000, 660_000, 4_260_000]) {
    t.mock.timers.setTime(START + offset);
    await reconcile(gateway);
  }
  lose.mock.restore();
  assert.equal(h.attempts().length, 4);
}

test('F1 a rate-limited read leaves each later due try free to find the original', { timeout: 5000 }, async t => {
  for (const route of ROUTES) {
    await t.test(route, async t => {
      const h = setup(t, route);
      await h.loseFirstOutcome();
      const original = h.history[0].id;
      const gateway = h.reopen();
      const lose = t.mock.method(gateway.state, 'recordNotSubmittedNoticeOutcome', (id, outcome) => {
        assert.equal(outcome, 'unknown', 'only the failed POST reaches outcome handling');
        throw new Error('lost POST outcome');
      });
      h.postResult = () => UNAVAILABLE;
      h.readStatus = () => ({ ok: false, status: 429, headers: { 'retry-after': '2' } });
      await reconcile(gateway);
      lose.mock.restore();
      assert.deepEqual(h.postTimes, [START, START + 2 * DAY]);
      assert.deepEqual(waits(h), [0, 0]);
      assert.deepEqual(h.outcomes(), []);

      h.readStatus = undefined;
      h.postResult = undefined;
      t.mock.timers.setTime(START + 2 * DAY + 600_000);
      await reconcile(gateway);
      assert.equal(h.reads.length, 2);
      assert.equal(h.posts.length, 2);
      assert.equal(h.attempts().length, 2);
      assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [original]);
    });
  }
});

for (const action of ['stop', 'disconnect']) {
  test(`F2 ${action} during the read equals main interrupted just before the final try`, { timeout: 5000 }, async t => {
    const h = setup(t, 'dispatch');
    const gateway = h.gateway();
    await prepareFinalTry(t, h, gateway);
    const rows = h.savedRows();
    const postTimes = h.postTimes.slice();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    h.readStatus = read => { entered.resolve(read.signal); return release.promise; };
    t.mock.timers.setTime(FINAL);
    const work = reconcile(gateway);
    const signal = await entered.promise;
    const stopped = action === 'stop' ? gateway.stop() : gateway.pauseConnection('test disconnect');
    release.resolve(503);
    await Promise.all([stopped, work]);
    assert.equal(signal.aborted, true);
    assert.deepEqual(h.savedRows(), rows);
    assert.deepEqual(waits(h), [0, 0]);
    assert.deepEqual(h.postTimes, postTimes);
    h.readStatus = () => 503;
    h.postResult = () => ACCEPTED;
    await reconcile(h.reopen());
    assert.deepEqual(h.postTimes, [...postTimes, FINAL]);
    assert.deepEqual(h.outcomes().map(row => [row.try, row.outcome, row.noticeMessageId]), [[5, 'sent', 'accepted']]);
  });
}

test('F3 the POST gets a fresh window to read its own global 429 body', { timeout: 5000 }, async t => {
  const h = setup(t, 'parent');
  h.accepts = false;
  await h.loseFirstOutcome();
  t.mock.timers.setTime(DUE);
  const gateway = h.reopen();
  const trace = trackTry(t, h, gateway);
  h.lookup = () => t.mock.timers.setTime(Date.now() + 400);
  let historyBodyRead = false;
  h.readStatus = () => ({ ok: false, status: 429, headers: { 'retry-after': '2' }, json() {
    historyBodyRead = true;
    t.mock.timers.setTime(Date.now() + 800);
    return { retry_after: 7.25, global: true };
  } });
  h.postResult = () => ({ ok: false, status: 429, headers: { 'retry-after': '2' }, json() {
    t.mock.timers.setTime(Date.now() + 800);
    return { retry_after: 7.25, global: true };
  } });
  await reconcile(gateway);
  assert.equal(historyBodyRead, false);
  assert.deepEqual(trace.starts.map(entry => entry.at - DUE), [400]);
  assert.deepEqual(h.postTimes, [START, DUE + 800]);
  assert.deepEqual(waits(h), [DUE + 800 + 7250, DUE + 800 + 7250]);
  assert.deepEqual(h.outcomes().map(row => [row.try, row.outcome, row.unspent]), [[2, 'rate_limited', true]]);
});

test('F4 a slow failed read holds the queue before it reserves a retry', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  h.accepts = false;
  await h.loseFirstOutcome();
  h.addFailedSource('201', h.destination);
  h.accepts = true;
  const gateway = h.reopen();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.readStatus = () => { entered.resolve(); return release.promise; };
  t.mock.timers.setTime(DUE);
  const work = reconcile(gateway);
  await entered.promise;
  const waiting = [h.attempts().length, h.attempts('201').length];
  t.mock.timers.tick(200);
  release.resolve(503);
  await work;
  assert.deepEqual(waiting, [1, 0]);
  assert.deepEqual(h.postTimes, [START, DUE + 200, DUE + 200]);
  assert.equal(h.attempts()[1].dueAt, DUE + 200 + 600_000);
  assert.equal(h.attempts('201')[0].dueAt, DUE + 200 + 60_000);
});

test('two history deadlines delay the next notice by two read limits', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch', 'listener refused', 2);
  const initial = h.gateway();
  h.accepts = false;
  const lose = t.mock.method(h.state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost outcome'); });
  await reconcile(initial);
  lose.mock.restore();
  await initial.stop();
  assert.equal(h.posts.length, 2);
  assert.equal(h.reads.length, 0);

  h.addFailedSource('202', h.destination);
  h.accepts = true;
  const wake = START + 2 * DAY;
  t.mock.timers.setTime(wake);
  const gateway = h.reopen();
  const limit = gateway.recoveryTimeoutMs;
  assert.equal(limit, 1_000);
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const pending = Promise.withResolvers();
  h.readStatus = read => {
    entered[h.reads.length - 1].resolve(read);
    return pending.promise;
  };
  const work = reconcile(gateway);
  try {
    for (const [index, read] of entered.entries()) {
      const { at, signal } = await read.promise;
      assert.equal(at, wake + index * limit);
      t.mock.timers.tick(limit - 1);
      assert.equal(h.attempts('202').length, 0);
      t.mock.timers.tick(1);
      assert.equal(signal.aborted, true);
    }
    await work;
  } finally {
    pending.resolve(503);
  }
  assert.deepEqual(h.postTimes.slice(2), [wake + limit, wake + 2 * limit, wake + 2 * limit]);
  assert.equal(h.posts.at(-1).message_reference.message_id, '202');
});

test('F5 a busy match save cannot spend the final try before the POST', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  const gateway = h.gateway();
  await prepareFinalTry(t, h, gateway);
  const writer = writerFor(t, h, gateway);
  const originalTimeout = gateway.state.db.prepare('PRAGMA busy_timeout').get().timeout;
  const busy = [];
  for (const method of ['recordRecoveredNotice', 'authorizeNotSubmittedNoticeAttempt']) {
    const original = gateway.state[method]?.bind(gateway.state);
    if (!original) continue;
    t.mock.method(gateway.state, method, (...args) => {
      try { return original(...args); }
      catch (error) {
        busy.push(error.errcode);
        writer.release();
        throw error;
      }
    });
  }
  h.readStatus = read => {
    writer.begin();
    read.snapshot = [{ id: SnowflakeUtil.generate({ timestamp: START }).toString(), author: { id: 'bot' },
      content: h.posts[0].content, message_reference: h.posts[0].message_reference }];
  };
  h.postResult = () => ACCEPTED;
  t.mock.timers.setTime(FINAL);
  await reconcile(gateway);
  assert.deepEqual(busy, [5]);
  assert.equal(gateway.state.db.prepare('PRAGMA busy_timeout').get().timeout, originalTimeout);
  assert.deepEqual(h.postTimes, [START, START + 60_000, START + 660_000, START + 4_260_000, FINAL]);
  assert.deepEqual(h.outcomes().map(row => [row.try, row.outcome, row.noticeMessageId]), [[5, 'sent', 'accepted']]);
});

test('overlapping retry triggers share one history read and settle the original attempt', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  await h.loseFirstOutcome();
  const gateway = h.reopen();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.readStatus = () => { entered.resolve(); return release.promise; };
  const work = reconcile(gateway);
  await entered.promise;
  gateway.notSubmittedFollowUp.resendFailureNotice(gateway.state.getMessage(h.id));
  release.resolve();
  await work;
  assert.equal(h.reads.length, 1);
  assert.equal(h.posts.length, 1);
  assert.equal(h.attempts().length, 1);
  assert.equal(h.outcomes()[0].attemptId, h.savedRows()[0].id);
});

test('a direct retry trigger reads history without another scan', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  await h.loseFirstOutcome();
  const gateway = h.reopen();
  gateway.notSubmittedFollowUp.resendFailureNotice(gateway.state.getMessage(h.id));
  await Promise.all([...gateway.inFlight]);
  assert.equal(h.reads.length, 1);
  assert.equal(h.posts.length, 1);
  assert.equal(h.outcomes()[0].noticeMessageId, h.history[0].id);
});

test('an exclusive store lock gets one notice lookup before the retry stands down', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  h.accepts = false;
  await h.loseFirstOutcome();
  const gateway = h.reopen();
  const stored = gateway.state.getMessage(h.id);
  const rows = h.savedRows();
  const writer = new DatabaseSync(h.dbPath);
  const { timeout } = gateway.state.db.prepare('PRAGMA busy_timeout').get();
  assert.equal(timeout, 5_000);
  gateway.state.db.exec('PRAGMA busy_timeout = 40');
  const errors = [];
  const getMessage = gateway.state.getMessage.bind(gateway.state);
  t.mock.method(gateway.state, 'getMessage', (...args) => {
    try { return getMessage(...args); }
    catch (error) { errors.push(error.errcode); throw error; }
  });
  writer.exec('BEGIN EXCLUSIVE');
  try {
    gateway.notSubmittedFollowUp.resendFailureNotice(stored);
  } finally {
    writer.close();
  }
  assert.deepEqual(errors, [5]);
  assert.deepEqual(h.savedRows(), rows);
  assert.equal(h.reads.length, 0);
  assert.equal(h.posts.length, 1);
  assert.equal(gateway.state.db.prepare('PRAGMA busy_timeout').get().timeout, 40);

  h.accepts = true;
  await reconcile(gateway);
  assert.equal(h.posts.length, 2);
  assert.equal(h.attempts().length, 2);
});

test('a late thread outcome settles the notice while the parent history read is in flight', { timeout: 5000 }, async t => {
  const h = setup(t, 'parent');
  await h.loseFirstOutcome();
  h.readStatus = () => {
    h.state.receipt(h.id, 'dispatch-failed-notice-outcome', {
      failed: true, outcome: 'sent', noticeMessageId: 'thread-post'
    });
  };
  await reconcile(h.reopen());
  assert.equal(h.reads.length, 1);
  assert.equal(h.posts.length, 1);
  assert.equal(h.attempts().length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), ['thread-post']);
});

for (const settlesDuringRead of [true, false]) {
  test(`a ${settlesDuringRead ? 'refused' : 'successful'} history save only notifies for a committed receipt`,
    { timeout: 5000 }, async t => {
      const h = setup(t, 'parent');
      await h.loseFirstOutcome();
      const gateway = h.reopen();
      const historyId = h.history[0].id;
      if (settlesDuringRead) {
        h.readStatus = () => {
          h.state.receipt(h.id, 'dispatch-failed-notice-outcome', {
            failed: true, outcome: 'sent', noticeMessageId: 'settled-by-other-connection'
          });
        };
      }
      const saved = [];
      const notified = [];
      const record = gateway.state.recordRecoveredNotice.bind(gateway.state);
      t.mock.method(gateway.state, 'recordRecoveredNotice', (...args) => {
        const unsubscribe = gateway.state.observeCommits(() => notified.push(h.outcomes().map(row => row.noticeMessageId)));
        try {
          const result = record(...args);
          saved.push(result);
          return result;
        } finally {
          unsubscribe();
        }
      });
      await reconcile(gateway);
      assert.deepEqual(saved, [!settlesDuringRead]);
      assert.deepEqual(notified, settlesDuringRead ? [] : [[historyId]]);
      assert.deepEqual(h.outcomes().map(row => row.noticeMessageId),
        [settlesDuringRead ? 'settled-by-other-connection' : historyId]);
      assert.equal(h.posts.length, 1);
    });
}

const mainRetry = {
  dispatch: { attempt: 9, requests: [['POST', 'channel', 0]] },
  uncertain: { attempt: 9, requests: [['POST', 'channel', 0]] },
  decision: { attempt: 18, requests: [['lookup', '12345', 0], ['POST', '12345', 250]] },
  parent: { attempt: 20, requests: [['lookup', 'channel', 0], ['POST', 'channel', 250]] }
};

for (const route of ROUTES) {
  for (const mode of ['lookup failed', 'GET failed', 'destination 429', 'global 429 with slow body', 'busy store', 'deadline']) {
    test(`${route}: ${mode} preserves the requests and rows of main's retry`, { timeout: 5000 }, async t => {
      const h = setup(t, route);
      const busyStore = mode === 'busy store';
      h.accepts = busyStore;
      await h.loseFirstOutcome();
      t.mock.timers.setTime(DUE);
      const gateway = h.reopen();
      const trace = trackTry(t, h, gateway);
      const initialRows = h.savedRows();
      const firstProbeRequest = h.requests.length;
      const entered = Promise.withResolvers();
      const checkpoints = [];
      let historyLookup = true;
      let consumedBody = false;
      let sqliteError;
      h.lookup = () => {
        if (!historyLookup) return t.mock.timers.setTime(Date.now() + 250);
        historyLookup = false;
        t.mock.timers.setTime(Date.now() + 100);
        if (mode === 'lookup failed') throw new Error('history lookup failed');
      };
      const writer = busyStore ? writerFor(t, h, gateway) : null;
      if (writer && gateway.state.recordRecoveredNotice) {
        const record = gateway.state.recordRecoveredNotice.bind(gateway.state);
        t.mock.method(gateway.state, 'recordRecoveredNotice', (...args) => {
          try { return record(...args); }
          catch (error) { sqliteError = error.errcode; throw error; }
          finally { writer.release(); }
        });
      }
      h.readStatus = () => {
        checkpoints.push(h.savedRows());
        if (writer && gateway.state.recordRecoveredNotice) writer.begin();
        if (mode === 'deadline') {
          entered.resolve();
          return new Promise(() => {});
        }
        if (mode === 'destination 429') return { ok: false, status: 429, headers: { 'retry-after': '2' } };
        if (mode === 'global 429 with slow body') return {
          ok: false, status: 429, headers: { 'retry-after': '8' },
          json() { consumedBody = true; return new Promise(() => {}); }
        };
        if (mode === 'GET failed') throw new Error('history GET failed');
      };
      h.postResult = () => ({
        ok: false, status: 429, headers: { 'retry-after': '2' },
        json() {
          t.mock.timers.setTime(Date.now() + 700);
          return { retry_after: 7.25, global: true };
        }
      });
      const work = reconcile(gateway);
      if (mode === 'deadline') {
        await entered.promise;
        t.mock.timers.tick(900);
      }
      await work;
      assert.deepEqual(trace.authorizations, []);
      assert.equal(consumedBody, false);
      assert.equal(h.reads.length, mode === 'lookup failed' ? 0 : 1);
      if (h.reads.length) assert.deepEqual(checkpoints, [initialRows]);
      if (busyStore) assert.equal(sqliteError, 5);
      assert.deepEqual(h.requests.slice(firstProbeRequest, trace.starts[0]?.firstRequest).map(request => request.method),
        mode === 'lookup failed' ? ['history lookup'] : ['history lookup', 'GET']);
      assert.equal(trace.starts.length, 1);
      const [{ at, firstRequest }] = trace.starts;
      assert.equal(at - DUE, mode === 'deadline' ? 1000 : 100);
      const expected = mainRetry[route];
      assert.deepEqual(h.requests.slice(firstRequest).map(r => [r.method, r.channelId, r.at - at]), expected.requests);
      assert.deepEqual(h.posts, [h.posts[0], h.posts[0]]);
      const posted = expected.requests.at(-1)[2];
      const duration = posted + 700;
      assert.deepEqual(waits(h).map(wait => wait - at), [posted + 7250, posted + 7250]);
      const [oldRow, attempt, outcome] = h.savedRows();
      assert.deepEqual(oldRow, initialRows[0]);
      assert.equal(h.savedRows().length, 3);
      assert.deepEqual([attempt.id, attempt.kind, Date.parse(attempt.created_at) - at, JSON.parse(attempt.detail)], [
        expected.attempt, oldRow.kind, 0, { ...JSON.parse(oldRow.detail), dueAt: at + 600_000 }
      ]);
      assert.deepEqual([outcome.id, outcome.kind, Date.parse(outcome.created_at) - at, JSON.parse(outcome.detail)], [
        expected.attempt + 1, oldRow.kind.replace('attempt', 'outcome'), duration,
        {
          ...(route === 'uncertain' ? { uncertain: true, holdId: 6 } : { failed: true }),
          try: 2, ...(route === 'parent' ? { parent: true } : {}), attemptId: expected.attempt,
          error: 'Discord direct post request rejected', outcome: 'rate_limited', dueAt: at + duration + 7250, unspent: true
        }
      ]);
    });
  }
}
