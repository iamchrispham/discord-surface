'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');

const THREAD = '2000';
const MINUTE = 60_000;
const IDS = ['101', '102'];

async function startWithRecoveryDeadline(f, advance) {
  const fetchHistory = f.gateway.fetchHistory;
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  f.gateway.fetchHistory = (channel, options) => {
    if (channel.id !== THREAD) return fetchHistory(channel, options);
    entered.resolve();
    return held.promise;
  };
  const startup = f.gateway.start(f.secret);
  try {
    await Promise.race([entered.promise, startup.then(() => assert.fail('Startup missed the thread read'))]);
    await advance(f.gateway.recoveryTimeoutMs);
    await startup;
  } finally {
    f.gateway.fetchHistory = fetchHistory;
    held.resolve([]);
  }
}

for (const route of ['delivery 503', 'startup deadline']) {
  for (const late of ['answer', 'submission', 'answer after the fallback', 'failed reply']) {
    test(`${route} sends the waiting message after ${late} ends the first delivery`, { timeout: 8000 }, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      const advance = async ms => {
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
      };
      let retries = [];
      const f = fixture(t, { onThreadDeadlineRetries: rows => { retries = rows; } });
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const provider = f.gateway.providers.codex;
      const firstState = late === 'failed reply' ? 'reply_failed' : 'replied';
      const channel = f.channels.get(THREAD);
      const send = channel.send;
      if (late === 'failed reply') {
        channel.send = options => {
          if (options.content === 'answer 101') throw Object.assign(new Error('reply rejected'), { status: 400 });
          return send(options);
        };
      }
      let firstStateWhenSecondDispatched;
      provider.dispatch = async message => {
        f.dispatched.push(message);
        if (message.id === IDS[1]) firstStateWhenSecondDispatched = f.state.getMessage(IDS[0]).state;
        if (message.id === IDS[0] && late === 'submission') {
          entered.resolve();
          await release.promise;
        }
        return { status: 'submitted' };
      };
      provider.observe = async (message, _outcome, { signal }) => {
        if (message.id === IDS[0] && late !== 'submission') {
          entered.resolve();
          await release.promise;
        }
        return signal.aborted ? { stopped: true } : { text: `answer ${message.id}` };
      };

      const messages = IDS.map(id => ({ ...f.message(id, THREAD), authorId: 'operator', isBot: false, attachments: [] }));
      if (route === 'delivery 503') {
        await f.gateway.start(f.secret);
        f.history.get(THREAD).push(...messages);
        const binding = f.state.getBinding('1000');
        for (const message of messages) {
          assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: binding }).accepted, true);
          await advance(1);
        }
        f.fail({ id: THREAD, kind: 'channel', status: 503 });
        await f.gateway.reconcilePending(undefined, { channelIds: [THREAD] });
        f.fail(null);
      } else {
        f.history.get(THREAD).push(...messages);
        await startWithRecoveryDeadline(f, advance);
      }
      assert.equal(f.boundary(THREAD).state, 'unavailable');
      assert.equal(retries.length, 1);

      let pendingAfterDeadline;
      let endingAt;
      try {
        await advance(Date.parse(retries[0].nextTryAt) - Date.now());
        await entered.promise;
        assert.deepEqual(f.dispatched.map(message => message.id), [IDS[0]]);
        await advance(f.gateway.recoveryTimeoutMs + 1);
        await Promise.all([...f.gateway.inFlight]);
        pendingAfterDeadline = retries.map(row => ({ threadId: row.threadId, scheduled: Date.parse(row.nextTryAt) > Date.now() }));
        if (late === 'answer after the fallback') {
          const fallback = Date.parse(retries[0].nextTryAt);
          const lookups = () => f.calls.filter(call => call.kind === 'channel' && call.id === THREAD).length;
          const before = lookups();
          await advance(fallback - Date.now() - 1);
          assert.equal(lookups(), before, 'no early pass while the first answer is held');
          await advance(1);
          assert.ok(lookups() > before, 'the fallback pass runs without a completion event');
          assert.deepEqual(f.dispatched.map(message => message.id), [IDS[0]]);
          await advance(f.gateway.recoveryTimeoutMs + 1);
          await Promise.all([...f.gateway.inFlight]);
          assert.ok(Date.parse(retries[0].nextTryAt) > Date.now() + 1000, 'fallback has another slot');
        }
        endingAt = Date.now();
      } finally {
        release.resolve();
      }

      await f.gateway.consumer.waitForNativeWork();
      const firstBeforeNextTry = f.state.getMessage(IDS[0]).state;
      await advance(999);
      await Promise.all([...f.gateway.inFlight]);
      assert.deepEqual(f.dispatched.map(message => message.id), IDS, 'waiting dispatch within one second of the first delivery ending');
      assert.ok(Date.now() - endingAt < 1000);
      assert.equal(firstStateWhenSecondDispatched, firstState);
      for (let minute = 0; minute < 5; minute += 1) await advance(MINUTE);
      await Promise.all([...f.gateway.inFlight]);
      await f.gateway.consumer.waitForNativeWork();
      assert.deepEqual({
        dispatched: f.dispatched.map(message => message.id),
        replies: f.replies.filter(reply => reply.channelId === THREAD).map(reply => reply.content),
        states: IDS.map(id => f.state.getMessage(id).state),
        firstBeforeNextTry,
        pendingAfterDeadline,
        remaining: retries
      }, {
        dispatched: IDS,
        replies: late === 'failed reply' ? ['answer 102'] : ['answer 101', 'answer 102'],
        states: [firstState, 'replied'],
        firstBeforeNextTry: firstState,
        pendingAfterDeadline: [{ threadId: THREAD, scheduled: true }],
        remaining: []
      });
    });
  }
}
