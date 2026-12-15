'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { noticeWait } = require('../src/state/notice-retries');
const { setup, reconcile, DAY, START } = require('./notice-history-fixture');

const ROUTES = ['dispatch', 'uncertain', 'decision', 'parent'];
const TRY_OFFSETS = [0, 60_000, 660_000, 4_260_000, 4_260_000 + DAY];
const WAIT_MS = 7_250;
const DEADLINE_MS = 1_000;
const acceptedId = () => ({ ok: true, json: async () => ({ id: 'accepted' }) });
const unavailable = { ok: false, status: 503 };
const rateLimit = global => ({ ok: false, status: 429, json: async () => ({ retry_after: WAIT_MS / 1_000, global }) });

function beforeDeadline(t, entered, work) {
  return Promise.race([entered.promise.then(() => true), work.then(() => false)]).then(started => {
    if (started) t.mock.timers.tick(DEADLINE_MS);
    return started;
  });
}

function failHistory(h, mode) {
  const entered = Promise.withResolvers();
  h.readStatus = ({ signal }) => {
    entered.resolve();
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'deadline') return new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(503), { once: true });
    });
    return mode;
  };
  return entered;
}

function postponeOutcomeWrites(t, h, finish) {
  const save = h.state.recordNotSubmittedNoticeOutcome.bind(h.state);
  t.mock.method(h.state, 'recordNotSubmittedNoticeOutcome', (id, outcome, detail) => {
    if (!finish() && outcome !== 'sent' && outcome !== 'rate_limited') throw new Error('simulated missing outcome');
    return save(id, outcome, detail);
  });
}

function outcomeTimeline(h) {
  return h.outcomes().map(row => [row.try, row.outcome, row.dueAt && row.dueAt - START, row.unspent === true]);
}

const postScenarios = {
  'accept 1': { responses: ['accepted'], tries: [0], final: [[1, 'sent', 60_000, false]] },
  'accept 2': { responses: [503, 'accepted'], tries: TRY_OFFSETS.slice(0, 2), final: [[2, 'sent', 660_000, false]] },
  'accept 3': { responses: [503, 503, 'accepted'], tries: TRY_OFFSETS.slice(0, 3), final: [[3, 'sent', 4_260_000, false]] },
  'accept 4': { responses: [503, 503, 503, 'accepted'], tries: TRY_OFFSETS.slice(0, 4), final: [[4, 'sent', TRY_OFFSETS[4], false]] },
  '503 until the last try': { responses: [503, 503, 503, 503, 'accepted'], tries: TRY_OFFSETS, final: [[5, 'sent', 0, false]] },
  'never accepted': { responses: [503, 503, 503, 503, 503], tries: TRY_OFFSETS, final: [[5, 'unknown', 0, false]] },
  'one rate-limited post': { responses: [503, 429, 'accepted'], tries: [0, 60_000, 60_000 + WAIT_MS],
    final: [[2, 'rate_limited', 60_000 + WAIT_MS, true], [2, 'sent', 660_000 + WAIT_MS, false]] },
  'one hung post': { responses: ['hang', 'accepted'], tries: TRY_OFFSETS.slice(0, 2), final: [[2, 'sent', 660_000, false]] }
};

for (const route of ROUTES) {
  for (const [scenario, expected] of Object.entries(postScenarios)) {
    for (const mode of ['miss', 401, 403, 503, 'hang', 'deadline']) {
      test(`${route} ${scenario} with history ${mode}`, { timeout: 5_000 }, async t => {
        const h = setup(t, route);
        const gateway = h.gateway();
        let index = 0;
        postponeOutcomeWrites(t, h, () => index === expected.tries.length - 1);
        const wireOffsets = [];
        let rateLimitLatency = 0;
        for (const offset of expected.tries) {
          const priorLatency = rateLimitLatency;
          t.mock.timers.setTime(START + offset + priorLatency);
          const read = failHistory(h, mode);
          if (mode === 'miss') h.readStatus = () => undefined;
          const startedPost = Promise.withResolvers();
          const response = expected.responses[index];
          h.postResult = () => {
            startedPost.resolve();
            if (response === 'hang') return new Promise(() => {});
            if (response === 'accepted') return acceptedId();
            if (response === 429) return rateLimit(false);
            return unavailable;
          };
          const work = reconcile(gateway);
          const delayed = (mode === 'hang' || mode === 'deadline') &&
            await beforeDeadline(t, read, Promise.race([work, startedPost.promise]));
          if (response === 'hang') await beforeDeadline(t, startedPost, work);
          await work;
          const post = h.postTimes[index];
          const latency = delayed ? DEADLINE_MS : 0;
          wireOffsets.push(post === undefined ? null : post - START - priorLatency - latency);
          if (response === 429) rateLimitLatency = latency;
          index++;
        }
        assert.deepEqual(wireOffsets, expected.tries, 'POSTs by scheduled try, excluding elapsed GET deadline');
        assert.deepEqual(h.attempts().map(row => row.dueAt ? row.dueAt - START : 0), expected.tries.map((offset, index) => {
          const tryIndex = expected.responses[index - 1] === 429 ? index - 1 : index;
          const next = TRY_OFFSETS[tryIndex + 1];
          const precedingWait = expected.responses[index - 1] === 429 ? rateLimitLatency : 0;
          return next === undefined ? 0 : next + offset - TRY_OFFSETS[tryIndex] + precedingWait;
        }));
        assert.deepEqual(outcomeTimeline(h), expected.final.map(([attempt, outcome, due, unspent]) =>
          [attempt, outcome, due ? due + rateLimitLatency : 0, unspent]));
        const finalWait = scenario === 'one rate-limited post' ? 60_000 + WAIT_MS : 0;
        assert.equal(noticeWait(h.state, h.destination), finalWait ? START + finalWait + rateLimitLatency : 0);
        assert.equal(noticeWait(h.state, 'other'), 0);
      });
    }
  }
}

for (const route of ROUTES) {
  const lookupKinds = route === 'decision' || route === 'parent' ? ['history', 'destination'] : ['history'];
  for (const kind of lookupKinds) {
    for (const global of [false, true]) {
      test(`${route} ${kind} 429 keeps main's ${global ? 'global' : 'destination'} wait and try`, { timeout: 5_000 }, async t => {
        const h = setup(t, route);
        h.accepts = false;
        await h.loseFirstOutcome();
        h.accepts = true;
        t.mock.timers.setTime(START + 60_000);
        const gateway = h.reopen();
        h.readStatus = () => rateLimit(global);
        if (kind === 'destination') {
          h.lookupError = Object.assign(new Error('rate limited'), { status: 429, retry_after: WAIT_MS / 1_000, global });
        }
        await reconcile(gateway);
        assert.deepEqual(h.postTimes, [START]);
        assert.deepEqual(outcomeTimeline(h), [[2, 'rate_limited', 60_000 + WAIT_MS, true]]);
        assert.equal(noticeWait(h.state, h.destination), START + 60_000 + WAIT_MS);
        assert.equal(noticeWait(h.state, 'other'), global ? START + 60_000 + WAIT_MS : 0);
        h.readStatus = undefined;
        h.lookupError = undefined;
        t.mock.timers.setTime(START + 60_000 + WAIT_MS - 1);
        await reconcile(gateway);
        assert.deepEqual(h.postTimes, [START]);
        t.mock.timers.setTime(START + 60_000 + WAIT_MS);
        await reconcile(gateway);
        assert.deepEqual(h.postTimes, [START, START + 60_000 + WAIT_MS]);
        assert.deepEqual(outcomeTimeline(h), [[2, 'rate_limited', 60_000 + WAIT_MS, true], [2, 'sent', 660_000 + WAIT_MS, false]]);
      });
    }
  }
}

test('a required destination deadline on the final try cannot give back a try', { timeout: 5_000 }, async t => {
  const h = setup(t, 'parent');
  h.accepts = false;
  await h.loseFirstOutcome();
  const gateway = h.reopen();
  h.readStatus = () => 503;
  const save = gateway.state.recordNotSubmittedNoticeOutcome.bind(gateway.state);
  t.mock.method(gateway.state, 'recordNotSubmittedNoticeOutcome', (id, outcome, detail) => {
    if (detail.try < 5) throw new Error('lost outcome');
    return save(id, outcome, detail);
  });
  for (const offset of TRY_OFFSETS.slice(1, 4)) {
    t.mock.timers.setTime(START + offset);
    await reconcile(gateway);
  }
  const last = START + TRY_OFFSETS[4];
  t.mock.timers.setTime(last);
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  h.lookup = () => { entered.resolve(); return late.promise; };
  const work = reconcile(gateway);
  assert.equal(await beforeDeadline(t, entered, work), true);
  await work;
  late.resolve();
  h.lookup = undefined;
  h.accepts = true;
  t.mock.timers.setTime(last + DAY);
  await reconcile(gateway);
  assert.deepEqual(outcomeTimeline(h), [[5, 'not_sent', 0, false]]);
  assert.equal(h.attempts().length, 5);
  assert.deepEqual(h.postTimes, TRY_OFFSETS.slice(0, 4).map(offset => START + offset));
});

test('a 429 header survives a history response whose body hangs', { timeout: 5_000 }, async t => {
  const h = setup(t, 'dispatch');
  h.accepts = false;
  await h.loseFirstOutcome();
  t.mock.timers.setTime(START + 60_000);
  const entered = Promise.withResolvers();
  h.readStatus = () => ({ ok: false, status: 429, headers: { 'retry-after': '2' }, json() {
    entered.resolve();
    return new Promise(() => {});
  } });
  const gateway = h.reopen();
  const work = reconcile(gateway);
  assert.equal(await beforeDeadline(t, entered, work), true);
  await work;
  assert.deepEqual(h.postTimes, [START]);
  assert.deepEqual(outcomeTimeline(h), [[2, 'rate_limited', 63_000, true]]);
  assert.equal(noticeWait(h.state, h.destination), START + 63_000);
});

const savedRowControls = [
  ["dispatch", "first", [
    [8, "200", "dispatch-failed-notice-attempt", "{\"failed\":true,\"nonce\":\"ds-gszSsry0K_OMRoEjAr7hr\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [9, "200", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":1,\"attemptId\":8,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
  ]],
  ["dispatch", "saved retry", [
    [8, "200", "dispatch-failed-notice-attempt", "{\"failed\":true,\"nonce\":\"ds-gszSsry0K_OMRoEjAr7hr\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [9, "200", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":1,\"attemptId\":8,\"error\":\"Discord direct post request rejected\",\"outcome\":\"unknown\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [10, "200", "dispatch-failed-notice-attempt", "{\"failed\":true,\"nonce\":\"ds-gszSsry0K_OMRoEjAr7hr\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
    [11, "200", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":2,\"attemptId\":10,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
  ]],
  ["uncertain", "first", [
    [8, "200", "uncertain-notice-attempt", "{\"uncertain\":true,\"holdId\":6,\"nonce\":\"ds-Sn6OrdK6zPeAmS6iWC5py\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [9, "200", "uncertain-notice-outcome", "{\"uncertain\":true,\"holdId\":6,\"try\":1,\"attemptId\":8,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
  ]],
  ["uncertain", "saved retry", [
    [8, "200", "uncertain-notice-attempt", "{\"uncertain\":true,\"holdId\":6,\"nonce\":\"ds-Sn6OrdK6zPeAmS6iWC5py\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [9, "200", "uncertain-notice-outcome", "{\"uncertain\":true,\"holdId\":6,\"try\":1,\"attemptId\":8,\"error\":\"Discord direct post request rejected\",\"outcome\":\"unknown\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [10, "200", "uncertain-notice-attempt", "{\"uncertain\":true,\"holdId\":6,\"nonce\":\"ds-Sn6OrdK6zPeAmS6iWC5py\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
    [11, "200", "uncertain-notice-outcome", "{\"uncertain\":true,\"holdId\":6,\"try\":2,\"attemptId\":10,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
  ]],
  ["decision", "first", [
    [16, "interaction-1", "dispatch-failed-notice-attempt", "{\"failed\":true,\"nonce\":\"ds-UZu6_gPORCDLY8pIzwy84\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [18, "interaction-1", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":1,\"attemptId\":16,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
  ]],
  ["decision", "saved retry", [
    [16, "interaction-1", "dispatch-failed-notice-attempt", "{\"failed\":true,\"nonce\":\"ds-UZu6_gPORCDLY8pIzwy84\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [18, "interaction-1", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":1,\"attemptId\":16,\"error\":\"Discord direct post request rejected\",\"outcome\":\"unknown\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [19, "interaction-1", "dispatch-failed-notice-attempt", "{\"failed\":true,\"nonce\":\"ds-UZu6_gPORCDLY8pIzwy84\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
    [20, "interaction-1", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":2,\"attemptId\":19,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
  ]],
  ["parent", "first", [
    [19, "interaction-1", "dispatch-failed-notice-attempt", "{\"failed\":true,\"parent\":true,\"nonce\":\"ds-UzZrEBGBZI81K51y-3bs6\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [20, "interaction-1", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":1,\"parent\":true,\"attemptId\":19,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
  ]],
  ["parent", "saved retry", [
    [19, "interaction-1", "dispatch-failed-notice-attempt", "{\"failed\":true,\"parent\":true,\"nonce\":\"ds-UzZrEBGBZI81K51y-3bs6\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [20, "interaction-1", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":1,\"parent\":true,\"attemptId\":19,\"error\":\"Discord direct post request rejected\",\"outcome\":\"unknown\",\"dueAt\":1765000060000}", "2025-12-06T05:46:40.000Z"],
    [21, "interaction-1", "dispatch-failed-notice-attempt", "{\"failed\":true,\"parent\":true,\"nonce\":\"ds-UzZrEBGBZI81K51y-3bs6\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
    [22, "interaction-1", "dispatch-failed-notice-outcome", "{\"failed\":true,\"try\":2,\"parent\":true,\"attemptId\":21,\"noticeMessageId\":\"accepted\",\"outcome\":\"sent\",\"dueAt\":1765000660000}", "2025-12-06T05:47:40.000Z"],
  ]],
];

for (const [route, control, rows] of savedRowControls) {
  test(`${route} ${control} stores main's exact rows without reading history`, { timeout: 5_000 }, async t => {
    const h = setup(t, route);
    const gateway = h.gateway();
    if (control === 'saved retry') {
      h.postResult = () => unavailable;
      await reconcile(gateway);
      t.mock.timers.setTime(START + 60_000);
    }
    h.postResult = acceptedId;
    await reconcile(gateway);
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.savedRows().map(row => [row.id, row.discord_id, row.kind, row.detail, row.created_at]), rows);
  });
}
