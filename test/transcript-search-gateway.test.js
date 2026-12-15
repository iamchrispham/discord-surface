'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { SurfaceState } = require('../src/state');
const { createSurfaceConsumer, DiscordGateway } = require('../src/discord');
const { CodexProvider, dispatchAndObserve } = require('../src/native');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { TranscriptSearch } = require('../dist/native/transcript-search');
const { fixture: courierFixture } = require('./courier-route-fixture');

const ID = '11111111-1111-1111-1111-111111111111';
const CHANNEL = '1000';
const START = Date.parse('2026-01-01');
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-search-gateway-733-'));
  const root = path.join(dir, 'sessions');
  fs.mkdirSync(root);
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  const secretFile = path.join(dir, 'secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=disposable\n', { mode: 0o600 });
  state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile });
  const binding = { channelId: CHANNEL, guildId: 'guild', provider: 'codex', nativeId: ID, workspace: dir, sessionRoot: root };
  state.bind(binding, { intakeCutoff: '100' });
  state.setIntakeBaseline(CHANNEL, '100', 'test');
  state.markIntakeBoundary(CHANNEL, 'ready');
  const logger = [];
  const gateway = simulatedGateway(state, root, logger);
  t.after(async () => {
    await gateway.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, state, root, gateway, secretFile, logger };
}

function simulatedGateway(state, root, logger = []) {
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  client.login = async () => {};
  client.destroy = async () => {};
  client.channels = { fetch: async () => ({
    id: CHANNEL, guildId: 'guild', permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => ({ react: async () => {} }) }
  }) };
  return new DiscordGateway({
    state, client, fetchHistory: async () => [], logger: line => logger.push(line),
    providers: { codex: new CodexProvider({ root, run: async () => assert.fail('submitted work must never redispatch') }) }
  });
}

function seedSubmitted(state, count, { channelId = CHANNEL, nativeId = ID, firstId = 200 } = {}) {
  for (let index = 0; index < count; index++) {
    const id = String(firstId + index);
    seedAccepted(state, id, channelId);
    assert.equal(state.claimDispatch(id).claimed, true);
    const message = state.markSubmitted(id);
    assert.equal(message.state, 'submitted');
    recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId, generation: message.generation });
  }
}

function seedAccepted(state, id, channelId = CHANNEL) {
  assert.equal(state.acceptDiscordMessage({
    id, channelId, guildId: 'guild', authorId: 'operator', content: 'work', attachments: [], isBot: false
  }).accepted, true);
}

function countDirectoryReads(t, root) {
  const reads = { async: 0, sync: 0 };
  const readSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, options) => {
    if (dir === root) reads.sync++;
    return readSync(dir, options);
  });
  const open = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', async dir => {
    if (dir !== root) return open(dir);
    reads.async++;
    return { read: async () => null, close: async () => {} };
  });
  return reads;
}

async function simulateFirstMinute(t) {
  for (let elapsed = 0; elapsed < 60_000; elapsed += 250) {
    t.mock.timers.tick(250);
    await flush();
  }
}

test('60 submitted messages share eight directory reads in their first simulated minute', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { state, root, gateway } = fixture(t);
  seedSubmitted(state, 60);
  const reads = countDirectoryReads(t, root);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await simulateFirstMinute(t);
  assert.deepEqual(reads, { async: 8, sync: 0 });
  assert.equal(state.countMessagesByState().submitted, 60);
});

async function cliReadiness(t, state, all) {
  const chunks = [];
  const argv = process.argv;
  const stdout = t.mock.method(process.stdout, 'write', function (chunk, ...args) {
    if (typeof chunk === 'string' && chunk.startsWith('{')) { chunks.push(chunk); return true; }
    return stdout.mock.original.call(this, chunk, ...args);
  });
  try {
    process.argv = [...argv.slice(0, 2), 'status', '--db', state.dbPath, '--state-dir', path.dirname(state.dbPath), ...(all ? ['--all'] : [])];
    await require('../src/cli').main();
  } finally {
    process.argv = argv;
    stdout.mock.restore();
  }
  return JSON.parse(chunks.join('')).readiness;
}

async function watchReportedTranscript(t, { gateway, state, root }) {
  const file = path.join(root, `${ID}.jsonl`);
  const open = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', async dir => dir === root && !fs.existsSync(file)
    ? { read: async () => null, close: async () => {} }
    : open(dir));
  seedSubmitted(state, 2);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await simulateFirstMinute(t);
  assert.equal(state.getReadiness().missingTranscripts?.length, 1);
  return file;
}

function writeRestoredTranscript(file) {
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: ID } }) + '\n');
}

function failFirstNoteRemoval(t, state) {
  let attempts = 0;
  const prepare = state.db.prepare;
  t.mock.method(state.db, 'prepare', function (sql) {
    if (sql === 'DELETE FROM meta WHERE key=?' && ++attempts === 1) {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    }
    return prepare.call(this, sql);
  });
  return () => attempts;
}

async function waitForNoteRemovalAttempt(attempts) {
  for (let turn = 0; turn < 500 && attempts() === 0; turn++) await flush();
  assert.equal(attempts(), 1);
}

test('a busy store retries removing the restored transcript note at the next event', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture(t);
  const file = await watchReportedTranscript(t, f);
  const attempts = failFirstNoteRemoval(t, f.state);
  writeRestoredTranscript(file);
  t.mock.timers.tick(3_750);
  await waitForNoteRemovalAttempt(attempts);
  assert.equal((await cliReadiness(t, f.state, false)).missingTranscripts?.length, 1);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal((await cliReadiness(t, f.state, false)).missingTranscripts, undefined);
  assert.equal(f.state.countMessagesByState().submitted, 2);
  assert.equal(attempts(), 2);
});

test('Gateway stop retries a busy removal before closing the search owner', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture(t);
  await watchReportedTranscript(t, f);
  const attempts = failFirstNoteRemoval(t, f.state);
  await f.gateway.stop();
  assert.equal((await cliReadiness(t, f.state, true)).missingTranscripts, undefined);
  assert.equal(attempts(), 2);
});

test('a running Gateway restores its note at the next search after another Gateway starts', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture(t);
  await watchReportedTranscript(t, f);
  const [firstNote] = f.state.getReadiness().missingTranscripts;
  const otherState = new SurfaceState(f.state.dbPath);
  const second = simulatedGateway(otherState, f.root);
  try {
    await second.start(f.secretFile);
    assert.equal(f.state.getReadiness().missingTranscripts, undefined);
    t.mock.timers.tick(3_750);
    await flush();
    const [restored] = (await cliReadiness(t, f.state, false)).missingTranscripts ?? [];
    assert.equal(restored?.nativeId, ID);
    assert.equal(restored.since, firstNote.since);
    assert.equal(restored.searches, firstNote.searches + 1);
    assert.equal(restored.submitted, 2);
  } finally {
    await second.stop();
    otherState.close();
  }
});

test('finding a transcript in the same folder clears its note while another reply waits', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture(t);
  const file = await watchReportedTranscript(t, f);
  const [note] = f.state.getReadiness().missingTranscripts;
  const key = `missing-transcript:${JSON.stringify(['codex', ID, note.root])}`;
  writeRestoredTranscript(file);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: {
    type: 'item_completed', item: { phase: 'final_answer', content: [{ type: 'Text', text: '[[discord-surface:200]]\nrestored reply' }] }
  } }) + '\n');
  t.mock.timers.tick(3_750);
  for (let turn = 0; turn < 500 && !f.state.getMessage('200').replyText; turn++) await flush();
  assert.equal(f.state.getMessage('200').replyText, 'restored reply');
  assert.equal(f.state.getMessage('201').state, 'submitted');
  assert.equal(f.state.db.prepare('SELECT value FROM meta WHERE key=?').get(key), undefined);
  assert.equal((await cliReadiness(t, f.state, true)).missingTranscripts, undefined);
});

test('both status modes count pending messages, and disconnect and stop preserve message custody', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { state, root, gateway } = fixture(t);
  seedSubmitted(state, 2);
  const reads = countDirectoryReads(t, root);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await simulateFirstMinute(t);
  gateway.pauseConnection('simulated disconnect');
  await flush();
  for (const all of [false, true]) {
    const status = await cliReadiness(t, state, all);
    assert.equal(status.missingTranscripts?.length, 1);
    const [fact] = status.missingTranscripts;
    assert.deepEqual({ ...fact, action: undefined }, {
      provider: 'codex', nativeId: ID, root, searches: 8, submitted: 2,
      since: new Date(START).toISOString(), nextSearchAt: new Date(START + 63_750).toISOString(), action: undefined
    });
    assert.match(fact.action, /no recover command settles an already-submitted message/);
  }
  assert.deepEqual(reads, { async: 8, sync: 0 });
  await gateway.stop();
  assert.equal(state.getReadiness().missingTranscripts, undefined);
  assert.equal(state.countMessagesByState().submitted, 2);
});

test('both status modes report an unanswered first open at one minute and clear the note on discovery', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { state, root, gateway } = fixture(t);
  const file = path.join(root, `${ID}.jsonl`);
  const firstOpen = Promise.withResolvers();
  const open = fs.promises.opendir;
  let opens = 0;
  t.mock.method(fs.promises, 'opendir', dir => dir === root && ++opens === 1 ? firstOpen.promise : open(dir));

  seedSubmitted(state, 2);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  t.mock.timers.tick(59_999);
  await flush();
  assert.equal(state.getReadiness().missingTranscripts, undefined);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(opens, 1);
  for (const all of [false, true]) {
    const [note] = (await cliReadiness(t, state, all)).missingTranscripts ?? [];
    assert.equal(note?.nativeId, ID);
    assert.equal(note.searches, 1);
    assert.equal(note.submitted, 2);
    assert.equal(note.nextSearchAt, null);
    assert.match(note.action, /^This session's folder is not answering/);
  }
  writeRestoredTranscript(file);
  firstOpen.resolve(await open(root));
  for (let turn = 0; turn < 500 && state.getReadiness().missingTranscripts; turn++) await flush();
  for (const all of [false, true]) {
    assert.equal((await cliReadiness(t, state, all)).missingTranscripts, undefined);
  }
  assert.equal(state.countMessagesByState().submitted, 2);
});

async function beginReportedRetry(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { dir, state, root, gateway } = fixture(t);
  const retry = Promise.withResolvers();
  const miss = { read: async () => null, close: async () => {} };
  const open = fs.promises.opendir;
  let opens = 0;
  let hold = false;
  t.mock.method(fs.promises, 'opendir', async folder => {
    if (folder !== root) return open(folder);
    opens++;
    return hold ? retry.promise : miss;
  });
  seedSubmitted(state, 2);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await simulateFirstMinute(t);
  const [previous] = (await cliReadiness(t, state, false)).missingTranscripts;
  assert.equal(previous.searches, opens);
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  hold = true;
  t.mock.timers.tick(Date.parse(previous.nextSearchAt) - Date.now());
  await flush();
  assert.equal(opens, previous.searches + 1);
  return { dir, state, gateway, retry, previous, miss, schedule, cancel };
}

test('both status modes refresh a reported transcript note after five seconds of an unanswered retry', { timeout: 5000 }, async t => {
  const { state, previous } = await beginReportedRetry(t);
  t.mock.timers.tick(4_999);
  await flush();
  for (const all of [false, true]) {
    assert.deepEqual((await cliReadiness(t, state, all)).missingTranscripts, [previous]);
  }
  t.mock.timers.tick(1);
  await flush();
  for (const all of [false, true]) {
    const [note] = (await cliReadiness(t, state, all)).missingTranscripts;
    assert.match(note.action, /^This session's folder is not answering/);
    assert.equal(note.searches, previous.searches + 1);
    assert.equal(note.nextSearchAt, null);
    assert.equal(note.since, previous.since);
  }
});

for (const end of ['return', 'retirement', 'stop']) {
  test(`the pending transcript note timer is cancelled on ${end}`, { timeout: 5000 }, async t => {
    const { dir, state, gateway, retry, previous, miss, schedule, cancel } = await beginReportedRetry(t);
    const refreshes = () => schedule.mock.calls.filter(call => call.arguments[1] === 5_000);
    assert.equal(refreshes().length, 1);
    const timer = refreshes()[0].result;
    t.mock.timers.tick(2_000);
    await flush();
    for (const all of [false, true]) {
      assert.deepEqual((await cliReadiness(t, state, all)).missingTranscripts, [previous]);
    }
    if (end === 'return') {
      retry.resolve(miss);
    } else if (end === 'retirement') {
      state.db.prepare('UPDATE bindings SET session_root=? WHERE channel_id=?').run(path.join(dir, 'moved'), CHANNEL);
      t.mock.timers.tick(250);
    } else {
      await gateway.stop();
    }
    await flush();
    assert.equal(cancel.mock.calls.filter(call => call.arguments[0] === timer).length, 1);
    t.mock.timers.tick(5_000);
    await flush();
    if (end !== 'return') retry.resolve(miss);
    await flush();
    assert.equal(refreshes().length, 1);
    for (const all of [false, true]) {
      const { missingTranscripts } = await cliReadiness(t, state, all);
      if (end === 'return') {
        const [note] = missingTranscripts;
        assert.match(note.action, /^Restore the original transcript/);
        assert.equal(note.searches, previous.searches + 1);
        assert.ok(Date.parse(note.nextSearchAt) > Date.now());
      } else {
        assert.equal(missingTranscripts, undefined);
        assert.equal(state.db.prepare("SELECT count(*) AS count FROM meta WHERE key GLOB 'missing-transcript:*'").get().count, 0);
      }
    }
  });
}

test('both status modes name the two folders holding the cap, then update and remove the note', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { dir, state, root, gateway } = fixture(t);
  const second = path.join(dir, 'second');
  const third = path.join(dir, 'third');
  const secondId = '22222222-2222-2222-2222-222222222222';
  const thirdId = '33333333-3333-3333-3333-333333333333';
  const file = path.join(third, `${thirdId}.jsonl`);
  fs.mkdirSync(second);
  fs.mkdirSync(third);
  const pending = new Map();
  const calls = [];
  const open = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', dir => {
    if (dir === root || dir === second) {
      if (!pending.has(dir)) return new Promise(resolve => pending.set(dir, resolve));
      return { read: async () => null, close: async () => {} };
    }
    if (dir === third) {
      calls.push(Date.now());
      if (!fs.existsSync(file)) return { read: async () => null, close: async () => {} };
    }
    return open(dir);
  });

  seedSubmitted(state, 2);
  for (const [channelId, nativeId, sessionRoot, firstId] of [['2000', secondId, second, 300], ['3000', thirdId, third, 400]]) {
    state.bind({ channelId, guildId: 'guild', provider: 'codex', nativeId, workspace: dir, sessionRoot }, { intakeCutoff: '100' });
    state.setIntakeBaseline(channelId, '100', 'test');
    state.markIntakeBoundary(channelId, 'ready');
    seedSubmitted(state, 2, { channelId, nativeId, firstId });
  }
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  assert.equal(pending.size, 2);
  assert.deepEqual(calls, []);
  assert.equal(state.getReadiness().missingTranscripts, undefined);
  await simulateFirstMinute(t);

  for (const all of [false, true]) {
    const held = (await cliReadiness(t, state, all)).missingTranscripts?.find(note => note.nativeId === thirdId);
    assert.equal(held?.root, third);
    assert.equal(held.searches, 0);
    assert.equal(held.submitted, 2);
    assert.match(held.action, /^This session's search is paused because two other session folders are not answering/);
    assert.ok(held.action.includes(`${ID} at ${root}`));
    assert.ok(held.action.includes(`${secondId} at ${second}`));
    assert.match(held.action, /reachable from the Gateway host/i);
  }
  const stillHeld = (await cliReadiness(t, state, false)).missingTranscripts.find(note => note.nativeId === thirdId);
  assert.equal(stillHeld.searches, 0);
  assert.equal(stillHeld.nextSearchAt, null);
  assert.deepEqual(calls, []);

  writeRestoredTranscript(path.join(root, `${ID}.jsonl`));
  pending.get(root)(await open(root));
  const hasFirstNote = () => state.getReadiness().missingTranscripts?.some(note => note.nativeId === ID);
  for (let turn = 0; turn < 500 && hasFirstNote(); turn++) await flush();
  assert.equal(hasFirstNote(), false);
  await flush();
  assert.deepEqual(calls, [Date.now()]);
  for (const all of [false, true]) {
    const ordinary = (await cliReadiness(t, state, all)).missingTranscripts.find(note => note.nativeId === thirdId);
    assert.equal(ordinary.searches, 1);
    assert.match(ordinary.action, /^Restore the original transcript/);
  }

  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: thirdId } }) + '\n');
  t.mock.timers.tick(60_000);
  const hasThirdNote = () => state.getReadiness().missingTranscripts?.some(note => note.nativeId === thirdId);
  for (let turn = 0; turn < 500 && hasThirdNote(); turn++) await flush();
  for (const all of [false, true]) {
    assert.equal((await cliReadiness(t, state, all)).missingTranscripts?.some(note => note.nativeId === thirdId) ?? false, false);
  }
});

test('startup retires a saved fact for a now healthy session', { timeout: 5000 }, async t => {
  const { state, root, gateway, secretFile } = fixture(t);
  seedSubmitted(state, 1);
  fs.writeFileSync(path.join(root, `${ID}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: ID } }) + '\n');
  state.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(
    `missing-transcript:${JSON.stringify(['codex', ID, root])}`,
    JSON.stringify({ provider: 'codex', nativeId: ID, root, since: START, searches: 9, nextSearchAt: START + 120_000, heldBack: true })
  );
  const [saved] = state.getReadiness().missingTranscripts;
  assert.match(saved.action, /^A session folder is not answering/);
  await gateway.start(secretFile);
  assert.equal(state.getReadiness().missingTranscripts, undefined);
  assert.equal(state.db.prepare("SELECT count(*) AS count FROM meta WHERE key GLOB 'missing-transcript:*'").get().count, 0);
});

test('moving the binding root clears the old fact and starts an immediate search', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { dir, state, root, gateway } = fixture(t);
  seedSubmitted(state, 1);
  const reads = countDirectoryReads(t, root);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await simulateFirstMinute(t);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(state.getReadiness().missingTranscripts?.length, 1);

  const moved = path.join(dir, 'moved', 'sessions');
  fs.mkdirSync(moved, { recursive: true });
  const file = path.join(moved, `${ID}.jsonl`);
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'session_meta', payload: { id: ID } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
      phase: 'final_answer', content: [{ type: 'Text', text: '[[discord-surface:200]]\nfound at the new root' }]
    } } }),
    ''
  ].join('\n'));
  state.db.prepare('UPDATE bindings SET session_root=? WHERE channel_id=?').run(moved, CHANNEL);
  for (let attempt = 0; attempt < 120 && state.getMessage('200').state === 'submitted'; attempt++) {
    t.mock.timers.tick(250);
    await flush();
  }
  assert.equal(state.getMessage('200').replyText, 'found at the new root');
  assert.equal(state.db.prepare("SELECT count(*) AS count FROM meta WHERE key GLOB 'missing-transcript:*'").get().count, 0);
  assert.deepEqual(reads, { async: 8, sync: 0 });
});

test('a scan settling after store close discards its result without writing', { timeout: 3000 }, async t => {
  const { state, root, gateway, logger } = fixture(t);
  seedSubmitted(state, 1);
  let openRoot;
  const scan = new Promise(resolve => { openRoot = resolve; });
  const open = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', dir => dir === root ? scan : open(dir));
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await gateway.stop();
  state.close();
  let closed = 0;
  let reads = 0;
  openRoot({ read: async () => { reads++; return null; }, close: async () => { closed++; } });
  await flush();
  assert.equal(closed, 1);
  assert.equal(reads, 0);
  assert.equal(logger.some(line => line.includes('missing transcript status')), false);
});

test('a binding change during cursor capture prevents a dispatch to the old root', { timeout: 3000 }, async t => {
  const { dir, state, root } = fixture(t);
  seedAccepted(state, '200');
  let resolveOpen;
  const open = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', target => target === root
    ? new Promise(resolve => { resolveOpen = resolve; })
    : open(target));
  let sends = 0;
  const codex = new CodexProvider({ root, run: async () => { sends++; return { status: 'not_submitted' }; } });
  const dispatch = dispatchAndObserve(state, '200', { codex });
  await flush();
  const moved = path.join(dir, 'moved', 'sessions');
  state.db.prepare('UPDATE bindings SET session_root=? WHERE channel_id=?').run(moved, CHANNEL);
  resolveOpen({ read: async () => null, close: async () => {} });
  assert.equal((await dispatch).status, 'not_submitted');
  assert.equal(sends, 0);
});

function heldSearch() {
  let resolve;
  const calls = [];
  const search = new TranscriptSearch({ find: async (id, root, signal) => {
    calls.push({ id, root, signal });
    return new Promise(complete => { resolve = complete; });
  } });
  return { search, calls, finish: () => resolve(null) };
}

function dispatchFixture(t, kind, search, { recover = false } = {}) {
  const { state, message, route, sessionRoot, sessionFile } = courierFixture(t);
  fs.unlinkSync(sessionFile);
  const sends = [];
  const codex = new CodexProvider({
    root: sessionRoot,
    run: async () => {
      sends.push(state.getMessage(message.id).observerCursor);
      return { status: 'submitted' };
    }
  });
  codex.observe = async () => ({ stopped: true });
  if (!recover) {
    codex.dispatchCourier = async envelope => {
      sends.push(envelope.observerCursor);
      return { status: 'submitted' };
    };
  }
  const options = {
    state,
    providers: { codex },
    courierRoute: kind === 'courier' ? { routeId: route.routeId } : null,
    observeOptions: { transcriptSearch: search },
    sendReply: async () => ({ id: 'reply' }),
    sendTransportReceipt: async () => ({ id: 'receipt' })
  };
  const gateway = recover ? new DiscordGateway({ ...options, client: {
    user: { id: 'bot' }, on() {}, off() {}, async destroy() {}
  } }) : null;
  const consumer = gateway?.consumer || createSurfaceConsumer(options);
  t.after(async () => {
    consumer.abortNativeWork();
    await consumer.waitForNativeWork();
    if (gateway) await gateway.stop();
    else search.close();
  });
  return {
    state, message, sessionRoot, sessionFile, sends, consumer, codex, route, gateway,
    run: () => consumer.processAccepted(message, undefined, { awaitDispatchOutcome: true })
  };
}

for (const kind of ['direct', 'courier']) {
  test(`${kind} dispatch records a restored transcript after an earlier scan missed it`, { timeout: 5000 }, async t => {
    const search = new TranscriptSearch();
    const { state, message, sessionRoot, sessionFile, sends, run } = dispatchFixture(t, kind, search);
    const open = fs.promises.opendir;
    const firstClose = Promise.withResolvers();
    const missedFolder = Promise.withResolvers();
    let opens = 0;
    t.mock.method(fs.promises, 'opendir', async dir => {
      if (dir !== sessionRoot || ++opens !== 1) return open(dir);
      return {
        read: async () => null,
        close: () => {
          missedFolder.resolve();
          return firstClose.promise;
        }
      };
    });
    const watch = search.follow(message.nativeId, sessionRoot);
    await missedFolder.promise;
    writeRestoredTranscript(sessionFile);
    const dispatch = run();
    await flush();
    assert.equal(opens, 1);
    assert.deepEqual(sends, []);
    firstClose.resolve();

    await dispatch;
    const { observerCursor, state: messageState } = state.getMessage(message.id);
    assert.equal(observerCursor?.file, sessionFile);
    assert.equal(observerCursor.offset, fs.statSync(sessionFile).size);
    assert.equal(messageState, 'submitted');
    assert.equal(opens, 2);
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0], observerCursor);
    watch.release();
  });

  test(`${kind} dispatch uses a fresh search even when the earlier scan finds a transcript`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const calls = [];
    const search = new TranscriptSearch({ find: async () => {
      calls.push(Date.now() - START);
      if (calls.length === 1) return first.promise;
      if (calls.length === 2) return second.promise;
      assert.fail('unexpected search');
    } });
    const { state, message, sessionRoot, sessionFile, sends, run } = dispatchFixture(t, kind, search);
    const watch = search.follow(message.nativeId, sessionRoot);
    await flush();
    const dispatch = run();
    writeRestoredTranscript(sessionFile);
    t.mock.timers.tick(2_000);
    first.resolve(sessionFile);
    await watch.firstSearch;
    await flush();
    assert.deepEqual(calls, [0, 2_000]);
    assert.deepEqual(sends, []);
    assert.equal(watch.file, sessionFile);
    const replacement = path.join(sessionRoot, `replacement-${message.nativeId}.jsonl`);
    fs.copyFileSync(sessionFile, replacement);
    fs.appendFileSync(replacement, '\n');
    second.resolve(replacement);
    await dispatch;
    assert.equal(state.getMessage(message.id).observerCursor.file, replacement);
    assert.equal(sends[0].offset, fs.statSync(replacement).size);
    watch.release();
  });

  test(`${kind} dispatch returns to accepted after five seconds and recovery sends once`, { timeout: 3000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
    const first = Promise.withResolvers();
    const reads = [];
    let restoredFile = null;
    const search = new TranscriptSearch({ find: () => {
      reads.push(Date.now() - START);
      return reads.length === 1 ? first.promise : Promise.resolve(restoredFile);
    } });
    const { state, message, sessionRoot, sessionFile, sends, run, gateway } = dispatchFixture(t, kind, search, { recover: true });
    const watch = search.follow(message.nativeId, sessionRoot);
    await flush();
    const schedule = t.mock.method(globalThis, 'setTimeout');
    const cancel = t.mock.method(globalThis, 'clearTimeout');
    const pending = run();
    await flush();
    assert.equal(state.getMessage(message.id).state, 'dispatching');
    t.mock.timers.tick(4_999);
    await flush();
    assert.equal(state.getMessage(message.id).state, 'dispatching');
    t.mock.timers.tick(1);
    await flush();
    assert.equal(state.getMessage(message.id).state, 'accepted');
    assert.equal((await pending).status, 'not_submitted');
    const deadlines = schedule.mock.calls.filter(call => call.arguments[1] === 5_000);
    assert.equal(deadlines.length, 1);
    assert.ok(cancel.mock.calls.some(call => call.arguments[0] === deadlines[0].result));
    assert.equal(state.getMessage(message.id).observerCursor, null);
    assert.equal(state.getCourierAttempt(message.id), null);
    assert.deepEqual(sends, []);
    assert.deepEqual(reads, [0]);
    assert.equal(search.capacity.waiters.size, 0);

    writeRestoredTranscript(sessionFile);
    restoredFile = sessionFile;
    watch.release();
    first.resolve(null);
    await flush();
    assert.deepEqual(sends, []);
    t.mock.timers.tick(1_000);
    await gateway.recoveryHandoff.idle();
    const stored = state.getMessage(message.id);
    assert.equal(stored.state, 'submitted');
    assert.equal(stored.observerCursor.file, sessionFile);
    assert.equal(stored.observerCursor.offset, fs.statSync(sessionFile).size);
    assert.deepEqual(reads, [0, 6_000]);
    assert.deepEqual(sends, [stored.observerCursor]);
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(sends.length, 1);
  });

  test(`${kind} dispatch waits on an unanswered folder without keeping the event loop alive`, { timeout: 5000 }, async t => {
    const { search, calls } = heldSearch();
    const { state, message, sessionRoot, sends, consumer, run } = dispatchFixture(t, kind, search);
    const watch = search.follow(message.nativeId, sessionRoot);
    await flush();
    const activeTimeouts = () => process.getActiveResourcesInfo().filter(type => type === 'Timeout').length;
    const priorTimeouts = activeTimeouts();
    let settled = false;
    const dispatch = run().then(result => {
      settled = true;
      return result;
    });
    await flush();
    assert.equal(settled, false);
    assert.equal(calls.length, 1);
    assert.equal(activeTimeouts(), priorTimeouts);
    assert.equal(state.getMessage(message.id).observerCursor, null);
    assert.equal(state.getCourierAttempt(message.id), null);
    assert.deepEqual(sends, []);
    consumer.abortNativeWork();
    assert.equal((await dispatch).status, 'not_submitted');
    assert.equal(state.getMessage(message.id).state, 'accepted');
    assert.equal(calls[0].signal.aborted, false);
    watch.release();
  });

  test(`${kind} dispatch sends with an empty cursor after one missing search`, { timeout: 3000 }, async t => {
    const { search, calls, finish } = heldSearch();
    const { sends, run } = dispatchFixture(t, kind, search);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
    const pending = run();
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(sends.length, 0);
    finish();
    assert.equal((await pending).status, 'submitted');
    assert.equal(calls.length, 1);
    assert.equal(Date.now(), START);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].file, null);
    assert.equal(sends[0].offset, 0);
  });

  test(`${kind} dispatch preserves a native acknowledgment received during the search`, { timeout: 3000 }, async t => {
    const { search, calls, finish } = heldSearch();
    const { state, message, sends, run } = dispatchFixture(t, kind, search);
    const pending = run();
    await flush();
    assert.equal(calls.length, 1);
    recordNativeAcknowledgment(state, {
      provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation
    });
    finish();
    await pending;
    assert.equal(state.getMessage(message.id).state, 'submitted');
    assert.equal(sends.length, 0);
    assert.equal(state.getCourierAttempt(message.id), null);
  });

  test(`${kind} stop during the search leaves the message unsent`, { timeout: 3000 }, async t => {
    const { search, calls, finish } = heldSearch();
    const { state, message, sends, consumer, run } = dispatchFixture(t, kind, search);
    const pending = run();
    await flush();
    assert.equal(calls.length, 1);
    consumer.abortNativeWork();
    await pending;
    assert.equal(calls[0].signal.aborted, true);
    finish();
    assert.equal(state.getMessage(message.id).state, 'accepted');
    assert.equal(sends.length, 0);
  });
}

test('dispatch spends one five-second budget across the line and its own read', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const first = Promise.withResolvers();
  const late = Promise.withResolvers();
  const reads = [];
  const search = new TranscriptSearch({ find: (_id, _root, signal) => {
    reads.push(signal);
    return reads.length === 1 ? first.promise : late.promise;
  } });
  const { state, message, sessionRoot, sessionFile, sends, run } = dispatchFixture(t, 'direct', search);
  const watch = search.follow(message.nativeId, sessionRoot);
  await flush();
  const pending = run();
  await flush();
  t.mock.timers.tick(2_000);
  watch.release();
  first.resolve(null);
  await flush();
  assert.equal(reads.length, 2);
  t.mock.timers.tick(2_999);
  await flush();
  assert.equal(state.getMessage(message.id).state, 'dispatching');
  t.mock.timers.tick(1);
  assert.equal((await pending).status, 'not_submitted');
  assert.equal(state.getMessage(message.id).state, 'accepted');
  assert.equal(reads[1].aborted, true);
  assert.equal(search.capacity.pending.size, 1);
  writeRestoredTranscript(sessionFile);
  late.resolve(sessionFile);
  await flush();
  assert.equal(search.capacity.pending.size, 0);
  assert.deepEqual(sends, []);
});

test('courier root movement during the search leaves no attempt', { timeout: 3000 }, async t => {
  const { search, calls, finish } = heldSearch();
  const { state, message, sessionRoot, sends, run } = dispatchFixture(t, 'courier', search);
  const pending = run();
  await flush();
  assert.equal(calls.length, 1);
  state.db.prepare('UPDATE bindings SET session_root=? WHERE channel_id=?')
    .run(path.join(sessionRoot, 'moved'), message.channelId);
  finish();
  assert.equal((await pending).status, 'not_submitted');
  assert.equal(state.getCourierAttempt(message.id), null);
  assert.equal(sends.length, 0);
});

for (const { name, change, current, ready } of [
  {
    name: 'authorization',
    change: state => state.setConfig({ guildId: '101' }),
    current: false,
    ready: true
  },
  {
    name: 'readiness',
    change: (state, message) => state.markThreadBoundary(message.deliveryChannelId, 'unavailable', 'permissions lost'),
    current: true,
    ready: false
  }
]) {
  test(`direct dispatch re-checks ${name} after its cursor read`, { timeout: 3000 }, async t => {
    const { search, calls, finish } = heldSearch();
    const { state, message, sends, run } = dispatchFixture(t, 'direct', search);
    const pending = run();
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(state.getMessage(message.id).state, 'dispatching');
    change(state, message);
    const check = state.currentMessageBinding(message);
    assert.equal(check.current, current);
    assert.equal(check.ready, ready);
    finish();
    await pending;
    assert.deepEqual(sends, []);
    assert.equal(state.getMessage(message.id).observerCursor, null);
  });
}

test('courier checks the root again after a cursor write retries', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { search, calls, finish } = heldSearch();
  const { state, message, sessionRoot, sends, run } = dispatchFixture(t, 'courier', search);
  const storeCursor = state.setObserverCursor.bind(state);
  let writes = 0;
  t.mock.method(state, 'setObserverCursor', (...args) => {
    if (++writes === 1) throw new Error('store briefly unavailable');
    const stored = storeCursor(...args);
    queueMicrotask(() => {
      state.db.prepare('UPDATE bindings SET session_root=? WHERE channel_id=?')
        .run(path.join(sessionRoot, 'moved'), message.channelId);
    });
    return stored;
  });
  const pending = run();
  await flush();
  assert.equal(calls.length, 1);
  finish();
  await flush();
  assert.equal(writes, 1);
  t.mock.timers.tick(1000);
  assert.equal((await pending).status, 'not_submitted');
  assert.equal(writes, 2);
  assert.equal(state.getCourierAttempt(message.id), null);
  assert.equal(sends.length, 0);
});

test('Codex checks custody again after a pending cursor write', { timeout: 3000 }, async t => {
  const { search, calls, finish } = heldSearch();
  const { state, message, sessionRoot, sends } = dispatchFixture(t, 'direct', search);
  let stored;
  let assertions = 0;
  const provider = new CodexProvider({
    root: sessionRoot,
    run: async () => { sends.push(message.id); return { status: 'submitted' }; }
  });
  const pending = provider.dispatch(message, {
    transcriptSearch: search,
    onCursor: () => new Promise(resolve => { stored = resolve; }),
    assertCurrent: () => {
      assertions++;
      if (state.getMessage(message.id).state === 'submitted') throw new Error('the message already reached Codex');
    }
  });
  await flush();
  assert.equal(calls.length, 1);
  finish();
  await flush();
  assert.equal(state.claimDispatch(message.id).claimed, true);
  recordNativeAcknowledgment(state, {
    provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation
  });
  stored();
  assert.equal((await pending).status, 'not_submitted');
  assert.equal(assertions, 1);
  assert.deepEqual(sends, []);
});
