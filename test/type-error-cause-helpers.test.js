'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { assertFrozenWrite, assertRefusesNullish, assertRejectsNullish } = require('./helpers/type-error-cause.cjs');

const dependencies = {};

function strictRead() { return this.state; }
function tolerantRead() { const state = this?.state; return dependencies.missing.read(state); }
function nullChecked() { if (this == null) return dependencies.missing.read(); return this.state; }
function membershipFirst() { return 'state' in this ? this.state : null; }
function instanceFirst() { if (this instanceof Map) return null; return this.state; }
function spreadThenRead() { const copy = { ...this }; return copy.state ?? this.state; }
function keysFirst() { return Object.keys(this).length > 0 ? this.state : null; }
function prototypeFirst() { return Object.getPrototypeOf(this).constructor; }
function spreadFirst() { const copy = { ...this }; return dependencies.missing.read(copy); }
async function tolerantStart() { const state = this?.state; await null; return dependencies.missing.read(state); }
async function nullTolerantStart() { if (this === null) return null; return this.state; }

test('nullish helpers pass a method whose first touch of a nullish subject raises the TypeError', async () => {
  assertRefusesNullish(receiver => strictRead.call(receiver));
  assertRefusesNullish(receiver => membershipFirst.call(receiver));
  await assertRejectsNullish(async receiver => strictRead.call(receiver));
});

test('nullish helpers pass a method that checks instanceof or spreads its subject before the read that refuses', async () => {
  for (const method of [instanceFirst, spreadThenRead, keysFirst, prototypeFirst]) {
    assertRefusesNullish(receiver => method.call(receiver));
  }
  await assertRejectsNullish(async receiver => instanceFirst.call(receiver));
});

test('nullish helpers fail a method that tolerates a nullish subject and then reaches an unrelated TypeError', async () => {
  for (const method of [tolerantRead, nullChecked, spreadFirst]) {
    assert.throws(() => assertRefusesNullish(receiver => method.call(receiver)), assert.AssertionError, method.name);
  }
  await assert.rejects(assertRejectsNullish(receiver => tolerantStart.call(receiver)), assert.AssertionError);
});

test('a nullish helper failure names the subject it used', async () => {
  await assert.rejects(assertRejectsNullish(receiver => nullTolerantStart.call(receiver)),
    error => error instanceof assert.AssertionError && /^null subject: /.test(error.message));
  assert.throws(() => assertRefusesNullish(options => (({ transport } = {}) => transport)(options)),
    error => error instanceof assert.AssertionError && /^undefined subject: /.test(error.message));
});

test('assertFrozenWrite fails when the written property has a setter that throws an unrelated TypeError', () => {
  const throwingSetter = { set() { throw new TypeError('unrelated setter'); }, enumerable: true };
  const own = Object.freeze(Object.defineProperty({}, 'status', throwingSetter));
  const inherited = Object.freeze(Object.create(Object.defineProperty({}, 'status', throwingSetter)));
  for (const target of [own, inherited]) {
    assert.throws(() => assertFrozenWrite(target, record => { record.status = 'mutated'; }), assert.AssertionError);
  }
});

test('assertFrozenWrite reaches a nested path on its control write without touching the target', () => {
  const deep = Object.freeze({ inner: Object.freeze({ status: 'kept' }) });
  assertFrozenWrite(deep, record => { record.inner.status = 'mutated'; });
  assert.equal(deep.inner.status, 'kept');

  const inner = { writes: [] };
  const shallow = Object.freeze({ inner });
  assert.throws(() => assertFrozenWrite(shallow, record => { record.inner.writes.push(record === shallow ? 'target' : 'control'); }),
    assert.AssertionError);
  assert.deepEqual(inner.writes, []);
});

test('assertFrozenWrite follows a getter on its control write without touching the object the getter returns', () => {
  const frozen = Object.freeze({ status: 'kept' });
  assertFrozenWrite(Object.freeze({ get inner() { return frozen; } }), record => { record.inner.status = 'mutated'; });
  assertFrozenWrite(Object.freeze({ held: frozen, get inner() { return this.held; } }), record => { record.inner.status = 'mutated'; });

  const open = { status: 'kept' };
  assert.throws(() => assertFrozenWrite(Object.freeze({ get inner() { return open; } }), record => { record.inner.status = 'mutated'; }),
    assert.AssertionError);
  assert.equal(open.status, 'kept');
});
