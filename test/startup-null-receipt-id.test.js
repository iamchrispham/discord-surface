'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, CODEX_ID } = require('./surface-fixtures');

// Each startup step that answers a receipt row with a receipt keyed by that row's message id. No writer stores one without an id.
const STEPS = {
  'a transport receipt attempt': { kind: 'transport-receipt-attempt', detail: { nonce: 'fixture' }, answer: 'transport-receipt-outcome' },
  'an interaction callback attempt': {
    kind: 'transport-receipt-attempt', detail: { transport: 'interaction-callback', ownerPid: 2147483646 }, answer: 'transport-receipt-outcome'
  },
  'an interaction origin': { kind: 'interaction-origin', detail: {}, answer: 'transport-receipt-outcome' },
  'a courier attempt': { kind: 'courier-attempt', detail: { attemptId: 'fixture-attempt' }, answer: 'courier-outcome' }
};

const ownerAbsent = () => ({ status: 'absent', reason: 'probe-absent' });

for (const [label, { kind, detail, answer }] of Object.entries(STEPS)) {
  test(`startup adds no receipt for ${label} with no message id and answers one with an id once`, () => {
    const { dir, state } = fixture();
    try {
      state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
      state.acceptDiscordMessage({ id: '201', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: '201' });
      state.receipt('201', kind, detail);
      state.receipt(null, kind, detail);
      const withoutId = () => state.db.prepare("SELECT * FROM receipts WHERE discord_id IS NULL OR discord_id='null' ORDER BY id").all();
      const answered = () => state.db.prepare('SELECT COUNT(*) AS count FROM receipts WHERE discord_id=? AND kind=?').get('201', answer).count;
      const before = withoutId();

      state.recoverAfterRestart(ownerAbsent);
      state.recoverAfterRestart(ownerAbsent);

      assert.deepEqual(withoutId(), before);
      assert.equal(answered(), 1);
    } finally {
      state.close();
    }
  });
}
