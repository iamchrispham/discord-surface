'use strict';

const assert = require('node:assert/strict');

// The engine words these TypeErrors, so each check pins the cause with a control instead of the text.
class FirstTouch extends Error {}
// Every proxy trap throws, so a read, `in`, `instanceof` or spread is each a first touch.
const TOUCH_TRAP = new Proxy({}, Object.fromEntries(Object.getOwnPropertyNames(Reflect)
  .map(trap => [trap, () => { throw new FirstTouch(); }])));

function assertFrozenWrite(target, write) {
  assert.ok(typeof target === 'object' && target !== null && Object.isFrozen(target), 'write target must be a frozen object');
  assert.doesNotThrow(() => write(writableTwin(target)), 'the write must succeed on a writable copy of the target');
  assert.throws(() => write(target), TypeError);
}

// A deep writable copy that keeps accessors and prototypes, so the control write meets every
// setter the target has and cannot reach the target through a nested object.
function writableTwin(value, seen = new Map()) {
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return seen.get(value);
  const twin = Object.setPrototypeOf(Array.isArray(value) ? [] : {}, Object.getPrototypeOf(value));
  seen.set(value, twin);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const copied = 'value' in descriptor ? { value: writableTwin(descriptor.value, seen), writable: true } : {};
    Object.defineProperty(twin, key, { ...descriptor, ...copied, configurable: true });
  }
  if (Array.isArray(value)) twin.length = value.length;
  return twin;
}

// A nullish subject must raise its TypeError where the subject is first touched. A TypeError
// raised anywhere else (after `this?.x`, a null check, `instanceof` or a spread) fails the check.
function assertRefusesNullish(call, nullish = [undefined, null]) {
  const site = firstTouchSite(thrown(() => call(TOUCH_TRAP)));
  for (const subject of nullish) assertTouchTypeError(thrown(() => call(subject)), subject, site);
}

async function assertRejectsNullish(call, nullish = [undefined, null]) {
  const site = firstTouchSite(await rejected(call(TOUCH_TRAP)));
  for (const subject of nullish) assertTouchTypeError(await rejected(call(subject)), subject, site);
}

function thrown(run) {
  try { run(); } catch (error) { return { error }; }
  return null;
}

async function rejected(promise) {
  try { await promise; } catch (error) { return { error }; }
  return null;
}

function firstTouchSite(outcome) {
  assert.ok(outcome?.error instanceof FirstTouch, 'first-touch trap: the subject must be touched before anything else throws');
  const site = raisedAt(outcome.error);
  assert.ok(site, 'first-touch trap: the touch has no source frame');
  return site;
}

function assertTouchTypeError(outcome, subject, site) {
  const label = `${subject === null ? 'null' : 'undefined'} subject`;
  assert.ok(outcome, `${label}: the call did not refuse`);
  assert.ok(outcome.error instanceof TypeError, `${label}: expected a TypeError`);
  assert.equal(raisedAt(outcome.error), site, `${label}: the TypeError was raised away from the subject's first touch`);
}

// The source position that raised an error: its first frame outside this file, read from V8's structured frames.
function raisedAt(error) {
  const prior = Error.prepareStackTrace;
  let site = null;
  Error.prepareStackTrace = (formatted, frames) => {
    const frame = frames.find(callSite => typeof callSite.getFileName() === 'string' && callSite.getFileName() !== __filename);
    if (frame) site = `${frame.getFileName()}:${frame.getLineNumber()}:${frame.getColumnNumber()}`;
    return typeof prior === 'function' ? prior(formatted, frames) : [String(formatted), ...frames].join('\n    at ');
  };
  try {
    void error.stack;
  } finally {
    Error.prepareStackTrace = prior;
  }
  return site;
}

module.exports = { assertFrozenWrite, assertRefusesNullish, assertRejectsNullish };
