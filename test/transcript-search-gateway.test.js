'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { SurfaceState } = require('../src/state');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider, dispatchAndObserve } = require('../src/native');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');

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
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  client.login = async () => {};
  client.destroy = async () => {};
  client.channels = { fetch: async () => ({
    id: CHANNEL, guildId: 'guild', permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => ({ react: async () => {} }) }
  }) };
  const logger = [];
  const gateway = new DiscordGateway({
    state, client, fetchHistory: async () => [], logger: line => logger.push(line),
    providers: { codex: new CodexProvider({ root, run: async () => assert.fail('submitted work must never redispatch') }) }
  });
  t.after(async () => {
    await gateway.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, state, root, gateway, secretFile, logger };
}

function seedSubmitted(state, count) {
  for (let index = 0; index < count; index++) {
    const id = String(200 + index);
    seedAccepted(state, id);
    assert.equal(state.claimDispatch(id).claimed, true);
    const message = state.markSubmitted(id);
    assert.equal(message.state, 'submitted');
    recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: ID, generation: message.generation });
  }
}

function seedAccepted(state, id) {
  assert.equal(state.acceptDiscordMessage({
    id, channelId: CHANNEL, guildId: 'guild', authorId: 'operator', content: 'work', attachments: [], isBot: false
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

test('both status modes count pending messages, and disconnect and stop preserve message custody', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const { state, root, gateway } = fixture(t);
  seedSubmitted(state, 2);
  const reads = countDirectoryReads(t, root);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await flush();
  await simulateFirstMinute(t);
  assert.equal(state.getReadiness().missingTranscripts, undefined);
  t.mock.timers.tick(1);
  await flush();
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

test('startup retires a saved fact for a now healthy session', { timeout: 5000 }, async t => {
  const { state, root, gateway, secretFile } = fixture(t);
  seedSubmitted(state, 1);
  fs.writeFileSync(path.join(root, `${ID}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: ID } }) + '\n');
  state.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)').run(
    `missing-transcript:${JSON.stringify(['codex', ID, root])}`,
    JSON.stringify({ provider: 'codex', nativeId: ID, root, since: START, searches: 9, nextSearchAt: START + 120_000 })
  );
  assert.equal(state.getReadiness().missingTranscripts?.length, 1);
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
