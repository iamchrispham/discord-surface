'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SurfaceState, MESSAGE_STATES, DECISION_RECEIPT_KINDS, DECISION_TRANSPORT_OUTCOMES, DECISION_WINNER_SOURCES } = require('../src/state');
const { recordEndedAnswerInTransaction } = require('../dist/state/decision/ended-answer-notice');
const { ACK, createAcknowledgmentDelivery, recordNativeAcknowledgment } = require('../src/acknowledgment');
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

// The owed work is written first, so the newer messages and receipts push it past both limits.
function owedStore(t, writeOwed) {
  let owed;
  const store = storeWith(t, context => {
    owed = writeOwed(context);
    for (let index = 0; index < MESSAGES; index++) context.message(100 + index, MESSAGE_STATES.REPLIED);
    context.state.transaction(() => {
      for (let index = 0; index < 250; index++) context.state.receipt(null, 'binding-readiness', { channelId: CHANNEL, readiness: 'ready' });
    });
  });
  return { ...store, owed };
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

for (const count of [1, 500]) {
  test(`status windows ${count} saved answer endings and status --all keeps them all`, t => {
    const ids = Array.from({ length: count }, (_, index) => String(10000 + count - index));
    const { stateDir } = storeWith(t, ({ state }) => {
      state.transaction(() => {
        ids.forEach((interactionId, index) => recordEndedAnswerInTransaction(state, {
          interactionId, threadId: '102', parentChannelId: CHANNEL, guildId: '100'
        }, 1_765_000_000_000 + index));
      });
    });
    const read = (...flags) => {
      const result = status(stateDir, ...flags);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const recent = read();
    const all = read('--all');
    assert.deepEqual(recent.endedDeletedDecisionAnswers.map(row => row.interactionId),
      ids.slice(-recent.window.receipts.newest));
    assert.deepEqual(all.endedDeletedDecisionAnswers.map(row => row.interactionId), ids);
  });
}

test('status and message status show the held session and notice beyond the receipt window', t => {
  const { stateDir, owed } = owedStore(t, ({ state, message }) => {
    const id = message(0, MESSAGE_STATES.UNCERTAIN);
    assert.equal(state.beginNotSubmittedNotice(id, { uncertain: true }).started, true);
    assert.equal(state.recordNotSubmittedNoticeOutcome(id, 'sent', { uncertain: true, noticeMessageId: '999' }), true);
    const interrupted = message(1, MESSAGE_STATES.UNCERTAIN);
    assert.equal(state.beginNotSubmittedNotice(interrupted, { uncertain: true }).started, true);
    const stale = message(2, MESSAGE_STATES.UNCERTAIN);
    state.db.prepare('UPDATE messages SET generation=generation+1 WHERE discord_id=?').run(stale);
    assert.equal(state.beginNotSubmittedNotice(stale, { uncertain: true }).reason, 'stale-authority');
    const untried = message(3, MESSAGE_STATES.UNCERTAIN);
    return { id, interrupted, stale, untried, nativeId: state.getMessage(id).nativeId };
  });
  const result = status(stateDir);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.receipts.some(row => row.kind === 'uncertain-notice-outcome'), false);
  assert.deepEqual(output.held.map(({ messageId, nativeId, noticeOutcome }) => [messageId, nativeId, noticeOutcome]),
    [[owed.id, owed.nativeId, 'sent'], [owed.interrupted, owed.nativeId, 'unknown'],
      [owed.stale, owed.nativeId, 'stale'], [owed.untried, owed.nativeId, 'not_yet_tried']]);
  const byId = status(stateDir, '--message-id', owed.id);
  assert.equal(byId.status, 0, byId.stderr);
  const { held } = JSON.parse(byId.stdout);
  assert.deepEqual(held, output.held[0]);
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

function windowed(stateDir) {
  const result = status(stateDir);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// outcome, when given, is the drain's latest result for the acknowledgment.
function acknowledged(state, id, outcome = null) {
  const { provider, nativeId, generation } = state.getMessage(id);
  assert.equal(recordNativeAcknowledgment(state, { provider, messageId: id, nativeId, generation }).recorded, true);
  if (outcome) state.receipt(id, ACK.OUTCOME, outcome);
  state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REPLIED, id);
  return id;
}

function presented(state, index) {
  const occurrence = { qid: `qid-${index}`, questionGeneration: 'generation-1', target: 'target-1' };
  state.registerDecisionPresentation({ presentationId: `presentation-${index}`, requestId: `request-${index}`, ...occurrence,
    guildId: '100', channelId: CHANNEL, binding: state.getBinding(CHANNEL), keys: ['approve', 'decline'] });
  state.recordDecisionPresentationOutcome(`presentation-${index}`, DECISION_TRANSPORT_OUTCOMES.SENT, `question-${index}`);
  return occurrence;
}

function clicked(state, index) {
  const occurrence = presented(state, index);
  const interactionId = `interaction-${index}`;
  assert.equal(state.admitDecisionClick({ interactionId, presentationId: `presentation-${index}`, selectedKey: 'approve', actorId: '900',
    guildId: '100', channelId: CHANNEL, messageId: `question-${index}`, binding: state.getBinding(CHANNEL) }).accepted, true);
  return { interactionId, occurrence };
}

function receiptsOfClicks(dbPath, interactionIds) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT id, detail FROM receipts WHERE discord_id IS NULL ORDER BY id').all()
      .filter(row => interactionIds.includes(JSON.parse(row.detail).interactionId)).map(row => row.id);
  } finally { db.close(); }
}

const corruptAttachments = (state, id) => state.db.prepare("UPDATE messages SET attachments='not json' WHERE discord_id=?").run(id);

test('status keeps a failed message whose failure notice is still owed', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) => {
    const [owedNotice, sent, exhausted] = [0, 1, 2].map(index => message(index, MESSAGE_STATES.DISPATCH_FAILED));
    const tryNotice = (id, outcome) => {
      assert.equal(state.beginNotSubmittedNotice(id, { failed: true }).started, true);
      assert.equal(state.recordNotSubmittedNoticeOutcome(id, outcome, { failed: true }), true);
    };
    tryNotice(sent, 'sent');
    for (let attempt = 0; attempt < 5; attempt++) tryNotice(exhausted, 'not_sent');
    assert.deepEqual(state.listOwedFailureNotices().map(message => message.id), [owedNotice]);
    return [owedNotice];
  });
  const output = windowed(stateDir);
  assert.deepEqual(output.messages.map(message => message.id), [...owed, ...storeRows(dbPath).messageIds.slice(-50)]);
  assert.equal(output.window.messages.shown, 51);
});

test('status names the newest 50 failure notices that ended because their binding changed, after they leave the window', t => {
  const { stateDir, dbPath } = owedStore(t, ({ state, message }) => {
    const ended = Array.from({ length: 51 }, (_, index) => message(index, MESSAGE_STATES.DISPATCH_FAILED));
    state.db.prepare('UPDATE messages SET error=? WHERE state=?').run('Codex refused the message', MESSAGE_STATES.DISPATCH_FAILED);
    state.db.prepare('UPDATE bindings SET generation=generation+1 WHERE channel_id=?').run(CHANNEL);
    for (const id of ended) assert.equal(state.beginNotSubmittedNotice(id, { failed: true }).started, false);
    assert.deepEqual(state.listOwedFailureNotices(), []);
    return [];
  });
  const output = windowed(stateDir);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const endedRows = db.prepare("SELECT id, discord_id, created_at FROM receipts WHERE kind='dispatch-failed-notice-outcome' ORDER BY id").all();
  db.close();
  assert.equal(endedRows.length, 51);
  assert.deepEqual(output.messages.map(message => message.id), storeRows(dbPath).messageIds.slice(-50));
  assert.equal(output.receipts.some(receipt => endedRows.some(row => row.id === receipt.id)), false);
  assert.deepEqual(output.endedFailureNotices, endedRows.slice(-50).map(row => ({ messageId: row.discord_id, channelId: CHANNEL,
    error: 'Codex refused the message', reason: 'the binding changed before the notice was posted', endedAt: row.created_at })));
});

test('status keeps a finished message whose acknowledgment is still owed, a scheduled retry included', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) => {
    const ack = (index, outcome) => acknowledged(state, message(index, MESSAGE_STATES.SUBMITTED), outcome);
    const scheduled = ack(0, { outcome: 'unknown', retryAt: Date.now() + 3600000 });
    const due = ack(1, { outcome: 'unknown', retryAt: Date.now() - 1000 });
    const untried = ack(2, null);
    ack(3, { outcome: 'sent' });
    ack(4, { outcome: 'unknown', terminal: true });
    return [scheduled, due, untried];
  });
  const output = windowed(stateDir);
  assert.deepEqual(output.messages.map(message => message.id), [...owed, ...storeRows(dbPath).messageIds.slice(-50)]);
  assert.equal(output.window.messages.shown, 53);
});

test('status keeps every pending decision click, by its receipts and by its message once it has one', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state }) => {
    const admitted = clicked(state, 1).interactionId;
    const returning = clicked(state, 2);
    assert.equal(state.beginDecisionCallback(returning.interactionId).accepted, true);
    assert.equal(state.recordDecisionCallbackOutcome(returning.interactionId, DECISION_TRANSPORT_OUTCOMES.UNKNOWN).accepted, true);
    assert.equal(state.importDecisionWinner(returning.interactionId, { ...returning.occurrence, source: DECISION_WINNER_SOURCES.CURRENT,
      materialized: true, reference: 'answer-2', answer: 'approve' }).accepted, true);
    state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REPLIED, returning.interactionId);
    presented(state, 3);
    assert.deepEqual(state.listDecisionPendingWork().map(click => click.interactionId), [admitted, returning.interactionId]);
    return [admitted, returning.interactionId];
  });
  const { receiptIds, messageIds } = storeRows(dbPath);
  const clickReceipts = receiptsOfClicks(dbPath, owed);
  assert.ok(clickReceipts.length >= 2 && clickReceipts.every(id => id < receiptIds.at(-200)));
  const output = windowed(stateDir);
  assert.deepEqual(output.messages.map(message => message.id), [owed[1], ...messageIds.slice(-50)]);
  assert.deepEqual(output.receipts.map(receipt => receipt.id), [...clickReceipts, ...receiptIds.slice(-200)]);
  assert.deepEqual(output.window.receipts, { newest: 200, shown: 200 + clickReceipts.length, total: receiptIds.length });
});

test('status names unreadable pending decision clicks and prints the other owed work', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) => {
    const { interactionId } = clicked(state, 1);
    state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.selectedKey', 5) WHERE kind=? AND json_extract(detail, '$.interactionId')=?")
      .run(DECISION_RECEIPT_KINDS.CLICK, interactionId);
    assert.throws(() => state.listDecisionPendingWork(), /selectedKey must be/);
    return [acknowledged(state, message(0, MESSAGE_STATES.SUBMITTED))];
  });
  const output = windowed(stateDir);
  assert.deepEqual(output.window.unreadable, [{ read: 'pending decision clicks', error: 'selectedKey must be a non-empty string of at most 128 characters' }]);
  assert.deepEqual(output.messages.map(message => message.id), [...owed, ...storeRows(dbPath).messageIds.slice(-50)]);
});

function assertUnreadableMessage(stateDir, dbPath, { printed, unreadable }) {
  const output = windowed(stateDir);
  assert.deepEqual(output.window.unreadable.map(row => [row.read, row.messageId]), [['message', unreadable]]);
  assert.match(output.window.unreadable[0].error, /^message attachments are invalid/);
  assert.deepEqual(output.messages.map(message => message.id), [...printed, ...storeRows(dbPath).messageIds.slice(-50)]);
}

test('status names an owed failure notice whose message is unreadable and prints the other', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) => {
    const [unreadable, printed] = [0, 1].map(index => message(index, MESSAGE_STATES.DISPATCH_FAILED));
    corruptAttachments(state, unreadable);
    assert.deepEqual(state.listOwedFailureNotices().map(owedMessage => owedMessage.id), [printed]);
    return { printed: [printed], unreadable };
  });
  assertUnreadableMessage(stateDir, dbPath, owed);
});

test('status names an owed acknowledgment whose message is unreadable and prints the other', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) => {
    const [unreadable, printed] = [0, 1].map(index => acknowledged(state, message(index, MESSAGE_STATES.SUBMITTED)));
    corruptAttachments(state, unreadable);
    return { printed: [printed], unreadable };
  });
  assertUnreadableMessage(stateDir, dbPath, owed);
});

test('status --all names an unreadable message and prints every other one', t => {
  let unreadable;
  const { stateDir, dbPath } = storeWith(t, ({ state, message }) => {
    const ids = [0, 1, 2].map(index => message(index, MESSAGE_STATES.REPLIED));
    unreadable = ids[1];
    corruptAttachments(state, unreadable);
  });
  const result = status(stateDir, '--all');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.window.unreadable.map(row => [row.read, row.messageId]), [['message', unreadable]]);
  assert.match(output.window.unreadable[0].error, /^message attachments are invalid/);
  assert.deepEqual(output.messages.map(message => message.id), storeRows(dbPath).messageIds.filter(id => id !== unreadable));
});

test('status in both modes names a message whose content is not text, and one with no id, and prints the rest', t => {
  let ids;
  const { stateDir } = storeWith(t, ({ state, message }) => {
    ids = [0, 1, 2, 3].map(index => message(index, MESSAGE_STATES.REPLIED));
    state.db.prepare("UPDATE messages SET content=X'00' WHERE discord_id=?").run(ids[1]);
    // The store's foreign key check refuses to open over a receipt that names a missing message.
    state.db.prepare('DELETE FROM receipts WHERE discord_id=?').run(ids[2]);
    state.db.prepare('UPDATE messages SET discord_id=NULL WHERE discord_id=?').run(ids[2]);
  });
  for (const flags of [[], ['--all']]) {
    const result = status(stateDir, ...flags);
    assert.equal(result.status, 0, `${flags} ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.window.unreadable.map(row => [row.read, row.messageId]), [['message', ids[1]], ['message', null]], `${flags}`);
    assert.match(output.window.unreadable[0].error, /^message content /, `${flags}`);
    assert.match(output.window.unreadable[1].error, /^message row has no id/, `${flags}`);
    assert.deepEqual(output.messages.map(message => message.id), [ids[0], ids[3]], `${flags}`);
  }
});

test('status in both modes names a courier delivery whose watcher notice is unreadable and prints the rest', t => {
  const f = createFixture(t);
  const other = String(Number(f.messageId) + 1);
  assert.equal(f.state.acceptDiscordMessage({ id: other, guildId: '100', channelId: '2000', authorId: 'agent-bot', isBot: true, attachments: [],
    content: encodeAgentMessage({ ...f.packet, id: `request-${other}` }, TOKEN) }, { ready: true, expectedBinding: f.binding, agentToken: TOKEN }).accepted, true);
  for (const id of [f.messageId, other]) submitCourierAttempt(f, { messageId: id });
  // Two tampered rows: an agent receipt naming another author sends the binding check to the watcher notice, which is malformed.
  f.state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.authorId', 'someone-else') WHERE discord_id=? AND kind='agent-message'")
    .run(f.messageId);
  f.state.receipt(f.messageId, 'watcher-notice', { journal: 'tampered' });
  assert.equal(f.state.getMessage(f.messageId).id, f.messageId);
  assert.throws(() => f.state.getCourierDeliveryStatus(f.messageId), /watcher notice provenance is malformed/);
  const printed = f.state.getCourierDeliveryStatus(other);
  assert.equal(printed.length, 1);
  for (const flags of [[], ['--all']]) {
    const result = status(f.dir, '--db', f.dbPath, ...flags);
    assert.equal(result.status, 0, `${flags} ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.window.unreadable,
      [{ read: 'courier delivery', messageId: f.messageId, error: 'watcher notice provenance is malformed' }], `${flags}`);
    assert.deepEqual(output.messages.map(message => message.id), [f.messageId, other], `${flags}`);
    assert.deepEqual(output.courierDeliveries, printed, `${flags}`);
  }
});

const PAST_SAFE = '9007199254740993';

test('status in both modes names every row holding an integer outside the safe range and prints the rest', t => {
  let ids;
  const { stateDir, dbPath } = storeWith(t, ({ state, message }) => {
    ids = [0, 1, 2].map(index => message(index, MESSAGE_STATES.REPLIED));
    ids.push(message(3, MESSAGE_STATES.DISPATCH_FAILED));
    state.bind({ guildId: '100', channelId: '102', provider: 'claude', nativeId: '11111111-1111-1111-1111-111111111111',
      workspace: path.dirname(state.dbPath), endpoint: '/tmp/status-window-2.sock', conductorId: 'conductor-1', repoKey: 'github.com/test/r1' },
    { intakeCutoff: '100' });
    state.receipt(ids[3], 'dispatch-failed-notice-outcome', { outcome: 'stale', reason: 'the binding changed before the notice was posted' });
    state.receipt(null, 'topic-publication', { channelId: CHANNEL, variant: 'only' });
    state.db.prepare(`INSERT INTO topic_publications(request_id, channel_id, guild_id, provider, native_id, generation,
      desired_readiness, desired_topic, status, created_at, updated_at) VALUES('request-1', ?, '100', 'claude',
      '11111111-1111-1111-1111-111111111110', ${PAST_SAFE}, 'ready', 'topic', 'published', '2026-12-07', '2026-12-07')`).run(CHANNEL);
    state.db.prepare(`UPDATE messages SET generation=${PAST_SAFE} WHERE discord_id=?`).run(ids[1]);
    state.db.prepare(`UPDATE bindings SET generation=${PAST_SAFE} WHERE channel_id='102'`).run();
    state.db.prepare(`UPDATE receipts SET id=${PAST_SAFE} WHERE kind='topic-publication'`).run();
    state.db.prepare(`UPDATE receipts SET detail=json_set(detail, '$.reason', ${PAST_SAFE}) WHERE kind='dispatch-failed-notice-outcome'`).run();
  });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const receiptIds = db.prepare("SELECT id FROM receipts WHERE kind <> 'topic-publication' ORDER BY id").all().map(row => row.id);
  db.close();
  for (const flags of [[], ['--all']]) {
    const result = status(stateDir, ...flags);
    assert.equal(result.status, 0, `${flags} ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.window.unreadable.map(row => [row.read, row.messageId ?? row.id]), [['message', ids[1]], ['receipt', PAST_SAFE],
      ['binding', '102'], ['topic publication', 'request-1'], ['ended failure notice', ids[3]]], `${flags}`);
    assert.match(output.window.unreadable[0].error, /^message holds an integer outside the safe range/, `${flags}`);
    assert.deepEqual(output.window.unreadable.slice(1).map(row => row.error.split(' ').slice(0, 3).join(' ')),
      [`id holds ${PAST_SAFE},`, `generation holds ${PAST_SAFE},`, `generation holds ${PAST_SAFE},`, `reason holds ${PAST_SAFE},`], `${flags}`);
    assert.deepEqual(output.messages.map(message => message.id), [ids[0], ids[2], ids[3]], `${flags}`);
    assert.deepEqual(output.receipts.map(receipt => receipt.id), receiptIds, `${flags}`);
    assert.deepEqual(output.bindings.map(binding => binding.channelId), [CHANNEL], `${flags}`);
    assert.equal(output.readiness.activeBindings, 1, `${flags}`);
    assert.deepEqual([output.readiness.legacyTopicPublications, output.readiness.legacyTopicPublicationCustody, output.endedFailureNotices],
      [[], [], []], `${flags}`);
  }
});

test('status names pending decision clicks whose receipt id is outside the safe range and prints the other owed work', t => {
  let owed;
  const { stateDir } = storeWith(t, ({ state, message }) => {
    const { interactionId } = clicked(state, 1);
    owed = acknowledged(state, message(0, MESSAGE_STATES.SUBMITTED));
    state.db.prepare(`UPDATE receipts SET id=${PAST_SAFE} WHERE kind=? AND json_extract(detail, '$.interactionId')=?`)
      .run(DECISION_RECEIPT_KINDS.CLICK, interactionId);
  });
  const output = windowed(stateDir);
  assert.deepEqual(output.window.unreadable.map(row => [row.read, row.id]), [['pending decision clicks', undefined], ['receipt', PAST_SAFE]]);
  assert.deepEqual(output.messages.map(message => message.id), [owed]);
});

test('status prints the oldest 200 owed messages and says how many it left out', t => {
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) =>
    Array.from({ length: 205 }, (_, index) => acknowledged(state, message(1000 + index, MESSAGE_STATES.SUBMITTED))));
  const { messageIds } = storeRows(dbPath);
  const output = windowed(stateDir);
  assert.deepEqual(output.messages.map(message => message.id), [...owed.slice(0, 200), ...messageIds.slice(-50)]);
  assert.equal(output.window.leftOut, `5 owed messages left out, discord-surface status --all --state-dir='${stateDir}' shows them`);
  const all = status(stateDir, '--all');
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(JSON.parse(all.stdout).messages.map(message => message.id), messageIds);
});

test('status counts an acknowledgment retry as owed only while the drain can still send it', async t => {
  const now = Date.now();
  const { stateDir, dbPath, owed } = owedStore(t, ({ state, message }) => {
    const ack = (index, outcome) => acknowledged(state, message(index, MESSAGE_STATES.SUBMITTED), { outcome: 'unknown', attempt: 1, ...outcome });
    return {
      later: ack(0, { firstAttemptAt: now - 1000, retryAt: now + 30000 }),
      due: ack(1, { firstAttemptAt: now - 1000, retryAt: now - 500 }),
      expired: ack(2, { firstAttemptAt: now - 120000, retryAt: now - 60000 })
    };
  });
  const output = windowed(stateDir);
  assert.deepEqual(output.messages.map(message => message.id), [owed.later, owed.due, ...storeRows(dbPath).messageIds.slice(-50)]);

  const state = new SurfaceState(dbPath);
  t.after(() => state.close());
  const sent = [];
  const deliver = createAcknowledgmentDelivery({ state, send: async message => { sent.push(message.id); return { targetMessageId: message.id }; } });
  await deliver(owed.due);
  await deliver(owed.expired);
  assert.deepEqual(sent, [owed.due]);
  const latest = state.db.prepare('SELECT detail FROM receipts WHERE discord_id=? AND kind=? ORDER BY id DESC LIMIT 1').get(owed.expired, ACK.OUTCOME);
  assert.equal(JSON.parse(latest.detail).reason, 'retry window expired');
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
