'use strict';

const assert = require('node:assert/strict');
const { fixture } = require('./intake-recovery-fixture');

const PARENT = '1000';
const THREAD = '2000';
const OTHER = '3000';
const IDS = ['101', '102', '103'];
const MINUTE = 60_000;
const IMMEDIATE = 999;
const ROUTES = ['delivery 503', 'delivery lookup deadline', '#764 history deadline'];

function gate() {
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  return { started: started.promise, enter: started.resolve, wait: held.promise, release: held.resolve };
}

async function stateTableFixture(t, route, messageIds = IDS, { predecessor, firstText } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let retries = [];
  const f = fixture(t, { onThreadDeadlineRetries: rows => { retries = rows; } });
  const logs = [];
  const observations = [];
  const binding = f.state.getBinding(PARENT);
  const startup = route === ROUTES[2];
  const provider = f.gateway.providers.codex;
  const gates = [];
  const hold = () => {
    const blocker = gate();
    gates.push(blocker);
    return blocker;
  };
  t.after(() => gates.forEach(blocker => blocker.release()));
  f.gateway.logger = line => logs.push(line);
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const reconcile = channelId => f.gateway.reconcilePending(undefined, { channelIds: [channelId] });
  const message = (id, channelId) => ({ ...f.message(id, channelId), authorId: 'operator', isBot: false });
  async function accept(id, channelId) {
    const input = message(id, channelId);
    const expectedBinding = f.state.getBinding(channelId === THREAD ? PARENT : channelId);
    assert.equal(f.state.acceptDiscordMessage(input, { expectedBinding }).accepted, true);
    await advance(1);
  }

  function holdLookup(channelId = THREAD, history = false) {
    const target = history ? f.gateway : f.gateway.client.channels;
    const method = history ? 'fetchHistory' : 'fetch';
    const fetch = target[method];
    const blocker = hold();
    let calls = 0;
    target[method] = (...args) => {
      if ((history ? args[0].id : args[0]) !== channelId) return fetch(...args);
      calls++;
      blocker.enter();
      return blocker.wait;
    };
    return {
      started: blocker.started,
      calls: () => calls,
      restore: () => { target[method] = fetch; },
      release: () => blocker.release(history ? [] : f.channels.get(channelId))
    };
  }

  let submission;
  const answers = new Map();
  provider.dispatch = async (input, { stopSignal }) => {
    f.dispatched.push(input);
    if (input.id === messageIds[0] && submission) {
      submission.enter(stopSignal);
      await submission.wait;
    }
    return { status: 'submitted' };
  };
  provider.observe = async (input, _outcome, { signal }) => {
    observations.push({ id: input.id, signal, startedAborted: signal.aborted, ended: false });
    const observation = observations.at(-1);
    const answer = answers.get(input.id);
    if (answer) {
      answer.enter(signal);
      await answer.wait;
    }
    observation.ended = true;
    const text = input.id === messageIds[0] && firstText ? firstText : `answer ${input.id}`;
    return signal.aborted ? { stopped: true } : { text };
  };

  const owner = () => retries.map(row => [row.threadId, row.parentChannelId, row.generation]);
  const count = () => retries.map(row => row.attempts);
  const due = () => retries[0]?.nextTryAt;
  const dueIn = () => due() ? Date.parse(due()) - Date.now() : null;
  const runDue = async () => {
    assert.ok(due(), 'retry has a due slot');
    await advance(Math.max(1, dueIn()));
  };
  const drain = async () => { await Promise.all([...f.gateway.inFlight]); };
  const ids = () => f.dispatched.filter(row => messageIds.includes(row.id)).map(row => row.id);
  const replies = () => f.replies.filter(row => row.channelId === THREAD).map(row => row.content);
  const claimed = () => messageIds.filter(id => f.state.hasMessageDispatchClaim(id));
  const states = () => messageIds.map(id => f.state.getMessage(id)?.state);
  const records = () => messageIds.map(id => f.state.db.prepare(
    "SELECT count(*) AS total FROM receipts WHERE discord_id = ? AND kind = 'recovery-unavailable'"
  ).get(id).total);
  const reconnect = async () => {
    f.gateway.pauseConnection('fixture disconnect');
    await f.gateway.beginReconnectRecovery('fixture reconnect');
    assert.equal(f.gateway.transportReady, true);
  };

  async function enterBoundary() {
    if (!startup) await f.gateway.start(f.secret);
    if (!startup || predecessor) for (const id of messageIds) await accept(id, THREAD);
    if (predecessor) await predecessor({ f, first: messageIds[0], holdAnswer });
    f.history.get(THREAD).push(...messageIds.map(id => message(id, THREAD)));
    if (route === ROUTES[0]) {
      f.fail({ id: THREAD, kind: 'channel', status: 503 });
      try { await reconcile(THREAD); }
      finally { f.fail(null); }
    } else {
      const lookup = holdLookup(THREAD, startup);
      const pass = startup ? f.gateway.start(f.secret) : reconcile(THREAD);
      try {
        await Promise.race([lookup.started, pass.then(() => assert.fail('Initial lookup did not start'))]);
        await advance(f.gateway.recoveryTimeoutMs);
        await pass;
      } finally {
        lookup.restore();
        lookup.release();
        await advance(0);
      }
    }
    assert.equal(f.boundary(THREAD).state, 'unavailable');
    assert.deepEqual(owner(), [[THREAD, PARENT, binding.generation]]);
    assert.deepEqual(count(), [0]);
    assert.equal(dueIn(), MINUTE);
  }

  async function expireDelivery() {
    await advance(f.gateway.recoveryTimeoutMs + 1);
    await drain();
  }

  function addOtherChannel() {
    f.state.bind({ ...binding, channelId: OTHER, nativeId: '33333333-3333-4333-8333-333333333333' },
      { intakeCutoff: '100' });
    f.state.setIntakeBaseline(OTHER, '100', 'fixture');
    f.state.markIntakeBoundary(OTHER, 'ready');
    f.channels.set(OTHER, { ...f.channels.get(PARENT), id: OTHER });
  }

  const holdAnswer = id => {
    const answer = hold();
    answers.set(id, answer);
    return answer;
  };
  function retire(idsToRetire) {
    for (const id of idsToRetire) {
      const current = f.state.getMessage(id);
      const disposition = f.state.reconcileAcceptedNotExecuted({
        messageId: id, nativeId: current.nativeId, generation: current.generation,
        evidenceScope: 'Simulated provider received no dispatch for this message'
      });
      assert.equal(disposition.message.state, 'rejected');
    }
  }

  await enterBoundary();
  return { f, logs, observations, binding, startup, advance, holdLookup, addOtherChannel, accept, reconcile,
    owner, count, due, dueIn, runDue, drain, ids, replies, claimed, states, records, reconnect, expireDelivery,
    holdAnswer, holdSubmission: () => { submission = hold(); return submission; }, retire };
}

module.exports = { stateTableFixture, PARENT, THREAD, OTHER, IDS, MINUTE, IMMEDIATE, ROUTES };
