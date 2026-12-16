'use strict';

setTimeout(() => process.exit(124), 8_000).unref();

if (require.main === module) {
  const assert = require('node:assert/strict');
  const { SurfaceState } = require('../../src/state');
  const [, , db, phase, id] = process.argv;
  assert.ok(db.includes("dispatch 772's -"));
  const state = new SurfaceState(db);
  assert.equal(state.getMessage(id).state, 'accepted');
  if (phase === 'before-claim') process.exit(70);
  assert.equal(phase, 'claimed');
  assert.equal(state.claimDispatch(id).claimed, true);
  process.exit(71);
}
