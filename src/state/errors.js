'use strict';

class StateCorruptError extends Error {}

// A precheck and its recheck inside the transaction share one message, so the transaction records the errors it raised.
const raisedInTransactionErrors = new WeakSet();

function markRaisedInTransaction(error) {
  if (Object(error) === error) raisedInTransactionErrors.add(error);
}

function raisedInTransaction(error) {
  return raisedInTransactionErrors.has(error);
}

module.exports = { StateCorruptError, markRaisedInTransaction, raisedInTransaction };
