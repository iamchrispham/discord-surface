'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { stateTableFixture, PARENT, THREAD, OTHER, MINUTE } = require('./thread-retry-state-fixture');
const { createRuntimeLifecycle } = require('../../src/cli/runtime-lifecycle');
const { createRecoveryCommands } = require('../../src/cli/recovery-commands');
const { GATEWAY_CAPABILITIES } = require('../../src/ordinary-bind/constants');
const { SurfaceState } = require('../../src/state');
const { expectedCell } = require('./thread-retry-rate-limit-expected');

// The wait a rate-limited lookup names, in seconds, longer than the one or two minute schedule it competes with.
const NAMED_WAIT_SECONDS = 300;
const SETTLE_WINDOW = 6 * 60 * MINUTE;

const flush = () => new Promise(resolve => setImmediate(resolve));
const limitError = retryAfter => Object.assign(new Error('fetch failed'), {
  status: 429,
  ...(retryAfter ? { rawError: { message: 'You are being rate limited.', retry_after: retryAfter } } : {})
});
const fail = (h, fault) => h.f.fail(fault ? { id: THREAD, kind: 'channel', ...fault } : null);
const historyReads = h => h.f.calls.filter(call => call.id === THREAD && call.kind === 'history').length;
const queued = h => h.f.gateway.recoveryHandoff.keys().filter(key => h.f.gateway.recoveryHandoff.isRetrying(key));
const delivered = h => h.f.dispatched.map(row => row.id);
const seconds = ms => ms === null ? null : Math.round(ms / 1000);

// Moves the clock without waiting on in-flight passes, so a pass held on a timer never blocks the walk.
async function pump(h, ms, step) {
  for (let spent = 0; spent < ms; spent += step) {
    await h.advance(step);
    for (let index = 0; index < 5; index += 1) await flush();
  }
}

async function nextTry(h, fault) {
  fail(h, fault);
  try {
    await h.runDue();
    await pump(h, 1000, 100);
  } finally { fail(h, null); }
}

async function timedOutTry(h, history = false) {
  const lookup = h.holdLookup(THREAD, history);
  try {
    await h.runDue();
    assert.equal(lookup.calls(), 1);
    await pump(h, h.f.gateway.recoveryTimeoutMs, 1000);
  } finally {
    lookup.restore();
    lookup.release();
    await pump(h, 1000, 100);
  }
}

// The route's own failure, spent on the timed schedule as #764 and #800 spend it.
const routeFailure = h => h.startup ? timedOutTry(h, true) : nextTry(h, { status: 503 });
const rateLimited = (h, retryAfter) => nextTry(h, { error: limitError(retryAfter) });

async function failures(h, count) {
  for (let index = 0; index < count; index += 1) await routeFailure(h);
}

const STATES = {
  'first 429': async (h, tenth) => {
    if (tenth) await failures(h, 9);
    await rateLimited(h, NAMED_WAIT_SECONDS);
  },
  'repeated 429': async (h, tenth) => {
    if (tenth) await failures(h, 8);
    await rateLimited(h, NAMED_WAIT_SECONDS);
    await rateLimited(h, NAMED_WAIT_SECONDS);
  },
  'ended on a 429': async h => {
    for (let index = 0; index < 11; index += 1) await rateLimited(h);
  },
  'ended on ten failures': h => failures(h, 10)
};
const ENDED = new Set(['ended on a 429', 'ended on ten failures']);

function wakeController(h) {
  return createRuntimeLifecycle({}).createBindingWakeController({
    getGateway: () => h.f.gateway, isReady: () => h.f.gateway.ready,
    isTransportReady: () => h.f.gateway.transportReady, logger: () => {}
  });
}

async function wake(h, request = controller => controller.request()) {
  const controller = wakeController(h);
  request(controller);
  const woken = controller.wait();
  await pump(h, 2 * h.f.gateway.recoveryTimeoutMs, 1000);
  await woken;
  await controller.stop();
}

// The command the retry prints when it ends, run through its own handler and the Gateway wake it requests.
function recover(h) {
  const stateDir = path.dirname(h.f.secret);
  const db = h.f.state.dbPath;
  return wake(h, controller => {
    const commands = createRecoveryCommands({
      required: (args, flag) => args[flag],
      openState: () => ({ paths: { stateDir, db }, state: new SurfaceState(db) }),
      GATEWAY_CAPABILITIES, print: () => {},
      requestGatewayRecovery: () => { controller.request(); return { requested: true }; }
    });
    commands.recover({ 'intake-channel-id': THREAD, 'state-dir': stateDir, db });
  });
}

function bindOther(h) {
  h.addOtherChannel();
  h.f.history.set(OTHER, []);
}

// What each event does: at the state's next try, or, once the retry has ended, through the printed command.
const EVENTS = {
  '429': (h, ended) => ended ? (fail(h, { error: limitError() }), recover(h)) : rateLimited(h),
  '503': (h, ended) => ended ? (fail(h, { status: 503 }), recover(h)) : nextTry(h, { status: 503 }),
  async timeout(h, ended) {
    if (!ended) return timedOutTry(h);
    const lookup = h.holdLookup(THREAD);
    try { await recover(h); } finally {
      lookup.restore();
      lookup.release();
    }
  },
  success: (h, ended) => ended ? recover(h) : nextTry(h, null),
  'tenth try': (h, ended) => ended ? pump(h, 2 * 60 * MINUTE, MINUTE) : rateLimited(h),
  // The limit still holds while another channel is bound, recovered and unbound.
  async 'bind or unbind elsewhere'(h) {
    fail(h, { error: limitError(NAMED_WAIT_SECONDS) });
    bindOther(h);
    await wake(h);
    assert.equal(h.f.state.unbind(OTHER), true);
    await wake(h);
  },
  async unbind(h, ended) {
    const attempt = () => {
      try { return h.f.state.unbind(PARENT); } catch (error) { return error.message; }
    };
    const first = attempt();
    if (!ended || first === true) return [first];
    await recover(h);
    return [first, attempt()];
  },
  async restart(h) {
    await h.f.reopen();
    await h.f.gateway.start(h.f.secret);
    await h.f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
    await pump(h, 1000, 100);
  },
  async 'newer message'(h, ended) {
    const message = { ...h.f.message('104', THREAD), authorId: 'operator', isBot: false };
    h.f.history.get(THREAD).push(message);
    h.f.gateway.boundMessage(message);
    await pump(h, 1000, 100);
    if (ended) await recover(h);
  },
  // The older message was missed live and waits in history until the next read.
  'older message': (h, ended) => ended ? recover(h) : pump(h, 1000, 100)
};

function ownerOf(h) {
  if (!h.owner().length) return 'none';
  return h.dueIn() === null && h.count()[0] === 10 ? 'ended retry' : 'timed retry';
}

// A reply looks the thread up again once its message is dispatched, so reads stop counting at the first dispatch.
function observe(h, start) {
  const end = start.firstDispatch ?? h.f.calls.length;
  return {
    owner: ownerOf(h), count: h.count(), dueIn: seconds(h.dueIn()), queued: queued(h),
    reads: h.f.calls.slice(start.calls, Math.max(start.calls, end))
      .filter(call => call.id === THREAD && call.kind === 'channel').length,
    history: historyReads(h) - start.history,
    boundary: h.f.boundary(THREAD)?.state, delivered: delivered(h)
  };
}

async function runRateLimitCell(t, route, stateName, eventName) {
  const ended = ENDED.has(stateName);
  const older = eventName === 'older message';
  const h = await stateTableFixture(t, route, older ? ['102', '103'] : undefined);
  if (older) {
    const thread = h.f.history.get(THREAD);
    thread.unshift({ ...h.f.message('101', THREAD), authorId: 'operator', isBot: false });
  }
  await STATES[stateName](h, eventName === 'tenth try');
  const start = { calls: h.f.calls.length, history: historyReads(h), firstDispatch: null };
  const provider = h.f.gateway.providers.codex;
  const dispatch = provider.dispatch;
  provider.dispatch = (...args) => {
    start.firstDispatch ??= h.f.calls.length;
    return dispatch(...args);
  };
  const before = { owner: h.owner(), count: h.count(), dueIn: seconds(h.dueIn()), boundary: h.f.boundary(THREAD)?.state };
  const outcome = await EVENTS[eventName](h, ended);
  const after = observe(h, start);
  fail(h, null);
  await pump(h, SETTLE_WINDOW, MINUTE);
  const final = observe(h, start);
  const messages = ['101', '102', '103', '104'].map(id => h.f.state.getMessage(id)?.state ?? null);
  return { before, outcome: outcome ?? null, after, final, messages };
}

async function exerciseRateLimitCell(t, route, stateName, eventName, cells) {
  const cell = await runRateLimitCell(t, route, stateName, eventName);
  const expected = expectedCell(route, stateName, eventName);
  const order = expected.order ? expected.order.split('').map(digit => `10${digit}`) : [];
  const waiting = id => id !== '104' && !route.startsWith('#764') ? 'accepted' : null;
  const { after, final } = cell;
  cells(t, {
    owner: [[[after.owner, after.queued], [final.owner, final.queued]],
      [[expected.after[0], expected.after[1]], [expected.final, []]]],
    count: [[after.count, after.dueIn], [expected.after[2], expected.after[3]]],
    reads: [[after.reads, final.reads, final.history], expected.reads],
    'delivery order': [[final.delivered, cell.messages, cell.outcome],
      [order, IDS_WITH_LIVE.map(id => order.includes(id) ? 'replied' : waiting(id)), expected.unbind ?? null]]
  }, RATE_LIMIT_ROWS);
}

const IDS_WITH_LIVE = ['101', '102', '103', '104'];
const RATE_LIMIT_ROWS = ['owner', 'count', 'reads', 'delivery order'];

module.exports = { STATES, EVENTS, exerciseRateLimitCell };
