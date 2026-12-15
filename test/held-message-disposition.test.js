'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { heldMessageDisposition } = require('../src/state/thread-enrollment/held-message-disposition');

const current = { active: true, generation: 2 };

for (const [name, id, generation, binding, cutoff, expected] of [
  ['same generation can release', '2030', 2, current, '0', null],
  ['unfenced successor drops an old hold', '2030', 1, current, '0', 'held-binding-generation-changed'],
  ['fence equality drops even a current-generation hold', '2023', 2, current, '2023', 'before-intake-cutoff'],
  ['after the fence can reach the successor', '2024', 1, current, '2023', null],
  ['unknown generation cannot cross without proof', '2030', null, current, '0', 'held-binding-generation-changed'],
  ['an inactive binding cannot release', '2030', 2, { ...current, active: false }, '0', 'held-parent-inactive'],
  ['a stale snapshot cannot claim a future hold', '2030', 3, current, '2023', 'held-binding-generation-changed'],
  ['an invalid ID cannot cross a fence', 'invalid', 1, current, '2023', 'incomparable-intake-cutoff']
]) {
  test(name, () => assert.equal(heldMessageDisposition(id, generation, binding, cutoff), expected));
}
