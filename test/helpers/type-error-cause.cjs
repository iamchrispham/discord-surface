'use strict';

const assert = require('node:assert/strict');

// The engine words these TypeErrors, so each check pins the cause with a control instead of the text.
class FirstTouch extends Error {}

// `instanceof` and a spread pass over a nullish subject, so those traps answer as one would and only note the site.
function touchTrap(touched) {
  const note = () => { touched.push(raisedAt(new Error())); };
  return new Proxy({}, {
    ...Object.fromEntries(Object.getOwnPropertyNames(Reflect).map(trap => [trap, () => { throw new FirstTouch(); }])),
    getPrototypeOf() { note(); return null; },
    ownKeys() { note(); return []; }
  });
}

// Limits: the copy shares prototypes, so an inherited getter or a prototype write reaches the real object, and so can a setter's closure.
function assertFrozenWrite(target, write) {
  assert.ok(typeof target === 'object' && target !== null && Object.isFrozen(target), 'write target must be a frozen object');
  const copies = new Map();
  assert.doesNotThrow(() => write(writableTwin(target, copies)), 'the write must succeed on a writable copy of the target');
  for (const [original, { twin, shape }] of copies) {
    assert.ok(Object.isFrozen(original) || sameShape(shape, shapeOf(twin)), 'the write reaches an object the target does not freeze');
  }
  assert.throws(() => write(target), TypeError);
}

// A deep writable copy that keeps accessors, so the control write meets every setter. An own getter returns a copy too.
const TWINS = new WeakSet();
function writableTwin(value, copies) {
  if (typeof value !== 'object' || value === null || TWINS.has(value)) return value;
  if (copies.has(value)) return copies.get(value).twin;
  const twin = Object.setPrototypeOf(Array.isArray(value) ? [] : {}, Object.getPrototypeOf(value));
  TWINS.add(twin);
  const copy = { twin, shape: null };
  copies.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const { get } = descriptor;
    const copied = 'value' in descriptor
      ? { value: writableTwin(descriptor.value, copies), writable: true }
      : { get: get && function copiedGetter() { return writableTwin(get.call(this), copies); } };
    Object.defineProperty(twin, key, { ...descriptor, ...copied, configurable: true });
  }
  if (Array.isArray(value)) twin.length = value.length;
  copy.shape = shapeOf(twin);
  return twin;
}

function shapeOf(object) {
  return [Object.getPrototypeOf(object), ...Reflect.ownKeys(object).flatMap(key => {
    const { value, get, set, writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(object, key);
    return [key, value, get, set, writable, enumerable, configurable];
  })];
}

function sameShape(before, after) {
  return before.length === after.length && before.every((item, index) => Object.is(item, after[index]));
}

// A nullish subject must raise its TypeError where the subject is touched. A TypeError raised anywhere
// else (after `this?.x`, a null check, or a spread whose copy is then misused) fails the check.
function assertRefusesNullish(call, nullish = [undefined, null]) {
  const touched = [];
  const sites = touchSites(thrown(() => call(touchTrap(touched))), touched);
  for (const subject of nullish) assertTouchTypeError(thrown(() => call(subject)), subject, sites);
}

async function assertRejectsNullish(call, nullish = [undefined, null]) {
  const touched = [];
  const sites = touchSites(await rejected(call(touchTrap(touched))), touched);
  for (const subject of nullish) assertTouchTypeError(await rejected(call(subject)), subject, sites);
}

function thrown(run) {
  try { run(); } catch (error) { return { error }; }
  return null;
}

async function rejected(promise) {
  try { await promise; } catch (error) { return { error }; }
  return null;
}

function touchSites(outcome, touched) {
  const sites = outcome?.error instanceof FirstTouch ? [...touched, raisedAt(outcome.error)] : touched;
  assert.ok(sites.length > 0, 'first-touch trap: the subject must be touched before anything else throws');
  assert.ok(sites.every(Boolean), 'first-touch trap: the touch has no source frame');
  return sites;
}

function assertTouchTypeError(outcome, subject, sites) {
  const label = `${subject === null ? 'null' : 'undefined'} subject`;
  assert.ok(outcome, `${label}: the call did not refuse`);
  assert.ok(outcome.error instanceof TypeError, `${label}: expected a TypeError`);
  const site = raisedAt(outcome.error);
  assert.ok(sites.includes(site), `${label}: the TypeError was raised at ${site}, away from the subject's touches at ${sites.join(', ')}`);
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
