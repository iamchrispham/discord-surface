'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { stateTableFixture, PARENT, THREAD, OTHER, IDS, MINUTE, IMMEDIATE, ROUTES } =
  require('./helpers/thread-retry-state-fixture');
const { exerciseReplyTurn, replyOrigins, replyLengths, replyTimings } =
  require('./helpers/thread-retry-reply-turn');
const { STATES: RATE_LIMIT_STATES, EVENTS: RATE_LIMIT_EVENTS, exerciseRateLimitCell } =
  require('./helpers/thread-retry-rate-limit-cells');

const accepted = ['accepted', 'accepted', 'accepted'];
const pending = ['submitted', 'accepted', 'accepted'];
const replied = ['replied', 'replied', 'replied'];
const noRecords = [0, 0, 0];
const unreadHistory = [undefined, undefined, undefined];
const texts = IDS.map(id => `answer ${id}`);
const command = `discord-surface recover --intake-channel-id ${THREAD}`;
const cadence = [1, 2, 4, 8, 16, 32, 60, 60, 60, 60];

function cells(t, checks, rows = ['owner', 'count', 'wake', 'observer', 'timeout record', 'queued messages']) {
  assert.deepEqual(Object.keys(checks), rows);
  const errors = [];
  for (const [name, [actual, expected]] of Object.entries(checks)) {
    try {
      assert.deepEqual(actual, expected, name);
      t.diagnostic(`PASS ${name}`);
    } catch (error) {
      t.diagnostic(`FAIL ${name}: ${error.message}`);
      errors.push(error.message);
    }
  }
  assert.deepEqual(errors, []);
}

const soleOwner = h => [[THREAD, PARENT, h.binding.generation]];
const posted = h => [h.ids(), h.replies(), h.states()];
const observed = h => h.observations.map(({ id, startedAborted, ended }) => [id, startedAborted, ended]);
const allObserved = IDS.map(id => [id, false, true]);
const noHandoff = h => !h.f.gateway.recoveryHandoff.isRetrying(`thread recovery follow-up ${THREAD}`) &&
  !h.f.gateway.recoveryHandoff.isPending('reconnect follow-up full');

async function settle(h) {
  await h.drain();
  await h.f.gateway.consumer.waitForNativeWork();
  await h.advance(0);
}

async function probeInterruptedLookup(h, lookup) {
  h.f.gateway.pauseConnection('fixture disconnect during destination lookup');
  lookup.restore();
  await h.f.gateway.beginReconnectRecovery('fixture reconnect during destination lookup');
  assert.equal(h.f.gateway.transportReady, true);
}

async function terminal(t, h, status, code) {
  h.f.fail({ id: THREAD, kind: 'channel', error: Object.assign(new Error('fixture terminal thread'), { status, code }) });
  await h.runDue();
  await settle(h);
  await h.advance(2 * MINUTE);
  const recovery = h.logs.some(line => line.includes(THREAD) && /\b(?:recovered|recovery complete)\b/i.test(line));
  const custody = status === 404 ? ['reply_failed', 'reply_failed', 'reply_failed'] : accepted;
  cells(t, {
    owner: [[h.owner(), noHandoff(h), recovery], [[], true, false]],
    count: [h.count(), []],
    wake: [h.dueIn(), null],
    observer: [observed(h), []],
    'timeout record': [h.records(), noRecords],
    'queued messages': [posted(h), [[], [], h.startup ? unreadHistory : custody]]
  });
}

const events = {
  async success(t, h) {
    const last = h.holdAnswer(IDS.at(-1));
    let duringAnswer;
    try {
      await h.advance(MINUTE - 1);
      assert.deepEqual(h.ids(), []);
      await h.advance(1);
      const signal = await last.started;
      await h.drain();
      duringAnswer = [h.owner(), signal.aborted, h.states().at(-1)];
    } finally { last.release(); }
    await settle(h);
    await h.advance(2 * MINUTE);
    cells(t, {
      owner: [[h.owner(), noHandoff(h)], [[], true]],
      count: [h.count(), []],
      wake: [h.dueIn(), null],
      observer: [[duringAnswer, observed(h)], [[[], false, 'submitted'], allObserved]],
      'timeout record': [h.records(), noRecords],
      'queued messages': [posted(h), [IDS, texts, replied]]
    });
  },

  async failure(t, h) {
    const schedule = [];
    for (const delay of cadence) {
      const lookup = h.startup ? h.holdLookup(THREAD, true) : null;
      if (!lookup) h.f.fail({ id: THREAD, kind: 'channel', status: 503 });
      try {
        schedule.push(h.dueIn());
        await h.advance(delay * MINUTE);
        if (lookup) {
          assert.equal(lookup.calls(), 1);
          await h.advance(h.f.gateway.recoveryTimeoutMs);
        }
        await h.drain();
      } finally {
        lookup?.restore();
        lookup?.release();
        h.f.fail(null);
        await h.advance(0);
      }
    }
    await h.advance(61 * MINUTE);
    cells(t, {
      owner: [[h.owner(), noHandoff(h)], [soleOwner(h), true]],
      count: [[h.count(), schedule, h.logs.some(line => line.includes(`Automatic retries ended. Run ${command}`))],
        [[10], cadence.map((delay, index) => delay * MINUTE - (h.startup && index ? h.f.gateway.recoveryTimeoutMs : 0)), true]],
      wake: [h.dueIn(), null],
      observer: [observed(h), []],
      'timeout record': [h.records(), noRecords],
      'queued messages': [posted(h), [[], [], h.startup ? unreadHistory : accepted]]
    });
  },

  async timeout(t, h) {
    const lookup = h.holdLookup(THREAD, h.startup);
    try {
      await h.runDue();
      assert.equal(lookup.calls(), 1);
      await h.advance(h.f.gateway.recoveryTimeoutMs);
      await h.drain();
      assert.deepEqual(h.owner(), soleOwner(h));
      assert.deepEqual(h.count(), [1]);
      assert.deepEqual(h.claimed(), []);
      assert.deepEqual(h.records(), noRecords);
    } finally {
      lookup.restore();
      lookup.release();
      await h.advance(0);
    }
    if (!h.startup) {
      const due = h.due();
      const reads = h.f.calls.filter(call => call.id === THREAD).length;
      await h.reconnect();
      assert.deepEqual([h.owner(), h.count(), h.due()], [soleOwner(h), [1], due]);
      assert.equal(h.f.calls.filter(call => call.id === THREAD).length, reads);
    }
    const answer = h.holdAnswer(IDS[0]);
    try {
      await h.runDue();
      const signal = await answer.started;
      await h.expireDelivery();
      cells(t, {
        owner: [h.owner(), soleOwner(h)],
        count: [h.count(), [1]],
        wake: [h.dueIn() > IMMEDIATE, true],
        observer: [[observed(h), signal.aborted], [[[IDS[0], false, false]], false]],
        'timeout record': [[h.claimed(), h.records()], [[IDS[0]], noRecords]],
        'queued messages': [posted(h), [[IDS[0]], [], pending]]
      });
    } finally { answer.release(); }
  },

  async reconnect(t, h) {
    const answer = h.holdAnswer(IDS[0]);
    const reconnects = [];
    let lookup;
    try {
      await h.runDue();
      await answer.started;
      await h.expireDelivery();
      lookup = h.holdLookup();
      answer.release();
      await h.advance(0);
      await h.advance(1);
      assert.equal(lookup.calls(), 1, 'completion started the next destination lookup');
      await probeInterruptedLookup(h, lookup);
      reconnects.push([h.owner(), h.count(), noHandoff(h)]);
      lookup.release();
      await h.advance(0);
      await h.advance(IMMEDIATE);
      const immediate = posted(h);
      const wakeDue = h.dueIn();
      if (h.due()) await h.runDue();
      await settle(h);
      cells(t, {
        owner: [[reconnects.map(row => [row[0], row[2]]), h.owner()], [[[soleOwner(h), true]], []]],
        count: [[reconnects[0][1], h.count()], [[0], []]],
        wake: [[immediate[0], wakeDue], [IDS, null]],
        observer: [observed(h), allObserved],
        'timeout record': [h.records(), noRecords],
        'queued messages': [[immediate, posted(h)], [[IDS, texts, replied], [IDS, texts, replied]]]
      });
    } finally {
      answer.release();
      lookup?.restore();
      lookup?.release();
    }
  },

  async abort(t, h) {
    if (!h.startup) {
      h.f.fail({ id: THREAD, kind: 'channel', status: 503 });
      await h.runDue();
      await h.drain();
      h.f.fail(null);
    }
    const answer = h.holdAnswer(IDS[0]);
    try {
      if (h.startup) {
        await h.runDue();
        await answer.started;
        await h.expireDelivery();
      }
      const checks = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const lookup = h.holdLookup();
        try {
          await h.runDue();
          assert.equal(lookup.calls(), 1);
          await probeInterruptedLookup(h, lookup);
          lookup.release();
          await h.advance(0);
          checks.push({ owner: h.owner(), count: h.count(), noHandoff: noHandoff(h), lookup: lookup.calls() });
        } finally {
          lookup.restore();
          lookup.release();
        }
      }
      const dispatched = h.startup ? [IDS[0]] : [];
      const count = h.startup ? [0] : [1];
      cells(t, {
        owner: [checks.map(row => [row.owner, row.noHandoff]), [[soleOwner(h), true], [soleOwner(h), true]]],
        count: [checks.map(row => row.count), [count, count]],
        wake: [[h.dueIn() > IMMEDIATE, checks.map(row => row.lookup)], [true, [1, 1]]],
        observer: [observed(h), h.startup ? [[IDS[0], false, false]] : []],
        'timeout record': [h.records(), noRecords],
        'queued messages': [posted(h), [dispatched, [], h.startup ? pending : accepted]]
      });
    } finally { answer.release(); }
  },

  async 'Gateway stop'(t, h) {
    const answer = h.holdAnswer(IDS[0]);
    try {
      await h.runDue();
      const signal = await answer.started;
      await h.expireDelivery();
      const stop = h.f.gateway.stop();
      answer.release();
      await stop;
      await h.advance(2 * MINUTE);
      cells(t, {
        owner: [h.owner(), []],
        count: [h.count(), []],
        wake: [h.dueIn(), null],
        observer: [signal.aborted, true],
        'timeout record': [h.records(), noRecords],
        'queued messages': [posted(h), [[IDS[0]], [], pending]]
      });
    } finally { answer.release(); }
  },

  async unbind(t, h) {
    const answer = h.holdAnswer(IDS[0]);
    try {
      await h.runDue();
      await answer.started;
      await h.expireDelivery();
      assert.throws(() => h.f.state.unbind(PARENT), /work is unresolved/);
      h.retire(IDS.slice(1));
      answer.release();
      await h.f.gateway.consumer.waitForNativeWork();
      assert.equal(h.f.state.unbind(PARENT), true);
      h.f.state.rebind({ ...h.binding, nativeId: '44444444-4444-4444-8444-444444444444' }, { intakeCutoff: IDS.at(-1) });
      const replacement = h.f.state.getBinding(PARENT);
      await h.advance(2 * MINUTE);
      cells(t, {
        owner: [[h.owner(), replacement.generation !== h.binding.generation], [[], true]],
        count: [h.count(), []],
        wake: [h.dueIn(), null],
        observer: [observed(h), [[IDS[0], false, true]]],
        'timeout record': [h.records(), noRecords],
        'queued messages': [posted(h), [[IDS[0]], [texts[0]], ['replied', 'rejected', 'rejected']]]
      });
    } finally { answer.release(); }
  },

  deletion: (t, h) => terminal(t, h, 404, 10003),
  refusal: (t, h) => terminal(t, h, 403, 50013),

  'late submission after reconnect': (t, h) => lateSubmission(t, h, h.reconnect),
  'late submission after deadline': (t, h) => lateSubmission(t, h, h.expireDelivery),

  async 'late answer'(t, h) {
    const first = h.holdAnswer(IDS[0]);
    const second = h.holdAnswer(IDS[1]);
    let otherPass;
    let otherLookup;
    try {
      await h.runDue();
      await first.started;
      await h.expireDelivery();
      const fallback = h.dueIn();
      first.release();
      await h.advance(0);
      await h.advance(1);
      const signal = await second.started;
      await h.reconnect();
      const kept = [h.owner(), h.count()];
      h.addOtherChannel();
      await h.accept('104', OTHER);
      otherLookup = h.holdLookup(OTHER);
      otherPass = h.reconcile(OTHER);
      await Promise.race([otherLookup.started, otherPass.then(() => assert.fail('Other lookup did not start'))]);
      second.release();
      await h.advance(0);
      await h.advance(IMMEDIATE);
      assert.ok(h.f.gateway.recoveryPromise, 'unrelated pass is still waiting');
      cells(t, {
        owner: [[kept[0], h.owner()], [soleOwner(h), []]],
        count: [[kept[1], h.count()], [[0], []]],
        wake: [[fallback > IMMEDIATE, h.dueIn()], [true, null]],
        observer: [[signal.aborted, observed(h)], [false, allObserved]],
        'timeout record': [h.records(), noRecords],
        'queued messages': [posted(h), [IDS, texts, replied]]
      });
    } finally {
      first.release();
      second.release();
      otherLookup?.restore();
      otherLookup?.release();
      await otherPass;
    }
  },

  async 'deletion during observation'(t, h) {
    const answer = h.holdAnswer(IDS[0]);
    try {
      await h.runDue();
      await answer.started;
      await h.expireDelivery();
      assert.equal(h.f.gateway.retireDeletedThread(THREAD).active, false);
      answer.release();
      await settle(h);
      await h.advance(2 * MINUTE);
      cells(t, {
        owner: [h.owner(), []],
        count: [h.count(), []],
        wake: [h.dueIn(), null],
        observer: [observed(h), [[IDS[0], false, true]]],
        'timeout record': [h.records(), noRecords],
        'queued messages': [posted(h), [[IDS[0]], [], ['reply_failed', 'reply_failed', 'reply_failed']]]
      });
    } finally { answer.release(); }
  },

  async 'reply failure after fallback'(t, h) {
    const answer = h.holdAnswer(IDS[0]);
    const channel = h.f.channels.get(THREAD);
    const send = channel.send;
    channel.send = options => {
      if (options.content === texts[0]) throw Object.assign(new Error('fixture reply rejected'), { status: 400 });
      return send(options);
    };
    try {
      await h.runDue();
      await answer.started;
      await h.expireDelivery();
      await h.runDue();
      await h.expireDelivery();
      assert.deepEqual(h.ids(), [IDS[0]]);
      assert.deepEqual(h.count(), [0]);
      answer.release();
      await h.advance(0);
      await h.advance(IMMEDIATE);
      cells(t, {
        owner: [h.owner(), []],
        count: [h.count(), []],
        wake: [h.dueIn(), null],
        observer: [observed(h), allObserved],
        'timeout record': [h.records(), noRecords],
        'queued messages': [posted(h), [IDS, texts.slice(1), ['reply_failed', 'replied', 'replied']]]
      });
    } finally {
      answer.release();
      channel.send = send;
    }
  }
};

async function lateSubmission(t, h, endPass) {
  const submission = h.holdSubmission();
  try {
    await h.runDue();
    const stopSignal = await submission.started;
    assert.equal(h.f.state.getMessage(IDS[0]).state, 'dispatching');
    await endPass();
    const [owner, count, independent] = [h.owner(), h.count(), noHandoff(h)];
    assert.equal(stopSignal.aborted, false);
    assert.deepEqual(h.claimed(), [IDS[0]]);
    assert.deepEqual(h.records(), [0]);
    await h.advance(100);
    submission.release();
    await h.f.gateway.consumer.waitForNativeWork();
    await h.advance(0);
    await h.advance(IMMEDIATE);
    const firstReply = h.replies()[0];
    await settle(h);
    await h.advance(2 * MINUTE);
    cells(t, {
      owner: [[owner, independent, h.owner()], [[], true, []]],
      count: [[count, h.count()], [[], []]],
      wake: [firstReply, texts[0]],
      observer: [observed(h), [[IDS[0], false, true]]],
      'timeout record': [h.records(), [0]],
      'queued messages': [posted(h), [[IDS[0]], [texts[0]], ['replied']]]
    });
  } finally { submission.release(); }
}

test('thread retry state table', async t => {
  for (const route of ROUTES) {
    await t.test(route, async routeTest => {
      for (const [event, exercise] of Object.entries(events)) {
        await routeTest.test(event, { timeout: 8000 }, async cellTest => {
          const messageIds = event.startsWith('late submission') ? IDS.slice(0, 1) : IDS;
          await exercise(cellTest, await stateTableFixture(cellTest, route, messageIds));
        });
      }
      for (const origin of replyOrigins) {
        for (const length of replyLengths) {
          for (const timing of replyTimings) {
            await routeTest.test(`reply turn: ${origin}, ${length}, ${timing}`, { timeout: 8000 },
              cellTest => exerciseReplyTurn(cellTest, route, origin, length, timing, cells));
          }
        }
      }
      await routeTest.test('reply turn: several parts, first send began before retry', { timeout: 8000 },
        cellTest => exerciseReplyTurn(cellTest, route, 'already submitted', 'several parts', 'send began before retry', cells));
    });
  }
});

test('thread retry rate limit table', async t => {
  for (const route of ROUTES) {
    await t.test(route, async routeTest => {
      for (const state of Object.keys(RATE_LIMIT_STATES)) {
        for (const event of Object.keys(RATE_LIMIT_EVENTS)) {
          await routeTest.test(`${state}: ${event}`, { timeout: 8000 },
            cellTest => exerciseRateLimitCell(cellTest, route, state, event, cells));
        }
      }
    });
  }
});
