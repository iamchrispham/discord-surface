'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { RECOVERY_LIMITS } = require('../src/state');
const { runThreadOpen } = require('./fixtures/run-thread-open.cjs');

test('thread-open releases local resources before waiting briefly for a slow WebSocket close', t => {
  const deadline = RECOVERY_LIMITS.timeoutMs;
  const { events, membership } = runThreadOpen(t, deadline + 7000, 'thread-open-slow-close.cjs');
  assert.deepEqual(membership, { status: 'not-added', reopen: 'not-attempted',
    reason: 'Ticket thread open deadline exceeded. The next add request was not sent.' });
  const elapsed = Math.round(events.at(-1).at - events[0].at);
  const names = events.map(({ event }) => event);
  t.diagnostic(`process exited ${elapsed} ms after login (${names.join(', ')})`);
  assert.ok(elapsed <= deadline + 1000, `expected exit by ${deadline + 1000} ms after login, received ${elapsed} ms`);
  assert.ok(elapsed >= deadline - 100, `expected the full ${deadline} ms deadline, received ${elapsed} ms`);
  assert.deepEqual(names, ['login', 'put', 'claim-released', 'store-closed', 'ws-close-request', 'exit']);
});
