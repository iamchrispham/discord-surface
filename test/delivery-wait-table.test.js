'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { COURIER_DELIVERY_STATUSES, MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { COURIER, COURIER_FOR_STATUS, DELIVERY_WAIT, deliveryWaitFacts, deliveryWaitFor } = require('../src/state/delivery-wait');

const TABLE = path.join(__dirname, 'delivery-wait-table.md');
const UNFINISHED = [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.UNCERTAIN, MESSAGE_STATES.SUBMITTED];
const STATUS_FOR_COURIER = Object.freeze({
  [COURIER.QUEUED]: COURIER_DELIVERY_STATUSES.QUEUED_UNFORWARDED,
  [COURIER.CLAIMED]: COURIER_DELIVERY_STATUSES.FORWARD_CLAIMED,
  [COURIER.RETIRED]: COURIER_DELIVERY_STATUSES.RETIRED
});
const BOTH = [true, false];

function* combinations() {
  for (const state of Object.values(MESSAGE_STATES)) for (const bindingCurrent of BOTH) for (const acknowledged of BOTH)
    for (const parentReady of BOTH) for (const routeReady of BOTH) for (const notSubmitted of BOTH)
      for (const behind of BOTH) for (const courier of Object.values(COURIER)) {
        yield { state, bindingCurrent, acknowledged, parentReady, routeReady, notSubmitted, behind, courier };
      }
}

// The store calls the gatherer makes, answered from one combination; the readiness check is the dispatch path's own.
function storeFor(row) {
  return {
    currentMessageBinding: () => ({ current: row.bindingCurrent, ready: row.routeReady,
      binding: { readiness: row.parentReady ? READINESS.READY : READINESS.RECOVERING } }),
    dispatchRouteNotReady: check => SurfaceState.prototype.dispatchRouteNotReady(check),
    hasNativeAcknowledgment: () => row.acknowledged,
    getCourierAttempt: () => (row.courier === COURIER.NONE ? null : { attempt: { attemptId: 'latest' } }),
    getCourierDeliveryStatus: () => [{ attemptId: 'earlier', status: COURIER_DELIVERY_STATUSES.FORWARD_CLAIMED },
      { attemptId: 'latest', status: STATUS_FOR_COURIER[row.courier] }]
  };
}

function wordFor(row) {
  const message = { id: '30301', state: row.state };
  const hold = { reason: row.notSubmitted ? 'not_submitted' : null, behind: row.behind };
  return deliveryWaitFor(deliveryWaitFacts(storeFor(row), message, hold));
}

function invariantFailures(row, word) {
  const unfinished = UNFINISHED.includes(row.state);
  const pickedUp = row.acknowledged && row.bindingCurrent;
  const readinessRefused = row.bindingCurrent && (!row.parentReady || !row.routeReady);
  const writeUnderWayOrUnknown = [MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.UNCERTAIN].includes(row.state) ||
    row.courier === COURIER.CLAIMED;
  const recordedWrite = row.state === MESSAGE_STATES.SUBMITTED && row.courier === COURIER.NONE;
  const failures = [];
  const check = (number, holds) => { if (!holds) failures.push(number); };
  check(1, word !== DELIVERY_WAIT.WAITING_FOR_PICKUP || recordedWrite);
  check(2, word !== DELIVERY_WAIT.NOT_WRITTEN || (!row.acknowledged && !writeUnderWayOrUnknown && !recordedWrite));
  // claimDispatch refuses a claimed courier forward before it reads readiness.
  if (row.state === MESSAGE_STATES.ACCEPTED && !pickedUp && row.courier !== COURIER.CLAIMED) {
    check(3, (word === DELIVERY_WAIT.ROUTE_NOT_READY) === readinessRefused);
  } else check(3, word !== DELIVERY_WAIT.ROUTE_NOT_READY);
  check(4, !(unfinished && !pickedUp && writeUnderWayOrUnknown) || word === DELIVERY_WAIT.WRITE_UNKNOWN);
  check(5, !(row.state === MESSAGE_STATES.SUBMITTED && row.courier === COURIER.QUEUED && !row.acknowledged) ||
    word === DELIVERY_WAIT.NOT_WRITTEN);
  check(6, (word === null) === (!unfinished || pickedUp));
  check(7, !row.acknowledged || word !== DELIVERY_WAIT.NOT_WRITTEN);
  check(8, word !== DELIVERY_WAIT.HELD_BEHIND_EARLIER_WORK || (row.state === MESSAGE_STATES.ACCEPTED && row.behind));
  check(9, word === null || Object.values(DELIVERY_WAIT).includes(word));
  return failures;
}

test('every combination of delivery state and fact gives a word that keeps the invariants', () => {
  const broken = [];
  const reached = new Set();
  let count = 0;
  for (const row of combinations()) {
    count++;
    const word = wordFor(row);
    reached.add(word);
    const failures = invariantFailures(row, word);
    if (failures.length) broken.push({ ...row, word, invariants: failures });
  }
  assert.deepEqual(broken.slice(0, 5), [], `${broken.length} combinations break an invariant`);
  assert.deepEqual([...reached].filter(Boolean).sort(), Object.values(DELIVERY_WAIT).sort());
  assert.ok(fs.readFileSync(TABLE, 'utf8').includes(`${count} in all`), `the table page states ${count} combinations`);
});

test('every courier delivery status is read as a courier fact or left to another fact', () => {
  // An acknowledgment is its own fact, and an attempt with no submitted outcome is decided by the message state.
  const leftToOtherFacts = [COURIER_DELIVERY_STATUSES.NATIVE_ACKNOWLEDGED, COURIER_DELIVERY_STATUSES.NOT_APPLICABLE];
  for (const status of Object.values(COURIER_DELIVERY_STATUSES)) {
    assert.ok(Object.hasOwn(COURIER_FOR_STATUS, status) !== leftToOtherFacts.includes(status), status);
  }
});

test('the walk sets every fact the store gives the rule', () => {
  const [row] = combinations();
  const facts = deliveryWaitFacts(storeFor(row), { id: '30301', state: row.state }, { reason: null, behind: false });
  assert.deepEqual(Object.keys(facts).sort(), ['acknowledgment', 'behind', 'courier', 'notSubmitted', 'readinessRefused', 'state']);
});
