'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { rememberHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { setup, SUCCESSOR } = require('./thread-held-message-fixture');

const DROP_KIND = 'thread-held-drop';
const OPTIONS = { timeout: 60000 };

function countHeldDropReads(t, db) {
  const reads = { statements: 0, candidates: {}, rows: 0, plans: [] };
  db.function('observe_delivery_channel', (detail, kind) => {
    reads.candidates[kind] = (reads.candidates[kind] ?? 0) + 1;
    return JSON.parse(detail).deliveryChannelId ?? null;
  });
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', sql => {
    if (!sql.includes("json_extract(detail, '$.heldThroughId') AS last")) return prepare(sql);
    const observed = sql.replace("json_extract(detail, '$.deliveryChannelId')", 'observe_delivery_channel(detail, kind)');
    return { all(...parameters) {
      if (!reads.statements) {
        reads.plans = [sql, observed].map(query => prepare(`EXPLAIN QUERY PLAN ${query}`).all(...parameters).map(row => row.detail));
      }
      reads.statements++;
      const rows = prepare(observed).all(...parameters);
      reads.rows += rows.length;
      return rows;
    } };
  });
  return reads;
}

function withHundredHolds(f) {
  const { state, gateway } = f.reopen();
  const binding = state.getBinding(f.parent.id);
  const waiting = Array.from({ length: 100 }, (_, index) => {
    const id = String(2021 + index);
    rememberHeldThread(state, f.child.id, binding, id);
    return { id, message: f.message(id), binding };
  });
  gateway.autoEnrollments.set(f.child.id, { waiting });
  return { state, gateway, waiting, binding };
}

test('a Gateway arrival with 100 holds searches only the parent held-drop index range once', OPTIONS, t => {
  const f = setup(t);
  const { state, gateway, waiting, binding } = withHundredHolds(f);
  state.db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<100000)
    INSERT INTO receipts (kind, detail, created_at)
    SELECT 'intake-rejected', json_object('channelId', ?, 'deliveryChannelId', ?,
      'discordId', CAST(100000+n AS TEXT), 'reason', 'bot-source'), '2000-01-01' FROM ids`)
    .run(f.parent.id, f.child.id);
  const arrival = f.message('2300');
  for (const [channelId, deliveryChannelId] of [[f.parent.id, f.child.id], [f.parent.id, '91'], ['92', f.child.id]]) {
    state.receipt(null, DROP_KIND, { channelId, deliveryChannelId, discordId: arrival.id,
      reason: 'held-binding-generation-changed', heldGeneration: binding.generation, ready: false });
  }
  const reads = countHeldDropReads(t, state.db);

  gateway.boundMessage(arrival);

  t.diagnostic(JSON.stringify(reads));
  assert.deepEqual({ ...reads.candidates }, { [DROP_KIND]: 2 });
  assert.equal(reads.statements, 1);
  assert.equal(reads.rows, 1);
  for (const plan of reads.plans) assert.match(plan.join('\n'), /SEARCH receipts USING INDEX receipts_channel_kind_idx \(<expr>=\? AND kind=\?\)/);
  assert.equal(waiting.length, 100);
  assert.ok(waiting.every(item => item.id !== arrival.id));
});

test('reconciliation of 100 stale durable and live copies reads once and writes each drop once', OPTIONS, t => {
  const f = setup(t);
  const { state, gateway, waiting, binding } = withHundredHolds(f);
  const heldIds = waiting.map(item => item.id);
  state.rebind({ ...binding, nativeId: SUCCESSOR });
  const reads = countHeldDropReads(t, state.db);
  const arrival = f.message('2300');

  gateway.boundMessage(arrival);

  t.diagnostic(JSON.stringify(reads));
  assert.equal(reads.statements, 1);
  assert.deepEqual(waiting.map(item => item.id), [arrival.id]);
  const rows = state.db.prepare(`SELECT kind, json_extract(detail, '$.discordId') AS id FROM receipts
    WHERE json_type(detail, '$.heldGeneration') IS NOT NULL ORDER BY receipts.id`).all();
  assert.deepEqual(rows.map(row => [row.id, row.kind]), heldIds.map(id => [id, DROP_KIND]));
});

test('intake without a parent hint uses a retained enrollment and skips lookup for an unknown channel', t => {
  const f = setup(t);
  f.ready();
  f.state.unbind(f.parent.id);
  assert.equal(f.state.getMessageRoute(f.child.id), null);
  const reason = 'held-parent-inactive';
  const base = { guildId: 'guild', authorId: 'operator', content: 'thread question' };
  f.state.receipt(null, DROP_KIND, { channelId: f.parent.id, deliveryChannelId: f.child.id,
    discordId: '2300', reason, heldGeneration: 1, ready: false });
  const reads = countHeldDropReads(t, f.state.db);

  assert.equal(f.state.acceptDiscordMessage({ ...base, id: '2300', channelId: f.child.id }).reason, reason);
  assert.equal(reads.statements, 1);
  assert.equal(f.state.acceptDiscordMessage({ ...base, id: '2301', channelId: '90' }).reason, 'unknown-binding');
  assert.equal(reads.statements, 1);
});
