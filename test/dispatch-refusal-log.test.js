'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DatabaseSync } = require('node:sqlite');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider } = require('../src/native');
const { MESSAGE_STATES, StaleGenerationError, StateCorruptError } = require('../src/state');
const { CODEX_ID, fixture } = require('./surface-fixtures');
const { consumerFor, fixture: courierFixture, humanMessage } = require('./courier-route-fixture');

// The driver's own error for a write no retry can clear, as a store whose schema lags the code raises it.
function missingColumnError() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (a INTEGER); UPDATE t SET b = 1');
  } catch (error) {
    return error;
  } finally {
    db.close();
  }
  throw new Error('the update of a missing column did not fail');
}

const busyError = () => Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });

async function pause(ms = 5) {
  const end = performance.now() + ms;
  while (performance.now() < end) await new Promise(resolve => setImmediate(resolve));
}

async function advanceUntil(t, predicate, label, limitMs = 10_000) {
  const deadline = performance.now() + limitMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    t.mock.timers.tick(1000);
    await pause();
  }
}

function failFor(state, method, messageId, failure) {
  const original = state[method];
  const calls = [];
  state[method] = function (id, ...rest) {
    if (id !== messageId) return original.call(this, id, ...rest);
    calls.push(id);
    const thrown = typeof failure === 'function' ? failure(calls.length) : failure;
    if (thrown) throw thrown;
    return original.call(this, id, ...rest);
  };
  return calls;
}

const naming = (lines, messageId, error) =>
  lines.filter(line => new RegExp(`\\b${messageId}\\b`).test(line) && line.includes(error.message));

function codexGateway(t, run, toProvider = message => message) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { dir, state } = fixture();
  const root = path.join(dir, '.codex', 'sessions');
  fs.mkdirSync(root, { recursive: true });
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.markIntakeBoundary('channel-codex', 'ready');
  const channel = { id: 'channel-codex', guildId: 'guild-1', async send() { return { id: 'sent' }; } };
  const client = { user: { id: 'bot-1' }, channels: { fetch: async () => channel }, on() {}, off() {}, async destroy() {} };
  const provider = new CodexProvider({ command: path.join(dir, 'codex'), root, run: async () => run() });
  const lines = [];
  const gateway = new DiscordGateway({
    state,
    client,
    logger: line => lines.push(line),
    providers: { codex: { dispatch: (message, options) => provider.dispatch(toProvider(message), options), observe: async () => ({ text: 'answer' }) } }
  });
  gateway.ready = true;
  t.after(async () => {
    t.mock.timers.reset();
    await gateway.stop().catch(() => {});
    try { state.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const live = id => ({ id, guildId: 'guild-1', channelId: 'channel-codex', content: `message ${id}`, author: { id: 'operator-1', bot: false }, channel, react: async () => {} });
  return { state, gateway, lines, live };
}

const submitted = () => ({ status: 'submitted' });
const noAnswer = () => ({ status: 'not_submitted', error: new Error('Codex app server did not reply'), noAnswer: true });
const refusedByCodex = () => ({ status: 'not_submitted', error: new Error('Codex refused the queue request'), refused: true });
const uncertain = () => ({ status: 'uncertain', error: new Error('Codex app server closed before replying') });

const CODEX_CASES = [
  ['claimDispatch', submitted],
  ['setObserverCursor', submitted],
  ['markSubmitted', submitted],
  ['markNotSubmitted', noAnswer],
  ['markDispatchFailed', refusedByCodex],
  ['markUncertain', uncertain]
];

const COURIER_CASES = [
  ['its cursor is stored', 'setObserverCursor', 1],
  ['the attempt is begun', 'beginCourierAttempt', 1],
  ['the attempt is authorized before the courier gets it', 'authorizeCourierAttempt', 1],
  ['the attempt is checked after the courier answers', 'authorizeCourierAttempt', 2],
  ['the courier outcome is recorded', 'recordCourierOutcome', 1]
];

function sourceBetween(file, from, to) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${file} no longer has ${from}`);
  return source.slice(start, end);
}

const calledOn = (text, pattern) => new Set([...text.matchAll(pattern)].map(match => match[1]));

test('a refusal case exists for every store write a Codex dispatch or a courier attempt makes', () => {
  const dispatchWrites = calledOn(sourceBetween('native.ts', 'export async function dispatchAndObserve(', 'function untilStored'),
    /\bstate\.(?!getMessage\()(\w+)\(/g);
  assert.deepEqual(dispatchWrites, new Set(CODEX_CASES.map(([write]) => write)));
  const courierWrites = calledOn(sourceBetween('discord/surface-consumer.js', 'async function dispatchAtCourierBoundary(', 'function processAccepted('),
    /\bstate\.(?!currentMessageBinding\(|getCourierAttempt\b|hasRetiredCourierAttempt\()(\w+)\(/g);
  const courierCased = new Set(COURIER_CASES.map(([, method]) => method));
  assert.deepEqual([...courierWrites].filter(write => !courierCased.has(write)), []);
  assert.ok(courierWrites.size >= 3);
});

for (const [write, run] of CODEX_CASES) {
  test(`a Codex dispatch whose ${write} write is refused for good logs one line naming the message and the error`, async t => {
    const h = codexGateway(t, run);
    const failure = missingColumnError();
    const calls = failFor(h.state, write, '200', failure);
    await h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
    await pause(20);
    assert.deepEqual(calls, ['200']);
    assert.equal(naming(h.lines, '200', failure).length, 1, `log lines: ${JSON.stringify(h.lines)}`);
  });
}

test('a message the Codex provider refuses on its own logs no store refusal', async t => {
  const h = codexGateway(t, submitted, message => ({ ...message, nativeId: 'not-a-uuid' }));
  await h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await pause(20);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.deepEqual(h.lines.filter(line => /\b200\b/.test(line) && line.includes('must be an exact UUID')), []);
});

test('a refused write whose message reads only once still logs its line', async t => {
  const h = codexGateway(t, submitted);
  const failure = new StateCorruptError();
  let reads = 0;
  Object.defineProperty(failure, 'message', {
    get() {
      reads += 1;
      if (reads > 1) throw new Error('message read twice');
      return 'message row is corrupt';
    }
  });
  failFor(h.state, 'markSubmitted', '200', failure);
  await h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await pause(20);
  assert.deepEqual(h.lines.filter(line => /\b200\b/.test(line)), ['dispatch of message 200 ended on a store refusal: message row is corrupt']);
});

test('a refused claim logs its line even when the read that reports it fails too', async t => {
  const h = codexGateway(t, submitted);
  const claimFailure = missingColumnError();
  let claimRefused = false;
  failFor(h.state, 'claimDispatch', '200', () => { claimRefused = true; return claimFailure; });
  const reads = failFor(h.state, 'getMessage', '200', () => claimRefused ? new StateCorruptError('message row is corrupt') : null);
  await h.gateway.consumer.handleMessage(h.live('200')).catch(() => {});
  await pause(20);
  assert.ok(reads.length > 0);
  assert.equal(naming(h.lines, '200', claimFailure).length, 1, `log lines: ${JSON.stringify(h.lines)}`);
});

test('a reply the store refuses after the dispatch was submitted logs no dispatch refusal', async t => {
  const h = codexGateway(t, submitted);
  const failure = new StaleGenerationError('the binding moved on');
  h.state.recordNativeReply = () => { throw failure; };
  const result = await h.gateway.consumer.handleMessage(h.live('200'));
  assert.equal(result.status, 'stale-reply');
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(naming(h.lines, '200', failure), []);
});

test('a Codex dispatch stopped while a failing write is tried again logs no refusal', async t => {
  const h = codexGateway(t, submitted);
  const failure = busyError();
  const calls = failFor(h.state, 'markSubmitted', '200', failure);
  const controller = new AbortController();
  let ended = false;
  h.gateway.consumer.handleMessage(h.live('200'), controller.signal).catch(() => {}).finally(() => { ended = true; });
  await advanceUntil(t, () => calls.length > 1, 'the write to be tried again');
  controller.abort();
  await advanceUntil(t, () => ended, 'the run to end');
  assert.deepEqual(naming(h.lines, '200', failure), []);
});

for (const [site, method, nth] of COURIER_CASES) {
  test(`a courier attempt whose write is refused for good as ${site} logs one line naming the message and the error`, async t => {
    const f = courierFixture(t, { includeInitialAgent: false });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    humanMessage(f, '9010', 'first');
    const failure = missingColumnError();
    const calls = failFor(f.state, method, '9010', call => call === nth ? failure : null);
    const lines = [];
    await consumerFor(f, { observeOptions: { logger: line => lines.push(line) } }).processAccepted(f.state.getMessage('9010')).catch(() => {});
    assert.equal(calls.length, nth);
    assert.equal(naming(lines, '9010', failure).length, 1, `log lines: ${JSON.stringify(lines)}`);
  });
}

test('a courier attempt refused twice in one dispatch logs one line, naming the refusal it ended on', async t => {
  const f = courierFixture(t, { includeInitialAgent: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  humanMessage(f, '9010', 'first');
  const begin = missingColumnError();
  const outcome = new Error('no such column: held_reason');
  Object.assign(outcome, { code: begin.code, errcode: begin.errcode });
  failFor(f.state, 'beginCourierAttempt', '9010', begin);
  failFor(f.state, 'markNotSubmitted', '9010', outcome);
  const lines = [];
  await assert.rejects(consumerFor(f, { observeOptions: { logger: line => lines.push(line) } }).processAccepted(f.state.getMessage('9010')), outcome);
  assert.equal(lines.filter(line => /\b9010\b/.test(line)).length, 1, `log lines: ${JSON.stringify(lines)}`);
  assert.equal(naming(lines, '9010', outcome).length, 1);
});
