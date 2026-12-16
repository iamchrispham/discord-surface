'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { RECOVERY_LIMITS } = require('../src/state');
const { runThreadOpen } = require('./fixtures/run-thread-open.cjs');

test('thread-open exits at its deadline during a long add retry wait', t => {
  const deadline = RECOVERY_LIMITS.timeoutMs;
  const { events, membership } = runThreadOpen(t, deadline + 7000);
  assert.equal(membership.status, 'not-added');
  assert.match(membership.reason, /deadline exceeded.*next add request was not sent/i);
  const elapsed = Math.round(events.at(-1).at - events[0].at);
  t.diagnostic(`process exited ${elapsed} ms after login`);
  const latestExit = deadline + 1000;
  assert.ok(elapsed <= latestExit, `expected exit by ${latestExit} ms after login, received ${elapsed} ms`);
  assert.ok(elapsed >= deadline - 100, `expected the full ${deadline} ms deadline, received ${elapsed} ms`);
  assert.deepEqual(events.map(({ event }) => event), ['login', 'put', 'store-closed', 'client-destroyed', 'exit']);
});

test('thread-open drains naturally after a successful add retry', t => {
  const { events, membership } = runThreadOpen(t, 50);
  assert.deepEqual(membership, { status: 'added', reopen: 'not-attempted' });
  assert.deepEqual(events.map(({ event }) => event), ['login', 'put', 'put', 'client-destroyed', 'store-closed', 'before-exit', 'exit']);
});
