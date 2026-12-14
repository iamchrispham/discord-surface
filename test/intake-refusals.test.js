'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { openStore } = require('./helpers/town-hall-receiving');

const openReasons = [
  'handoff-intake-paused',
  'system-message',
  'unknown-binding',
  'thread-gap',
  'thread-unavailable',
  'incomparable-intake-cutoff',
  'before-intake-cutoff',
  'agent-request-withdrawn',
  'watcher-notice-identity-conflict',
  'watcher-notice-duplicate',
  'agent-child-route-required'
];

test('only settled refusal receipts count as intake evidence', t => {
  const { state } = openStore(t, 'intake-refusals');
  const cases = [
    ['bot-source', true],
    ['automatic-publication', true],
    ['unauthorized-sender', true],
    ['invalid-event', true],
    ['agent-message-duplicate', true],
    ['town-hall-child-refused', true],
    ...openReasons.map(reason => [reason, false])
  ];
  for (const [index, [reason, settled]] of cases.entries()) {
    const discordId = String(7000 + index);
    state.receipt(null, 'intake-rejected', { discordId, reason });
    assert.equal(state.hasIntakeEvidence(discordId), settled, reason);
  }
});
