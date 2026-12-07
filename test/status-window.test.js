'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SurfaceState, MESSAGE_STATES } = require('../src/state');
const { encodeAgentMessage } = require('../src/agent-message');
const { TOKEN, createFixture, submitCourierAttempt } = require('./helpers/courier-public-recovery.cjs');

const CLI = path.resolve(__dirname, '..', 'src', 'cli.js');
const CHANNEL = '101';
const MESSAGES = 60;
const RECEIPTS = 10000;
const OLD_UNCERTAIN = '9000';
// The window holds 51 messages and 200 receipts here, and the whole history of this store prints about 4.4 MB.
const OUTPUT_LIMIT_BYTES = 256 * 1024;

function storeWith(t, write) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-window-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const dbPath = path.join(stateDir, 'surface.sqlite');
  const state = new SurfaceState(dbPath);
  try {
    state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(stateDir, 'secret') });
    state.bind({ guildId: '100', channelId: CHANNEL, provider: 'claude', nativeId: '11111111-1111-1111-1111-111111111110',
      workspace: stateDir, endpoint: '/tmp/status-window.sock', conductorId: 'conductor-0', repoKey: 'github.com/test/r0' },
    { intakeCutoff: '100' });
    state.markIntakeBoundary(CHANNEL, 'ready', 'fixture history recovered');
    const message = (index, messageState) => {
      const id = String(9000 + index);
      state.acceptDiscordMessage({ id, guildId: '100', channelId: CHANNEL, authorId: '900', isBot: false, content: `message ${id}` }, { ready: true });
      state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(messageState, id);
      return id;
    };
    write({ state, message });
  } finally { state.close(); }
  return { stateDir, dbPath };
}

function historyStore(t) {
  return storeWith(t, ({ state, message }) => {
    for (let index = 0; index < MESSAGES; index++) message(index, index === 0 ? MESSAGE_STATES.UNCERTAIN : MESSAGE_STATES.REPLIED);
    state.transaction(() => {
      for (let index = 0; index < RECEIPTS; index++) {
        state.receipt(null, 'binding-readiness', { channelId: CHANNEL, readiness: 'ready', detail: `history ${index} ${'x'.repeat(200)}` });
      }
    });
  });
}

function storeRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      receiptIds: db.prepare('SELECT id FROM receipts ORDER BY id').all().map(row => row.id),
      messageIds: db.prepare('SELECT discord_id FROM messages ORDER BY created_at, rowid').all().map(row => row.discord_id)
    };
  } finally { db.close(); }
}

function status(stateDir, ...flags) {
  return spawnSync(process.execPath, [CLI, 'status', '--state-dir', stateDir, ...flags],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '' } });
}

test('status prints a bounded window of history, its size, and every unresolved message', t => {
  const { stateDir, dbPath } = historyStore(t);
  const { receiptIds, messageIds } = storeRows(dbPath);
  assert.equal(OLD_UNCERTAIN, messageIds[0]);
  const result = status(stateDir);
  assert.equal(result.status, 0, result.stderr);
  const bytes = Buffer.byteLength(result.stdout);
  assert.ok(bytes < OUTPUT_LIMIT_BYTES, `status printed ${bytes} bytes, limit ${OUTPUT_LIMIT_BYTES}`);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.window, {
    all: false,
    messages: { newest: 50, shown: 51, total: MESSAGES },
    receipts: { newest: 200, shown: 200, total: receiptIds.length }
  });
  assert.deepEqual(output.messages.map(message => message.id), [OLD_UNCERTAIN, ...messageIds.slice(-50)]);
  assert.equal(output.messages[0].state, MESSAGE_STATES.UNCERTAIN);
  assert.deepEqual(output.receipts.map(receipt => receipt.id), receiptIds.slice(-200));
});

test('status --all prints the whole history and the same current state', t => {
  const { stateDir, dbPath } = historyStore(t);
  const { receiptIds, messageIds } = storeRows(dbPath);
  const windowed = status(stateDir);
  assert.equal(windowed.status, 0, windowed.stderr);
  const all = status(stateDir, '--all');
  assert.equal(all.status, 0, all.stderr);
  const full = JSON.parse(all.stdout);
  assert.deepEqual(full.messages.map(message => message.id), messageIds);
  assert.deepEqual(full.receipts.map(receipt => receipt.id), receiptIds);
  assert.deepEqual(full.window, {
    all: true,
    messages: { newest: null, shown: MESSAGES, total: MESSAGES },
    receipts: { newest: null, shown: receiptIds.length, total: receiptIds.length }
  });
  const current = JSON.parse(windowed.stdout);
  for (const key of ['config', 'gateway', 'readiness', 'bindings', 'held']) {
    assert.deepEqual(current[key], full[key], key);
  }
});

test('status lists courier deliveries for the printed messages only, and --all lists them all', t => {
  const f = createFixture(t);
  const ids = [f.messageId];
  for (let index = 1; index < MESSAGES; index++) {
    const id = String(Number(f.messageId) + index);
    const accepted = f.state.acceptDiscordMessage({ id, guildId: '100', channelId: '2000', authorId: 'agent-bot', isBot: true, attachments: [],
      content: encodeAgentMessage({ ...f.packet, id: `request-${id}` }, TOKEN) }, { ready: true, expectedBinding: f.binding, agentToken: TOKEN });
    assert.equal(accepted.accepted, true, id);
    ids.push(id);
  }
  for (const id of ids) {
    submitCourierAttempt(f, { messageId: id });
    if (id !== f.messageId) f.state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REPLIED, id);
  }
  assert.equal(f.state.getMessage(f.messageId).state === MESSAGE_STATES.REPLIED, false);
  const deliveriesFor = messageIds => messageIds.flatMap(id => f.state.getCourierDeliveryStatus(id));
  const windowed = [f.messageId, ...ids.slice(-50)];

  const result = status(f.dir, '--db', f.dbPath);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.messages.map(message => message.id), windowed);
  assert.deepEqual(output.courierDeliveries, deliveriesFor(windowed));
  assert.equal(output.courierDeliveries.length, 51);

  const all = status(f.dir, '--db', f.dbPath, '--all');
  assert.equal(all.status, 0, all.stderr);
  const full = JSON.parse(all.stdout);
  assert.deepEqual(full.courierDeliveries, deliveriesFor(ids));
  assert.equal(full.courierDeliveries.length, MESSAGES);
});

test('status refuses a value for --all before opening the store', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-window-flag-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  for (const flags of [['--all=x'], ['--all=true'], ['--all', 'x']]) {
    const result = status(stateDir, ...flags);
    assert.equal(result.status, 1, flags.join(' '));
    assert.match(result.stderr, /--all takes no value/, flags.join(' '));
    assert.equal(result.stdout, '', flags.join(' '));
  }
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test('readiness counts message states and reads topic publications without loading the whole history', t => {
  const states = {
    [MESSAGE_STATES.ACCEPTED]: 3,
    [MESSAGE_STATES.SUBMITTED]: 4,
    [MESSAGE_STATES.REPLY_READY]: 2,
    [MESSAGE_STATES.UNCERTAIN]: 5,
    [MESSAGE_STATES.REPLY_FAILED]: 1,
    [MESSAGE_STATES.REPLY_UNKNOWN]: 2,
    [MESSAGE_STATES.DISPATCHING]: 1,
    [MESSAGE_STATES.REPLYING]: 1,
    [MESSAGE_STATES.REPLIED]: 300
  };
  const { dbPath } = storeWith(t, ({ state, message }) => {
    let index = 0;
    for (const [messageState, count] of Object.entries(states)) {
      for (let made = 0; made < count; made++) message(index++, messageState);
    }
    const noise = count => {
      for (let made = 0; made < count; made++) {
        state.receipt(null, ['binding-readiness', 'agent-message', 'native-ack'][made % 3], { channelId: `noise-${made}` });
      }
    };
    state.transaction(() => {
      noise(1000);
      state.receipt(null, 'topic-publication', { channelId: 'c1', variant: 'first' });
      noise(1000);
      state.receipt(null, 'topic-publication', { channelId: 'c2', variant: 'only' });
      state.receipt(null, 'topic-publication-reconciled', { channelId: 'c3', variant: 'reconciled' });
      noise(1000);
      state.receipt(null, 'topic-publication-reconciled', { channelId: 'c1', variant: 'second' });
      noise(1000);
      state.receipt(null, 'topic-publication', { channelId: 'c3', variant: 'published-after' });
    });
  });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const recordedAt = variant => db.prepare("SELECT created_at FROM receipts WHERE json_extract(detail, '$.variant')=?").get(variant).created_at;
  const c1 = recordedAt('second');
  const c2 = recordedAt('only');
  const c3 = recordedAt('published-after');
  db.close();
  const state = new SurfaceState(dbPath);
  t.after(() => state.close());
  const wholeReads = [];
  for (const name of ['listMessages', 'listReceipts']) {
    state[name] = (...args) => { wholeReads.push(name); return SurfaceState.prototype[name].apply(state, args); };
  }
  const readiness = state.getReadiness();
  assert.deepEqual(
    { pending: readiness.pending, uncertain: readiness.uncertain, unknownDelivery: readiness.unknownDelivery },
    { pending: 9, uncertain: 5, unknownDelivery: 3 }
  );
  assert.deepEqual(readiness.legacyTopicPublications, [
    { channelId: 'c1', variant: 'second', recordedAt: c1 },
    { channelId: 'c2', variant: 'only', recordedAt: c2 },
    { channelId: 'c3', variant: 'published-after', recordedAt: c3 }
  ]);
  assert.deepEqual(wholeReads, []);
});
