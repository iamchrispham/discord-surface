'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SurfaceState } = require('../src/state');
const { THREAD_RECEIPT_KINDS, THREAD_REFUSAL_REASONS, THREAD_STATES } = require('../dist/state/thread-enrollment/contracts');
const { currentThreadRefusal } = require('../dist/state/thread-enrollment/refusals');

const PARENT = '1000';
const THREAD = '2000';
const OTHER_THREAD = '2001';
const { BOUNDARY, RECONCILED } = THREAD_RECEIPT_KINDS;
const { READY, UNAVAILABLE } = THREAD_STATES;
const { LOCKED, MISSING_ACCESS } = THREAD_REFUSAL_REASONS;

function event(id, channelId = THREAD) {
  return { id, channelId, guildId: 'guild', authorId: 'operator', content: 'fresh work', isBot: false, attachments: [] };
}

function refuse(state, reason = LOCKED) {
  state.markThreadBoundary(THREAD, UNAVAILABLE, reason, null, null, state.getBinding(PARENT), undefined, undefined,
    state.getThreadEnrollment(THREAD), reason);
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-763-refusal-'));
  const state = new SurfaceState(path.join(dir, 'state.sqlite'));
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile: path.join(dir, 'unused') });
  state.bind({ channelId: PARENT, guildId: 'guild', provider: 'codex', workspace: dir,
    nativeId: '11111111-1111-1111-1111-111111111111' }, { intakeCutoff: '100' });
  state.setIntakeBaseline(PARENT, '100', 'fixture');
  state.markIntakeBoundary(PARENT, READY);
  const binding = state.getBinding(PARENT);
  state.enrollThread({ threadId: THREAD, parentChannelId: PARENT, guildId: 'guild', adoptionCutoff: '100' }, binding);
  state.setThreadBaseline(THREAD, '100', binding);
  state.markThreadBoundary(THREAD, READY);
  refuse(state);
  return state;
}

function savedRefusal(state) {
  return JSON.parse(state.db.prepare('SELECT value FROM meta WHERE key=?').get(`thread-access-refused:${THREAD}`).value);
}

function mainSuperseded({ db }, record) {
  return Boolean(db.prepare(`SELECT 1 FROM receipts NOT INDEXED WHERE id > ? AND kind IN (?, ?)
    AND json_valid(detail) AND json_extract(detail, '$.threadId') = ? LIMIT 1`).get(
    record.boundaryReceiptId, BOUNDARY, RECONCILED, record.threadId
  ));
}

const parityCases = [
  { name: 'the refusal boundary itself and earlier receipts', stands: true },
  { name: 'a later boundary for the same thread', endsByReceipt: true,
    change: state => state.receipt(null, BOUNDARY, { threadId: THREAD }) },
  { name: 'a later reconcile for the same thread', endsByReceipt: true,
    change: state => state.receipt(null, RECONCILED, { threadId: THREAD }) },
  { name: 'a later boundary with a message ID', endsByReceipt: true,
    change(state) {
      assert.equal(state.acceptDiscordMessage(event('101', PARENT)).accepted, true);
      state.receipt('101', BOUNDARY, { threadId: THREAD });
    } },
  { name: 'other threads and unrelated receipt kinds', stands: true,
    change(state) {
      state.receipt(null, BOUNDARY, { threadId: OTHER_THREAD });
      state.receipt(null, RECONCILED, { threadId: OTHER_THREAD });
      state.receipt(null, 'intake-rejected', { threadId: THREAD });
    } },
  { name: 'an invalid detail before a matching receipt', endsByReceipt: true,
    change(state) {
      state.db.exec('DROP INDEX receipts_channel_kind_idx');
      state.db.prepare('INSERT INTO receipts(kind, detail, created_at) VALUES (?, ?, ?)').run(BOUNDARY, '{', '2026-01-01');
      state.receipt(null, RECONCILED, { threadId: THREAD });
    } },
  { name: 'an invalid detail alone', stands: true,
    change(state) {
      state.db.exec('DROP INDEX receipts_channel_kind_idx');
      state.db.prepare('INSERT INTO receipts(kind, detail, created_at) VALUES (?, ?, ?)').run(BOUNDARY, '{', '2026-01-01');
    } },
  { name: 'a successor binding generation', stillEligible: false,
    change: state => state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run(PARENT) },
  { name: 'an enrollment moved out of unavailable', stillEligible: false,
    change: state => state.db.prepare('UPDATE thread_enrollments SET state=? WHERE thread_id=?').run(READY, THREAD) },
  { name: 'a retired enrollment', stillEligible: false,
    change: state => state.db.prepare('UPDATE thread_enrollments SET active=0 WHERE thread_id=?').run(THREAD) },
  { name: 'a replacement refusal starts at its own boundary', stands: true, replaces: true,
    change: state => refuse(state, MISSING_ACCESS) }
];

for (const { name, change, endsByReceipt = false, stillEligible = true, stands = false, replaces = false } of parityCases) {
  test(`refusal parity for ${name}`, t => {
    const state = fixture(t);
    const original = savedRefusal(state);
    change?.(state);
    const record = savedRefusal(state);
    if (replaces) {
      assert.equal(mainSuperseded(state, original), true);
      assert.ok(record.boundaryReceiptId > original.boundaryReceiptId);
      assert.equal(record.reason, MISSING_ACCESS);
    }
    const mainEndsByReceipt = mainSuperseded(state, record);
    assert.equal(mainEndsByReceipt, endsByReceipt);
    const expected = stillEligible && !mainEndsByReceipt ? record : null;
    assert.equal(Boolean(expected), stands);
    assert.deepEqual(currentThreadRefusal(state, state.getThreadEnrollment(THREAD), state.getBinding(PARENT)), expected);
  });
}

function seedTraffic(state, count, atLimit = false) {
  state.db.prepare(`WITH RECURSIVE arrivals(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM arrivals WHERE n<?
    )
    INSERT INTO receipts(kind, detail, created_at)
    SELECT 'intake-rejected',
      CASE WHEN n%3=0 THEN json_object('discordId',CAST(n AS TEXT),'channelId',?,'reason','unauthorized-sender','ready',json('true'))
        ELSE json_patch(
          json_object('discordId',CAST(n AS TEXT),'channelId',?,
            'deliveryChannelId',CASE WHEN n%3=1 THEN ? ELSE ? END,'reason','thread-unavailable','ready',json('true')),
          CASE WHEN ? AND n%3=1 THEN '{"refusedMessageLimit":"thread"}' ELSE '{}' END)
      END, '2026-01-01T00:00:00.000Z'
    FROM arrivals`).run(count, PARENT, PARENT, THREAD, OTHER_THREAD, Number(atLimit));
}

function measureIntake(t, state, id) {
  const { db } = state;
  const { prepare, exec } = db;
  const statements = [];
  let receiptRows = 0;
  db.function('count_refusal_receipt', _id => { receiptRows++; return 1; });
  const prepared = t.mock.method(db, 'prepare', function (sql) {
    const statement = prepare.call(this, sql);
    for (const method of ['get', 'all', 'run']) {
      const execute = statement[method];
      statement[method] = (...args) => {
        const result = execute.apply(statement, args);
        const returned = method === 'get' ? Number(result !== undefined) : method === 'all' ? result.length : 0;
        statements.push({ steps: statement.stat('vmStep'), returned });
        if (/^\s*SELECT 1 FROM receipts\b/i.test(sql) && sql.includes("json_extract(detail, '$.threadId') = ?")) {
          const countedSql = sql.replaceAll(/\bWHERE\b/g, 'WHERE count_refusal_receipt(id) AND');
          const plan = query => prepare.call(db, 'EXPLAIN QUERY PLAN ' + query).all(...args).map(row => row.detail);
          assert.deepEqual(plan(countedSql), plan(sql));
          assert.deepEqual(prepare.call(db, countedSql).get(...args), result);
        }
        return result;
      };
    }
    return statement;
  });
  const executed = t.mock.method(db, 'exec', function (sql) {
    for (const _ of sql.split(';').filter(part => part.trim())) statements.push({ steps: 0, returned: 0 });
    return exec.call(this, sql);
  });
  try {
    assert.deepEqual(state.acceptDiscordMessage(event(id)), { accepted: false, reason: 'thread-unavailable' });
    return { statements, receiptRows };
  } finally {
    prepared.mock.restore();
    executed.mock.restore();
  }
}

test('unrelated message receipts add no candidates to the refusal lookup', t => {
  for (const count of [1000, 100000]) {
    const state = fixture(t);
    seedTraffic(state, count);
    state.receipt(null, BOUNDARY, { threadId: OTHER_THREAD });
    state.receipt(null, RECONCILED, { threadId: OTHER_THREAD });
    const work = measureIntake(t, state, '999999');
    assert.equal(work.receiptRows, 2, `receipt rows visited with ${count} earlier messages`);
  }
});

test('intake at 100,000 earlier messages stays within the same SQLite work budget', t => {
  function measure(count) {
    const state = fixture(t);
    seedTraffic(state, count);
    const work = measureIntake(t, state, '999999');
    const kept = state.db.prepare('SELECT value FROM meta WHERE key=?').get(`thread-refusal-message:${THREAD}:1:999999`);
    assert.equal(JSON.parse(kept.value).id, '999999');
    return work;
  }
  const small = measure(1000);
  const large = measure(100000);
  assert.equal(large.statements.length, 25);
  assert.equal(large.statements.reduce((total, statement) => total + statement.returned, 0), 14);
  assert.deepEqual(large.statements, small.statements);
  assert.equal(large.receiptRows, 0);
});

test('steady overflow at 100,000 earlier messages keeps the same SQLite work budget', t => {
  function measure(count) {
    const state = fixture(t);
    seedTraffic(state, count, true);
    state.db.prepare(`WITH RECURSIVE kept(n) AS (VALUES(101) UNION ALL SELECT n+1 FROM kept WHERE n<1100)
      INSERT INTO meta(key,value)
      SELECT ? || n, json_object('id',CAST(n AS TEXT),'channelId',?,'content','fresh work') FROM kept`)
      .run(`thread-refusal-message:${THREAD}:1:`, THREAD);
    const work = measureIntake(t, state, '999999');
    assert.equal(state.db.prepare(`SELECT json_extract(detail,'$.refusedMessageLimit') AS message_limit
      FROM receipts ORDER BY id DESC LIMIT 1`).get().message_limit, 'thread');
    return work;
  }
  const small = measure(1000);
  const large = measure(100000);
  assert.equal(large.statements.length, 26);
  assert.equal(large.statements.reduce((total, statement) => total + statement.returned, 0), 15);
  assert.deepEqual(large.statements, small.statements);
  assert.equal(large.receiptRows, 0);
});
