'use strict';

const assert = require('node:assert/strict');

// The engine words these TypeErrors, so each check pins the cause with a control instead of the text.
const FIRST_READ = new Error('first read of the subject');
const READ_TRAP = new Proxy({}, { get() { throw FIRST_READ; } });

function assertFrozenWrite(target, write) {
  assert.ok(typeof target === 'object' && target !== null && Object.isFrozen(target), 'write target must be a frozen object');
  write(Array.isArray(target) ? [...target] : { ...target });
  assert.throws(() => write(target), TypeError);
}

function assertRefusesNullish(call, nullish = [undefined, null]) {
  assert.throws(() => call(READ_TRAP), error => error === FIRST_READ);
  for (const subject of nullish) assert.throws(() => call(subject), TypeError);
}

async function assertRejectsNullish(call, nullish = [undefined, null]) {
  await assert.rejects(call(READ_TRAP), error => error === FIRST_READ);
  for (const subject of nullish) await assert.rejects(call(subject), TypeError);
}

module.exports = { assertFrozenWrite, assertRefusesNullish, assertRejectsNullish };
