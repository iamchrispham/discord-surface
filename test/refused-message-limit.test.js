'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { stageLiveRefusedMessage } = require('../src/state/thread-enrollment/refused-messages');

const THREAD = '2000';
const MINUTE = 60_000;
const shortText = 'fresh work';

function event(id, channelId, content = shortText) {
  return { id: String(id), channelId, guildId: 'guild', authorId: 'operator', content, isBot: false, attachments: [] };
}

function stage(state, threadId, id, generation = 1, content) {
  return state.transaction(() => stageLiveRefusedMessage(state, { threadId }, { generation }, event(id, threadId, content)));
}

function fill(state, threadId, count, start = 101) {
  for (let id = start; id < start + count; id++) assert.equal(stage(state, threadId, id), null);
}

function saved(state, threadId = '') {
  const prefix = `thread-refusal-message:${threadId ? `${threadId}:` : ''}`;
  return state.db.prepare('SELECT key, value FROM meta WHERE key GLOB ? ORDER BY key').all(`${prefix}*`);
}

function enroll(f, threadId) {
  const binding = f.state.getBinding('1000');
  f.state.enrollThread({ threadId, parentChannelId: '1000', guildId: 'guild', adoptionCutoff: '100' }, binding);
  f.state.setThreadBaseline(threadId, '100', binding);
  f.state.markThreadBoundary(threadId, 'unavailable', 'locked', null, null, binding, undefined, undefined,
    f.state.getThreadEnrollment(threadId), 'locked');
  f.channels.set(threadId, { ...f.channels.get(THREAD), id: threadId, locked: true });
  f.history.set(threadId, []);
}

function rejections(state, id) {
  return state.db.prepare("SELECT detail FROM receipts WHERE kind='intake-rejected' AND json_extract(detail, '$.discordId')=? ORDER BY id")
    .all(String(id)).map(row => JSON.parse(row.detail));
}

async function startRefused(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  const f = fixture(t, { refusalTick: () => Date.now() });
  f.enableDelivery();
  f.gateway.historyPageLimit = 100;
  f.fail({ kind: 'history', id: THREAD, error: Object.assign(new Error('Missing access'), { status: 403, code: 50001 }) });
  await f.gateway.start(f.secret);
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  return f;
}

async function live(f, threadId, ...ids) {
  const channel = f.channels.get(threadId);
  channel.locked = true;
  try {
    for (const id of ids) f.gateway.boundMessage(f.message(String(id), threadId));
    await Promise.all([...f.gateway.inFlight]);
  } finally { channel.locked = false; }
}

async function returnThread(t, f) {
  f.fail(null);
  t.mock.timers.tick(MINUTE);
  await Promise.all([...f.gateway.inFlight]);
  await f.gateway.consumer.waitForNativeWork();
}

async function measureSql(t, operation) {
  const counts = { statements: 0, rowsRead: 0 };
  const { prepare, exec } = DatabaseSync.prototype;
  const prepared = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql);
    for (const method of ['get', 'all', 'run']) {
      const execute = statement[method];
      statement[method] = (...args) => {
        counts.statements += 1;
        const result = execute.apply(statement, args);
        if (method === 'get' && result !== undefined) counts.rowsRead += 1;
        if (method === 'all') counts.rowsRead += result.length;
        return result;
      };
    }
    return statement;
  });
  const executed = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    counts.statements += sql.split(';').filter(statement => statement.trim()).length;
    return exec.call(this, sql);
  });
  try {
    return { value: await operation(), counts };
  } finally {
    prepared.mock.restore();
    executed.mock.restore();
  }
}

test('a thread shares one cap across generations and a duplicate keeps its original copy', t => {
  const { state } = fixture(t);
  fill(state, THREAD, 999);
  assert.equal(stage(state, THREAD, 1100, 2), null);
  assert.equal(stage(state, THREAD, 101, 1, 'different'), null);
  assert.equal(stage(state, THREAD, 1101, 2), 'thread');
  assert.equal(stage(state, THREAD, 1102, 2, '\\'.repeat(10_000)), 'thread');
  const rows = saved(state, THREAD);
  assert.equal(rows.length, 1000);
  assert.equal(JSON.parse(rows.find(row => row.key.endsWith(':101')).value).content, shortText);
  assert.equal(stage(state, `${THREAD}1`, 1101), null);
});

test('live intake serializes arrivals at the thread cap and logs the first refusal once', async t => {
  const f = await startRefused(t);
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  fill(f.state, THREAD, 999);
  await live(f, THREAD, 1100, 1101, 1102, 1100);
  assert.equal(saved(f.state, THREAD).length, 1000);
  assert.deepEqual([1100, 1101, 1102].map(id => rejections(f.state, id).map(row => row.refusedMessageLimit)),
    [[undefined, undefined], ['thread'], ['thread']]);
  assert.equal(logs.filter(line => line.includes('limit for kept messages')).length, 1);
  await f.reopen();
  f.gateway.logger = line => logs.push(line);
  await f.gateway.start(f.secret);
  assert.equal(f.state.getReadiness().keptRefusedMessages.total, 1000);
  await live(f, THREAD, 1103);
  assert.deepEqual(rejections(f.state, 1103).map(row => row.refusedMessageLimit), ['thread']);
  assert.equal(logs.filter(line => line.includes('limit for kept messages')).length, 1);
});

test('an earlier refusal cannot suppress the log when a later refusal is idle with kept rows', async t => {
  const f = await startRefused(t);
  const logs = [];
  f.gateway.logger = line => logs.push(line);
  for (let i = 0; i < 5; i++) fill(f.state, String(2100 + i), 1000, 10000 + i * 1000);
  await live(f, THREAD, 1101);
  assert.deepEqual(rejections(f.state, 1101).map(row => row.refusedMessageLimit), ['store']);
  f.history.get(THREAD).push(f.message('1101', THREAD));
  await returnThread(t, f);
  assert.equal(f.boundary(THREAD).state, 'ready');

  const binding = f.state.getBinding('1000');
  f.state.markThreadBoundary(THREAD, 'unavailable', 'locked', null, null, binding, undefined, undefined,
    f.state.getThreadEnrollment(THREAD), 'locked');
  assert.equal(f.boundary(THREAD).state, 'unavailable');
  f.state.db.prepare('DELETE FROM meta WHERE key=?').run('thread-refusal-message:2100:1:10000');
  assert.equal(stage(f.state, THREAD, 1102), null);
  f.state.markThreadBoundary(THREAD, 'gap', 'Thread history recovery bound reached');
  assert.equal(f.state.reconcileRefusedThread(THREAD, binding).state, 'pending');
  assert.equal(f.state.db.prepare('SELECT 1 FROM meta WHERE key=?').get(`thread-access-refused:${THREAD}`), undefined);

  for (const id of ['1103', '1104']) f.gateway.boundMessage(f.message(id, THREAD));
  await Promise.all([...f.gateway.inFlight]);
  assert.deepEqual([1103, 1104].map(id => rejections(f.state, id).map(row => row.refusedMessageLimit)), [['store'], ['store']]);
  assert.equal(logs.filter(line => line.includes('limit for kept messages')).length, 2);
});

test('a full store rejects a sixth thread, then deletion frees room', async t => {
  const f = await startRefused(t);
  for (let i = 0; i < 5; i++) {
    const threadId = String(2100 + i);
    enroll(f, threadId);
    fill(f.state, threadId, 1000, 10000 + i * 1000);
  }
  assert.equal(saved(f.state).length, 5000);
  await live(f, THREAD, 1101);
  assert.deepEqual(rejections(f.state, 1101).map(row => row.refusedMessageLimit), ['store']);
  assert.equal(saved(f.state).length, 5000);
  f.state.retireDeletedThread('2100');
  await live(f, THREAD, 1102);
  assert.deepEqual(rejections(f.state, 1102).map(row => row.refusedMessageLimit), [undefined]);
  assert.equal(saved(f.state).length, 4001);
});

test('a failed count rolls back intake and leaves room for a retry', t => {
  const f = fixture(t);
  enroll(f, THREAD);
  fill(f.state, THREAD, 999);
  const prepare = f.state.db.prepare;
  const fault = t.mock.method(f.state.db, 'prepare', function (sql) {
    if (sql.includes('AS thread FROM meta')) throw new Error('fixture count failed');
    return prepare.call(this, sql);
  });
  assert.throws(() => f.state.acceptDiscordMessage(event(1100, THREAD)), /fixture count failed/);
  fault.mock.restore();
  assert.equal(saved(f.state, THREAD).length, 999);
  assert.equal(f.boundary(THREAD).lastSeenId, '100');
  assert.deepEqual(rejections(f.state, 1100), []);
  f.state.acceptDiscordMessage(event(1100, THREAD));
  assert.equal(saved(f.state, THREAD).length, 1000);
});

test('an arrival queued during a return can use the freed store slot', async t => {
  const f = await startRefused(t);
  fill(f.state, THREAD, 1);
  for (let i = 0; i < 5; i++) fill(f.state, String(2100 + i), i === 4 ? 999 : 1000, 10000 + i * 1000);
  const nextThread = '2200';
  enroll(f, nextThread);
  assert.equal(saved(f.state).length, 5000);
  const finish = f.state.finishRefusedMessages;
  let queued = false;
  t.mock.method(f.state, 'finishRefusedMessages', function (threadId, ...args) {
    if (threadId === THREAD && !queued) {
      queued = true;
      f.gateway.boundMessage(f.message('1101', nextThread));
    }
    return finish.call(this, threadId, ...args);
  });
  await returnThread(t, f);
  await Promise.all([...f.gateway.inFlight]);
  assert.equal(queued, true);
  assert.equal(saved(f.state, THREAD).length, 0);
  assert.equal(saved(f.state, nextThread).length, 1);
  assert.equal(saved(f.state).length, 5000);
});

test('return delivers later history and kept copies in order, leaving a deleted overflow receipt', async t => {
  const f = await startRefused(t);
  fill(f.state, THREAD, 1000);
  await live(f, THREAD, 1101, 1102, 1103);
  f.history.get(THREAD).push(...[1100, 1101, 1103].map(id => f.message(String(id), THREAD)));
  await returnThread(t, f);
  assert.equal(f.boundary(THREAD).state, 'ready');
  assert.deepEqual(f.dispatched.map(message => Number(message.id)), [...Array.from({ length: 1001 }, (_, i) => i + 101), 1103]);
  assert.equal(f.state.getMessage('1102'), null);
  assert.deepEqual(rejections(f.state, 1102).map(row => row.refusedMessageLimit), ['thread']);
  assert.equal(saved(f.state).length, 0);
});

test('a full history read still ends in GAP and preserves the later receipt for manual recovery', async t => {
  const f = await startRefused(t);
  fill(f.state, THREAD, 1000);
  await live(f, THREAD, 1101);
  f.history.get(THREAD).push(...Array.from({ length: 1001 }, (_, i) => f.message(String(i + 101), THREAD)));
  await returnThread(t, f);
  assert.equal(f.boundary(THREAD).state, 'gap');
  assert.equal(f.cursor(THREAD), '1100');
  assert.equal(f.state.getMessage('1101'), null);
  assert.deepEqual(rejections(f.state, 1101).map(row => row.refusedMessageLimit), ['thread']);
  assert.equal(f.dispatched.length, 0);
  assert.equal(saved(f.state).length, 0);
});

test('plain status and status --all show the same store and per-thread counts', async t => {
  const { state } = fixture(t);
  stage(state, THREAD, 101);
  stage(state, THREAD, 102, 2);
  stage(state, '20001', 103);
  const { main } = require('../src/cli');
  const original = process.stdout.write;
  const output = [];
  t.mock.method(process.stdout, 'write', function (chunk, ...args) {
    if (typeof chunk === 'string' && chunk.startsWith('{\n')) { output.push(JSON.parse(chunk)); return true; }
    return original.call(this, chunk, ...args);
  });
  const argv = process.argv;
  try {
    for (const options of [[], ['--all']]) {
      process.argv = [process.execPath, 'src/cli.js', 'status', '--state-dir', path.dirname(state.dbPath), '--db', state.dbPath, ...options];
      await main();
    }
  } finally { process.argv = argv; }
  const expected = { threads: [{ threadId: THREAD, count: 2 }, { threadId: '20001', count: 1 }], total: 3,
    limits: { thread: 1000, store: 5000 } };
  assert.deepEqual(output.map(status => status.readiness.keptRefusedMessages), [expected, expected]);
});

test('short refused copies fit the size and SQL work budgets at 5000 rows', async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) {
    const threadId = String(2100 + i);
    enroll(f, threadId);
    const firstId = 10000 + i * 1000;
    for (let id = firstId; id < firstId + 1000; id++) {
      f.state.acceptDiscordMessage(event(id, threadId), { ready: false });
    }
  }
  enroll(f, THREAD);
  const intake = await measureSql(t, () => f.state.acceptDiscordMessage(event(1101, THREAD), { ready: false }));
  const startup = await measureSql(t, async () => {
    await f.reopen();
    await f.gateway.start(f.secret);
  });
  const bytes = ['', '-wal'].reduce((total, suffix) => total + (fs.statSync(f.state.dbPath + suffix, { throwIfNoEntry: false })?.size ?? 0), 0);
  assert.equal(intake.value.logRefusedMessageLimit, 'store');
  assert.equal(saved(f.state).length, 5000);
  assert.equal(f.state.db.prepare("SELECT COUNT(*) AS count FROM receipts WHERE kind='intake-rejected'").get().count, 5001);
  assert.ok(bytes <= 4 * 1024 * 1024, `${bytes} bytes`);
  const threadIntake = await measureSql(t, () => f.state.acceptDiscordMessage(event(1101, '2100'), { ready: false }));
  assert.equal(threadIntake.value.logRefusedMessageLimit, 'thread');
  assert.equal(saved(f.state, '2100').length, 1000);
  assert.equal(saved(f.state).length, 5000);
  t.diagnostic(JSON.stringify({ bytes, storeIntake: intake.counts, threadIntake: threadIntake.counts, reopenAndStart: startup.counts }));
  for (const { counts } of [intake, threadIntake]) {
    assert.ok(counts.statements <= 26, `${counts.statements} statements for one intake`);
    assert.ok(counts.rowsRead <= 14, `${counts.rowsRead} rows returned for one intake`);
  }
  assert.ok(startup.counts.statements <= 158, `${startup.counts.statements} statements for reopen and start`);
  assert.ok(startup.counts.rowsRead <= 309, `${startup.counts.rowsRead} rows returned for reopen and start`);
});
