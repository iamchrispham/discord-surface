'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { COURIER_DELIVERY_STATUSES, MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { COURIER_FOR_STATUS, DELIVERY_WAIT, deliveryWaitFacts, deliveryWaitFor } = require('../src/state/delivery-wait');

const TABLE = path.join(__dirname, 'delivery-wait-table.md');
const S = MESSAGE_STATES;
const UNFINISHED = [S.ACCEPTED, S.DISPATCHING, S.UNCERTAIN, S.SUBMITTED];
const AFTER_A_WRITE = [S.SUBMITTED, S.REPLY_READY, S.REPLYING, S.REPLIED, S.REPLY_FAILED, S.REPLY_UNKNOWN,
  S.AGENT_HANDLED_WITHOUT_POST];
const BOTH = [true, false];

// The latest courier attempt as the store keeps it, and for a retired one, what the direct dispatch after it did.
const COURIER_HISTORY = Object.freeze({
  NONE: { status: null },
  QUEUED: { status: COURIER_DELIVERY_STATUSES.QUEUED_UNFORWARDED },
  CLAIMED: { status: COURIER_DELIVERY_STATUSES.FORWARD_CLAIMED },
  RETIRED_NO_DIRECT: { status: COURIER_DELIVERY_STATUSES.RETIRED, direct: 'none' },
  RETIRED_DIRECT_UNDER_WAY: { status: COURIER_DELIVERY_STATUSES.RETIRED, direct: 'under way' },
  RETIRED_DIRECT_UNKNOWN: { status: COURIER_DELIVERY_STATUSES.RETIRED, direct: 'unknown' },
  RETIRED_DIRECT_WRITTEN: { status: COURIER_DELIVERY_STATUSES.RETIRED, direct: 'written' },
  RETIRED_DIRECT_NOT_WRITTEN: { status: COURIER_DELIVERY_STATUSES.RETIRED, direct: 'not written' }
});

function* combinations() {
  for (const state of Object.values(S)) for (const bindingCurrent of BOTH) for (const acknowledged of BOTH)
    for (const parentReady of BOTH) for (const routeReady of BOTH) for (const listedNotSubmitted of BOTH)
      for (const behind of BOTH) for (const courier of Object.keys(COURIER_HISTORY)) {
        yield { state, bindingCurrent, acknowledged, parentReady, routeReady, listedNotSubmitted, behind, courier };
      }
}

// Why the store can never hold a combination, or null when it can.
function impossible(row) {
  const { status, direct } = COURIER_HISTORY[row.courier];
  if (row.routeReady && !row.parentReady) return 'a route reads ready only while its parent binding is ready';
  if (row.behind && row.state !== S.ACCEPTED) return 'the walk counts a delivery behind earlier work only while accepted';
  if (row.listedNotSubmitted && row.state !== S.ACCEPTED) return 'the walk lists not_submitted only for an accepted delivery';
  if (row.state === S.ACCEPTED && status && !row.listedNotSubmitted) {
    return 'the walk lists an accepted delivery with a courier attempt as not_submitted';
  }
  if (direct === 'under way' && row.state !== S.DISPATCHING) return 'a direct write under way is the dispatching state';
  if (direct === 'unknown' && row.state !== S.UNCERTAIN) return 'a direct write with no answer is the uncertain state';
  if (direct === 'written' && !AFTER_A_WRITE.includes(row.state)) return 'a recorded direct write leaves submitted or a later state';
  if (direct === 'not written' && ![S.ACCEPTED, S.DISPATCH_FAILED, S.UNCERTAIN].includes(row.state)) {
    return 'a direct dispatch that did not write leaves accepted, dispatch_failed, or uncertain after an unknown write';
  }
  if (direct === 'none' && ![S.ACCEPTED, S.REJECTED, S.DISPATCH_FAILED].includes(row.state)) {
    return 'retirement returns the message to accepted, and only a dispatch or a rejection moves it on';
  }
  return null;
}

// The store calls the rule's fact reader makes, answered from one combination.
function storeFor(row) {
  const { status } = COURIER_HISTORY[row.courier];
  return {
    currentMessageBinding: () => ({ current: row.bindingCurrent, ready: row.routeReady,
      binding: { readiness: row.parentReady ? READINESS.READY : READINESS.RECOVERING } }),
    dispatchRouteNotReady: check => SurfaceState.prototype.dispatchRouteNotReady(check),
    hasNativeAcknowledgment: () => row.acknowledged,
    getCourierAttempt: () => (status ? { attempt: { attemptId: 'latest' } } : null),
    getCourierDeliveryStatus: () => [{ attemptId: 'earlier', status: COURIER_DELIVERY_STATUSES.FORWARD_CLAIMED },
      { attemptId: 'latest', status }]
  };
}

function wordFor(row) {
  const hold = { reason: row.listedNotSubmitted ? 'not_submitted' : null, behind: row.behind };
  return deliveryWaitFor(deliveryWaitFacts(storeFor(row), { id: '30301', state: row.state }, hold));
}

// Each check reads only stored facts, never the rule's own fact reader.
function invariantFailures(row, word) {
  const unfinished = UNFINISHED.includes(row.state);
  const pickedUp = row.acknowledged && row.bindingCurrent;
  const queued = row.courier === 'QUEUED';
  const claimed = row.courier === 'CLAIMED';
  const readinessRefused = row.bindingCurrent && (!row.parentReady || !row.routeReady);
  const failures = [];
  const check = (number, holds) => { if (!holds) failures.push(number); };
  check(1, (row.state === S.SUBMITTED && !pickedUp && !queued && !claimed) === (word === DELIVERY_WAIT.WAITING_FOR_PICKUP));
  check(2, word !== DELIVERY_WAIT.NOT_WRITTEN ||
    (!row.acknowledged && !claimed && (row.state === S.ACCEPTED || (row.state === S.SUBMITTED && queued))));
  if (row.state === S.ACCEPTED && !pickedUp && !claimed) check(3, (word === DELIVERY_WAIT.ROUTE_NOT_READY) === readinessRefused);
  else check(3, word !== DELIVERY_WAIT.ROUTE_NOT_READY);
  check(4, !(unfinished && !pickedUp && ([S.DISPATCHING, S.UNCERTAIN].includes(row.state) || claimed)) ||
    word === DELIVERY_WAIT.WRITE_UNKNOWN);
  check(5, !(row.state === S.SUBMITTED && queued && !row.acknowledged) || word === DELIVERY_WAIT.NOT_WRITTEN);
  check(6, (word === null) === (!unfinished || pickedUp));
  check(7, !row.acknowledged || word !== DELIVERY_WAIT.NOT_WRITTEN);
  check(8, word !== DELIVERY_WAIT.HELD_BEHIND_EARLIER_WORK || (row.state === S.ACCEPTED && row.behind));
  check(9, word === null || Object.values(DELIVERY_WAIT).includes(word));
  check(10, !(row.state === S.ACCEPTED && row.listedNotSubmitted && !row.acknowledged && !claimed && !readinessRefused) ||
    word === DELIVERY_WAIT.NOT_WRITTEN);
  return failures;
}

test('every real combination of delivery state and stored fact gives a word that keeps the invariants', () => {
  const broken = [];
  const reached = new Set();
  const byReason = new Map();
  let total = 0;
  let real = 0;
  let impossibleCount = 0;
  for (const row of combinations()) {
    total++;
    const reason = impossible(row);
    if (reason) {
      impossibleCount++;
      byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
      continue;
    }
    real++;
    const word = wordFor(row);
    reached.add(word);
    const failures = invariantFailures(row, word);
    if (failures.length) broken.push({ ...row, word, invariants: failures });
  }
  assert.deepEqual(broken.slice(0, 5), [], `${broken.length} combinations break an invariant`);
  assert.deepEqual([...reached].filter(Boolean).sort(), Object.values(DELIVERY_WAIT).sort());
  const page = fs.readFileSync(TABLE, 'utf8');
  assert.ok(page.includes(`${total} in all`) && page.includes(`${real} real combinations`) &&
    page.includes(`${impossibleCount} impossible`),
    `the table page states ${total} in all, ${real} real and ${impossibleCount} impossible combinations`);
  const listed = page.split('## Impossible combinations')[1].split('\n## ')[0].match(/\| (\d+) \|$/gm)
    .map(cell => Number(cell.slice(2, -2)));
  assert.deepEqual(listed.sort((a, b) => a - b), [...byReason.values()].sort((a, b) => a - b),
    JSON.stringify([...byReason]));
});

test('a direct write after a retired courier attempt reads waiting_for_pickup', () => {
  const row = { state: S.SUBMITTED, bindingCurrent: true, acknowledged: false, parentReady: true, routeReady: true,
    listedNotSubmitted: false, behind: false, courier: 'RETIRED_DIRECT_WRITTEN' };
  assert.equal(impossible(row), null);
  assert.equal(wordFor(row), DELIVERY_WAIT.WAITING_FOR_PICKUP);
});

test('only a courier attempt still in flight is a courier fact', () => {
  // Acknowledgment is its own fact, and an attempt that retired, was refused or never submitted leaves the message state to decide.
  const leftToOtherFacts = [COURIER_DELIVERY_STATUSES.NATIVE_ACKNOWLEDGED, COURIER_DELIVERY_STATUSES.NOT_APPLICABLE,
    COURIER_DELIVERY_STATUSES.RETIRED, COURIER_DELIVERY_STATUSES.GUARD_REFUSED];
  for (const status of Object.values(COURIER_DELIVERY_STATUSES)) {
    assert.ok(Object.hasOwn(COURIER_FOR_STATUS, status) !== leftToOtherFacts.includes(status), status);
  }
});

test('the walk sets every fact the store gives the rule', () => {
  const [row] = combinations();
  const facts = deliveryWaitFacts(storeFor(row), { id: '30301', state: row.state }, { reason: null, behind: false });
  assert.deepEqual(Object.keys(facts).sort(), ['acknowledgment', 'behind', 'courier', 'notSubmitted', 'readinessRefused', 'state']);
});
