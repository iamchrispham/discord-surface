'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { SurfaceState } = require('../src/state');
const { createClaudeSubmittedReoffer, REOFFER_RECEIPT_KINDS } = require('../src/cli/claude-submitted-reoffer');
const { resolveAgentReplyRequestMatch } = require('../src/state/agent-routing');

const NATIVE_ID = '79e3da8e-94b4-4aff-8f88-b45b3a451dd1';
const OTHER_NATIVE_ID = '44444444-4444-4444-8444-444444444444';
const LISTENER = '11111111-1111-4111-8111-111111111111';
const address = (channelId, provider, nativeId) => ({ guildId: '100', channelId, provider, nativeId, generation: 1 });
const REQUESTER = address('201', 'codex', NATIVE_ID);
const RESPONDER = address('202', 'claude', OTHER_NATIVE_ID);
const PARENT = address('101', 'claude', NATIVE_ID);

class BindingError extends Error {}

function openStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-scoped-reads-'));
  const db = path.join(dir, 'surface.sqlite');
  const store = { dir, db, state: new SurfaceState(db) };
  t.after(() => {
    store.state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.state.db.prepare(`INSERT INTO bindings(channel_id, guild_id, provider, native_id, workspace, readiness, generation, active, updated_at)
    VALUES('101', '100', 'claude', ?, ?, 'ready', 1, 1, 't')`).run(NATIVE_ID, dir);
  return store;
}

function addMessage(state, discordId, deliveryChannelId = '101') {
  state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, provider,
    native_id, workspace, generation, state, created_at, updated_at)
    VALUES(?, '100', '101', ?, '900', 'text', 'claude', ?, '/tmp', 1, 'replied', 't', 't')`).run(discordId, deliveryChannelId, NATIVE_ID);
}

function sourceStringLiterals() {
  const src = path.join(__dirname, '..', 'src');
  const literals = new Set();
  for (const file of fs.readdirSync(src, { recursive: true })) {
    if (!/\.(?:c?js|ts)$/.test(file)) continue;
    for (const [, literal] of fs.readFileSync(path.join(src, file), 'utf8').matchAll(/'([a-z][a-z0-9]*(?:-[a-z0-9]+)*)'/g)) {
      literals.add(literal);
    }
  }
  return [...literals];
}

function seedAgentMessages(state) {
  for (const id of ['600', '601', '602', '603', '604', '605']) addMessage(state, id);
  const request = (id, source = REQUESTER, target = RESPONDER) => ({ id, kind: 'request', source, target, replyTo: null, text: 'hello' });
  state.receipt('600', 'agent-message', { packet: request('req-1'), routingVersion: 2 });
  state.receipt(null, 'agent-message', { packet: request('req-2') });
  state.receipt('601', 'agent-message', { packet: request('req-dup'), routingVersion: 2 });
  state.receipt(null, 'agent-message', { packet: request('req-dup'), routingVersion: 2 });
  state.receipt('602', 'agent-message', { packet: request('600', RESPONDER, REQUESTER), routingVersion: 2 });
  state.receipt('603', 'agent-message', { packet: { ...request('res-1', RESPONDER, REQUESTER), kind: 'result', replyTo: 'req-1' } });
  state.receipt(null, 'agent-message', { note: 'no packet' });
  state.receipt(null, 'agent-message', { packet: 'req-1' });
  state.receipt(null, 'agent-message', { packet: { ...request('7'), id: 7 } });
  state.receipt('604', 'agent-message', { packet: request('req-parent', REQUESTER, PARENT) });
  state.receipt('605', 'agent-message', { packet: request('605'), routingVersion: 2 });
  state.receipt('600', 'agent-message-copy', { packet: request('req-1') });
  state.receipt(null, 'submitted', { packet: request('req-1') });
}

function outcome(call) {
  try {
    return { matched: call() };
  } catch (error) {
    return { refused: error.message, bindingError: error instanceof BindingError };
  }
}

function spyStatements(state) {
  const seen = { rowsReturnedToJavaScript: 0, reofferRows: 0, sql: [] };
  state.db.prepare = sql => {
    const statement = DatabaseSync.prototype.prepare.call(state.db, sql);
    seen.sql.push(sql);
    if (!/\breceipts\b/.test(sql)) return statement;
    return new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'all') return (...args) => {
          const rows = value.apply(target, args);
          seen.rowsReturnedToJavaScript += rows.length;
          if (Object.values(REOFFER_RECEIPT_KINDS).includes(args[0])) seen.reofferRows += rows.length;
          return rows;
        };
        if (key === 'get') return (...args) => { const row = value.apply(target, args); if (row) seen.rowsReturnedToJavaScript += 1; return row; };
        return value.bind(target);
      }
    });
  };
  return { seen, restore: () => { delete state.db.prepare; } };
}

function plans(db, statements) {
  return statements
    .filter(sql => /\b(?:receipts|messages)\b/.test(sql) && /^\s*(?:SELECT|UPDATE|DELETE)/i.test(sql))
    .flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
      .map(row => `${row.detail} :: ${sql.replace(/\s+/g, ' ').trim()}`));
}

function fullScans(db, statements) {
  return plans(db, statements).filter(line => /\bSCAN (?:receipts|messages)\b/.test(line));
}

async function receiptReadsByStep(fillerRows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-scoped-growth-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  try {
    state.setConfig({ operatorId: '900', guildId: '100', secretFile: path.join(dir, 'unused') });
    state.db.prepare(`INSERT INTO bindings(channel_id, guild_id, provider, native_id, workspace, endpoint, readiness, generation, active, updated_at)
      VALUES('101', '100', 'claude', ?, ?, ?, 'ready', 1, 1, 't')`).run(NATIVE_ID, dir, path.join(dir, 'unused.sock'));
    seedAgentMessages(state);
    state.db.prepare("UPDATE messages SET state='submitted' WHERE discord_id='600'").run();
    state.receipt('600', 'submitted', { nativeId: NATIVE_ID, generation: 1, listenerInstanceId: '22222222-2222-4222-8222-222222222222' });
    state.receipt('600', REOFFER_RECEIPT_KINDS.ATTEMPT, { nativeId: NATIVE_ID, generation: 1, listenerInstanceId: LISTENER });
    state.receipt('601', REOFFER_RECEIPT_KINDS.ATTEMPT, { nativeId: NATIVE_ID, generation: 1, listenerInstanceId: LISTENER });
    const insert = state.db.prepare('INSERT INTO receipts(discord_id, kind, detail, created_at) VALUES(NULL, ?, ?, ?)');
    state.db.exec('BEGIN');
    for (let index = 0; index < fillerRows; index += 1) {
      const kind = ['submitted', 'dispatching', 'agent-message', REOFFER_RECEIPT_KINDS.ATTEMPT][index % 4];
      insert.run(kind, JSON.stringify({ channelId: '101', packet: { id: `filler-${index}`, kind: 'request' } }), 't');
    }
    state.db.exec('COMMIT');

    const reoffer = spyStatements(state);
    const sweep = createClaudeSubmittedReoffer({ probeClaudeChannel: async () => ({ listenerInstanceId: LISTENER }) });
    try {
      await sweep.run({ gateway: { state, providers: { claude: { dispatch: async () => assert.fail('a pending attempt fences the listener') } } } });
    } finally {
      await sweep.stop();
    }
    reoffer.restore();

    const reply = spyStatements(state);
    const match = resolveAgentReplyRequestMatch(state, 'req-1', RESPONDER, null, null, BindingError);
    reply.restore();
    assert.equal(match.discordId, '600');

    return {
      rowsReturnedToJavaScript: { reoffer: reoffer.seen.reofferRows, reply: reply.seen.rowsReturnedToJavaScript },
      scans: [...fullScans(state.db, reoffer.seen.sql), ...fullScans(state.db, reply.seen.sql)],
      replyPlans: plans(state.db, reply.seen.sql)
    };
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a kind-scoped receipt read returns exactly the rows the full read held for that kind, for every kind', t => {
  const { state } = openStore(t);
  addMessage(state, '500');
  const kinds = [...sourceStringLiterals(), 'Agent-Message', 'agent-message ', 'agent-messag', `${REOFFER_RECEIPT_KINDS.ATTEMPT}-x`, ''];
  assert.ok(kinds.includes(REOFFER_RECEIPT_KINDS.ATTEMPT) && kinds.includes('agent-message'), 'the census reaches the touched kinds');
  for (const round of [0, 1]) {
    for (const kind of kinds) state.receipt(round ? '500' : null, kind, { round });
  }
  const everyRow = state.listReceipts();
  const storedKinds = new Set(everyRow.map(row => row.kind));
  assert.equal(storedKinds.size, new Set(kinds).size);
  for (const kind of storedKinds) {
    assert.deepEqual(state.listReceiptsOfKind(kind), everyRow.filter(row => row.kind === kind), kind);
  }
  assert.deepEqual(state.listReceiptsOfKind('kind-never-written'), []);
});

test('an agent reply resolves to the same request through the scoped read as through the full read', t => {
  const { state } = openStore(t);
  seedAgentMessages(state);
  const fullRead = Object.create(state, { agentMessageReceiptsFor: { value: () => state.listReceipts() } });
  const replyTos = ['600', '601', '602', '603', '604', '605', 'req-1', 'req-2', 'req-dup', 'res-1', 'req-parent', '7', 'missing', ''];
  const sources = [RESPONDER, REQUESTER, PARENT];
  const targets = [null, REQUESTER, RESPONDER];
  const parents = [null, PARENT, RESPONDER];
  const matched = new Set();
  const refusals = new Set();
  for (const replyTo of replyTos) {
    for (const source of sources) {
      for (const target of targets) {
        for (const legacyParent of parents) {
          for (const requireLegacy of [false, true]) {
            for (const requireFrozenChild of [false, true]) {
              const args = [replyTo, source, target, legacyParent, BindingError, requireLegacy, requireFrozenChild];
              const expected = outcome(() => resolveAgentReplyRequestMatch(fullRead, ...args));
              const actual = outcome(() => resolveAgentReplyRequestMatch(state, ...args));
              assert.deepEqual(actual, expected, JSON.stringify(args));
              if (expected.matched) matched.add(expected.matched.packet.id);
              else refusals.add(expected.refused);
            }
          }
        }
      }
    }
  }
  assert.deepEqual([...matched].sort(), ['600', '605', 'req-1', 'req-2', 'req-dup', 'req-parent']);
  assert.ok(refusals.has('agent reply target is unknown or does not match the active request'));
});

test('the re-offer and agent reply reads return the same receipt rows to JavaScript at 50 and 3,000 filler receipts, with no full scan', async () => {
  const small = await receiptReadsByStep(50);
  const large = await receiptReadsByStep(3000);
  // node:sqlite exposes no count of the rows SQLite reads, so the index guarantee is the plan test below, not this count.
  assert.deepEqual(large.rowsReturnedToJavaScript, small.rowsReturnedToJavaScript);
  assert.deepEqual(small.rowsReturnedToJavaScript, { reoffer: 1, reply: 1 });
  assert.deepEqual([...small.scans, ...large.scans], []);
});

test('the agent reply packet lookup is planned through agent_message_packet_idx', async () => {
  const { replyPlans } = await receiptReadsByStep(50);
  assert.ok(replyPlans.some(line => line.includes('USING INDEX agent_message_packet_idx')), replyPlans.join('\n'));
});

test('a writable reopen backfills delivery channels without scanning the messages table', t => {
  const store = openStore(t);
  const { state, db } = store;
  addMessage(state, '700', '777');
  state.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, author_id, content, provider, native_id, workspace,
    generation, state, created_at, updated_at) VALUES('701', '100', '101', '900', 'click', 'claude', ?, '/tmp', 1, 'accepted', 't', 't')`)
    .run(NATIVE_ID);
  state.close();

  const statements = [];
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function capture(sql) {
    statements.push(sql);
    return prepare.call(this, sql);
  };
  let reopened;
  try {
    reopened = new SurfaceState(db);
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
  store.state = reopened;
  const delivery = id => reopened.db.prepare('SELECT delivery_channel_id AS value FROM messages WHERE discord_id=?').get(id).value;
  assert.equal(delivery('701'), '101');
  assert.equal(delivery('700'), '777');
  assert.ok(statements.some(sql => /UPDATE messages SET delivery_channel_id=channel_id/.test(sql)), 'the reopen ran the backfill');
  assert.deepEqual(fullScans(reopened.db, statements), []);
  assert.equal(reopened.db.prepare("SELECT value FROM meta WHERE key='schema'").get().value, '1.8');
});

const STALE_INDEX_TARGETS = {
  agent_message_packet_idx: "receipts(json_extract(detail, '$.packet.id'))",
  messages_delivery_backfill_idx: 'messages(delivery_channel_id)'
};

const indexSql = (state, name) => state.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name)?.sql;

function reopenCapturingStderr(store) {
  store.state.close();
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = chunk => { lines.push(String(chunk)); return true; };
  try {
    store.state = new SurfaceState(store.db);
  } finally {
    process.stderr.write = write;
  }
  return lines;
}

test('a writable open rebuilds a scoped read index whose stored definition differs, logs it once and keeps the data', t => {
  for (const [name, staleTarget] of Object.entries(STALE_INDEX_TARGETS)) {
    const store = openStore(t);
    seedAgentMessages(store.state);
    const expected = indexSql(store.state, name);
    const contents = () => ({
      messages: store.state.db.prepare('SELECT * FROM messages ORDER BY discord_id').all(),
      receipts: store.state.listReceipts()
    });
    const before = contents();

    store.state.db.exec(`DROP INDEX ${name}; ${expected.replace(' ON ', '\n        ON ')}`);
    assert.deepEqual(reopenCapturingStderr(store), [], `${name}: a whitespace-only difference is not rebuilt`);

    store.state.db.exec(`DROP INDEX ${name}; CREATE INDEX ${name} ON ${staleTarget}`);
    const lines = reopenCapturingStderr(store);
    assert.equal(indexSql(store.state, name), expected, name);
    assert.equal(lines.length, 1, name);
    assert.match(lines[0], new RegExp(`\\b${name}\\b`));
    assert.deepEqual(contents(), before, name);

    assert.deepEqual(reopenCapturingStderr(store), [], `${name}: a rebuilt index is not rebuilt again`);
  }
});
