'use strict';

// A precheck and its recheck inside the transaction share one message, so tests record which errors left a transaction.
const { SurfaceState } = require('../../src/state');

const raised = new WeakSet();
const transaction = SurfaceState.prototype.transaction;

SurfaceState.prototype.transaction = function recordedTransaction(fn) {
  try {
    return transaction.call(this, fn);
  } catch (error) {
    if (Object(error) === error) raised.add(error);
    throw error;
  }
};

function raisedInTransaction(error) {
  return raised.has(error);
}

module.exports = { raisedInTransaction };
