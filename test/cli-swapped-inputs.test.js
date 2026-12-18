const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { agentSend, boardRefresh, nativeReply } = require('../src/cli');
const { courierInput } = require('../src/courier-input');
const { readDecisionRequest } = require('../src/decision-present');
const { readSecret } = require('../src/discord');
const { runDirectPost } = require('../src/direct-post');
const { readRegularFile } = require('../src/direct-post-file');
const { validateClaudeSessionIdentity } = require('../src/native');
const { MESSAGE_STATES, fixture: nativeFixture, submitted } = require('./native-reply-file-fixture');
const { CLAUDE, agentFixture, fixture: directPostFixture, fetchRecorder, withFifoSwap } = require('./direct-post-fixture');
const { NATIVE_ID, fixture: boardFixture } = require('./board-refresh-fixture');
const { createCourierFixture, persistedSubmittedAttempt, snapshotAllTables } = require('./courier-input-fixture');
const { fifoSwapEnvironment, startFifoProbe } = require('./helpers/store-fifo-swap.cjs');

const NOT_REGULAR = [['directory', file => fs.mkdirSync(file, { mode: 0o700 })], ['device', file => fs.symlinkSync('/dev/null', file)]];

// Runs action while the first fs[method] call on file replaces it with plant(file) after the call returns.
async function withSwapAfter(file, method, plant, action) {
  const original = fs[method];
  let swapped = false;
  fs[method] = function swapping(target, ...rest) {
    const result = original.call(this, target, ...rest);
    if (!swapped && path.resolve(String(target)) === file) {
      swapped = true;
      fs.unlinkSync(file);
      plant(file);
    }
    return result;
  };
  try {
    await action();
  } finally {
    fs[method] = original;
  }
  assert.equal(swapped, true, `fs.${method} never reached ${file}`);
}

function scratchDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('native-reply refuses a text file swapped for a FIFO after its check without waiting for a writer', async t => {
  const f = nativeFixture(t, 'codex');
  const id = '621401';
  submitted(f, id);
  const textFile = path.join(f.dir, 'answer.txt');
  fs.writeFileSync(textFile, 'answer before the swap');
  const args = { 'state-dir': f.dir, provider: 'codex', 'message-id': id, 'native-id': f.nativeId, generation: '1', 'text-file': textFile };
  await withFifoSwap(textFile, 'statSync', () => assert.throws(() => nativeReply(args), /text file must be a regular file/));
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.SUBMITTED);
});

test('agent-send refuses a target file swapped for a FIFO after its check without waiting for a writer', async t => {
  const f = agentFixture(t);
  const targetFile = path.join(f.dir, 'target.json');
  fs.writeFileSync(targetFile, '{}');
  const args = { 'state-dir': f.dir, provider: 'codex', 'channel-id': '101', 'target-file': targetFile };
  await withFifoSwap(targetFile, 'statSync', () => assert.rejects(agentSend(args), /agent target file must be a regular file/));
});

function boardRefreshCase(t) {
  const f = boardFixture();
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => { requests.push(url); throw new Error('the board refresh reached the network'); };
  t.after(() => { globalThis.fetch = originalFetch; f.state.close(); });
  fs.writeFileSync(f.textFile, 'board before the swap');
  const args = { 'state-dir': f.dir, 'native-id': NATIVE_ID, generation: '1', 'channel-id': 'channel-1',
    'message-id': 'target-1', 'text-file': f.textFile, 'dedupe-key': 'swapped-board-text' };
  return { f, args, requests };
}

test('board-refresh refuses a text file swapped for a FIFO after its check without waiting for a writer', async t => {
  const { f, args, requests } = boardRefreshCase(t);
  await withFifoSwap(f.textFile, 'statSync', () => assert.rejects(boardRefresh(args), /board text file must be a regular file/));
  assert.deepEqual(requests, []);
});

for (const [kind, plant] of NOT_REGULAR) {
  test(`board-refresh refuses a text file swapped for a ${kind} after its check`, async t => {
    const { f, args, requests } = boardRefreshCase(t);
    await withSwapAfter(f.textFile, 'statSync', plant,
      () => assert.rejects(boardRefresh(args), /board text file must be a regular file/));
    assert.deepEqual(requests, []);
  });
}

test('board-refresh enforces its size limit on a larger file swapped in after its check', async t => {
  const { f, args, requests } = boardRefreshCase(t);
  await withSwapAfter(f.textFile, 'statSync', file => fs.writeFileSync(file, 'x'.repeat(64 * 1024)),
    () => assert.rejects(boardRefresh(args), /board text file exceeds the compact board input limit/));
  assert.deepEqual(requests, []);
});

test('a size-limited read of a named file stops one byte past its limit', t => {
  const file = path.join(scratchDir(t, 'bounded-read-'), 'input.txt');
  fs.writeFileSync(file, 'x'.repeat(64 * 1024));
  assert.equal(readRegularFile(file, 'input file', 100).length, 101);
  fs.writeFileSync(file, 'short');
  assert.equal(readRegularFile(file, 'input file', 100).toString('utf8'), 'short');
});

test('a direct post enforces its text size limit on a larger file swapped in after its check', async t => {
  const f = directPostFixture(t);
  const recorder = fetchRecorder();
  fs.writeFileSync(f.textFile, 'milestone');
  await withSwapAfter(f.textFile, 'statSync', file => fs.writeFileSync(file, 'x'.repeat(64 * 1024)),
    () => assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: f.textFile, fetchImpl: recorder.fetchImpl }), /text file exceeds the 10000 character input limit/));
  assert.equal(recorder.calls.length, 0);
});

function claudeTranscript(t) {
  const dir = scratchDir(t, 'claude-transcript-swap-');
  const file = path.join(dir, `${CLAUDE}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ cwd: dir, entrypoint: 'cli', version: '1.0.0', sessionId: CLAUDE })}\n`, { mode: 0o600 });
  assert.equal(validateClaudeSessionIdentity(CLAUDE, file).workspace, dir);
  return file;
}

test('a Claude transcript swapped for a FIFO after its check is refused without waiting for a writer', async t => {
  const file = claudeTranscript(t);
  await withFifoSwap(file, 'statSync', () => assert.throws(() => validateClaudeSessionIdentity(CLAUDE, file), /Claude transcript path must be a regular file/));
});

for (const [kind, plant] of NOT_REGULAR) {
  test(`a Claude transcript swapped for a ${kind} after its check is refused`, async t => {
    const file = claudeTranscript(t);
    await withSwapAfter(file, 'statSync', plant,
      () => assert.throws(() => validateClaudeSessionIdentity(CLAUDE, file), /Claude transcript path must be a regular file/));
  });
}

// A fake token in a scratch file, never a real secret.
function secretFile(t, mode = 0o600) {
  const file = path.join(scratchDir(t, 'discord-secret-swap-'), 'discord.env');
  fs.writeFileSync(file, 'DISCORD_TOKEN=fake-swap-token\n', { mode });
  assert.equal(readSecret(file), 'fake-swap-token');
  return file;
}

test('a Discord secret file swapped for a FIFO after its check is refused without waiting for a writer', async t => {
  const file = secretFile(t);
  await withFifoSwap(file, 'existsSync', () => assert.throws(() => readSecret(file), /Discord secret file must be a regular file/));
});

for (const [kind, plant] of NOT_REGULAR) {
  test(`a Discord secret file swapped for a ${kind} after its check is refused`, async t => {
    const file = secretFile(t);
    await withSwapAfter(file, 'existsSync', plant, () => assert.throws(() => readSecret(file), /Discord secret file must be a regular file/));
  });
}

test('a group-readable Discord secret file swapped in before the open is refused as not owner-only', t => {
  const file = secretFile(t);
  const openSync = fs.openSync;
  let swapped = false;
  t.mock.method(fs, 'openSync', function swapping(target, ...rest) {
    if (!swapped && path.resolve(String(target)) === file) {
      swapped = true;
      fs.unlinkSync(file);
      fs.writeFileSync(file, 'DISCORD_TOKEN=fake-group-readable-token\n', { mode: 0o644 });
      fs.chmodSync(file, 0o644);
    }
    return openSync.call(this, target, ...rest);
  });
  assert.throws(() => readSecret(file), /Discord secret file must be owner-only/);
  assert.equal(swapped, true);
});

test('the secret file owner-only check reads the opened file, not a group-readable file swapped in after the open', async t => {
  const file = secretFile(t);
  const plantGroupReadable = target => {
    fs.writeFileSync(target, 'DISCORD_TOKEN=fake-group-readable-token\n', { mode: 0o644 });
    fs.chmodSync(target, 0o644);
  };
  await withSwapAfter(file, 'openSync', plantGroupReadable, () => assert.equal(readSecret(file), 'fake-swap-token'));
});

test('a decision request swapped for a FIFO before its open is refused without waiting for a writer', async t => {
  const file = path.join(scratchDir(t, 'decision-request-swap-'), 'request.json');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  await withFifoSwap(file, 'openSync', () => assert.throws(() => readDecisionRequest(file), /decision request must be a regular file/));
});

// The writer frees a reader blocked on the FIFO and is ended by SIGALRM within 9 seconds even while its open blocks.
const PYTHON_FIFO_SWAP = `
import json, os, subprocess, sys
import conductor_worker_proof as proof
target = sys.argv[1]
writer_source = "import os, signal, sys, time; signal.alarm(9); time.sleep(0.5); fd = os.open(sys.argv[1], os.O_WRONLY); os.write(fd, b'x'); os.close(fd)"
lstat = os.lstat
writer = None
def swapping(path, *args, **kwargs):
    global writer
    result = lstat(path, *args, **kwargs)
    if path == target and writer is None:
        os.unlink(target)
        os.mkfifo(target, 0o600)
        writer = subprocess.Popen([sys.executable, '-c', writer_source, target])
    return result
os.lstat = swapping
try:
    proof.read_regular(target, 'worker file')
    refusal = None
except proof.GateError as error:
    refusal = str(error)
finally:
    os.lstat = lstat
try:
    writer.wait(timeout=0.3)
    waited = True
except subprocess.TimeoutExpired:
    waited = False
reader = os.open(target, os.O_RDONLY | os.O_NONBLOCK)
try:
    writer.wait(timeout=10)
finally:
    os.close(reader)
print(json.dumps({'refusal': refusal, 'waited': waited}))
`;

test('the conductor proof reader refuses a file swapped for a FIFO after its check without waiting for a writer', t => {
  const file = path.join(scratchDir(t, 'proof-reader-swap-'), 'worker.json');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  const result = spawnSync(process.env.DISCORD_SURFACE_PYTHON || 'python3', ['-c', PYTHON_FIFO_SWAP, file], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, PYTHONPATH: path.join(__dirname, '..', 'src') }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { refusal: 'worker file changed identity while opening', waited: false });
});

// Sized for a loaded machine: the child must start and reach its open well inside it.
const STORE_READ_BOUND_MS = 3000;

test('courier-input gives up on a store swapped for a FIFO after its checks instead of waiting for a writer', async t => {
  const f = createCourierFixture(t);
  const attempt = persistedSubmittedAttempt(f);
  const before = snapshotAllTables(f.state);
  const courier = f.route.courier.nativeId;
  const probe = startFifoProbe(f.dbPath, STORE_READ_BOUND_MS + 500);
  const output = [];
  assert.throws(() => courierInput({ db: f.dbPath, 'courier-route-id': f.route.routeId, 'message-id': attempt.messageId,
    'attempt-id': attempt.attemptId, 'native-id': courier }, {
    workspace: () => f.workspace,
    resolveInvocationIdentity: () => ({ sessionId: courier }),
    environment: fifoSwapEnvironment(f.dbPath),
    stdout: { write: value => output.push(value) },
    readTimeoutMs: STORE_READ_BOUND_MS
  }), /courier database read timed out/);
  assert.equal(await probe, 'no-reader', 'the store read was still waiting on the FIFO after its bound');
  assert.deepEqual(output, []);
  assert.deepEqual(snapshotAllTables(f.state), before);
});

test('a courier store reader left without its parent ends itself while blocked on a FIFO', async t => {
  const f = createCourierFixture(t);
  const attempt = persistedSubmittedAttempt(f);
  const probe = startFifoProbe(f.dbPath, 2000);
  const reader = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', require.resolve('../src/courier-input')], {
    input: JSON.stringify({ db: f.dbPath, routeId: f.route.routeId, messageId: attempt.messageId, attemptId: attempt.attemptId,
      nativeId: f.route.courier.nativeId, workspace: f.workspace, exitAfterMs: 1000 }),
    encoding: 'utf8', timeout: 20000, env: fifoSwapEnvironment(f.dbPath)
  });
  assert.equal(reader.signal, 'SIGKILL', reader.stdout || reader.stderr || reader.error?.message);
  assert.equal(await probe, 'no-reader', 'the reader was still waiting on the FIFO after its own deadline');
});

test('courier-guard refuses a store swapped for a FIFO after its checks without waiting for a writer', async t => {
  const f = createCourierFixture(t);
  persistedSubmittedAttempt(f);
  const probe = startFifoProbe(f.dbPath, 1000);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'src', 'cli.js'),
    'courier-guard', '--db', f.dbPath, '--courier-route-id', f.route.routeId], {
    input: JSON.stringify({ session_id: f.route.courier.nativeId, cwd: f.workspace, tool_input: { threadId: f.route.courier.recipientThreadId, prompt: 'swap' } }),
    encoding: 'utf8', timeout: 20000, env: fifoSwapEnvironment(f.dbPath)
  });
  assert.equal(await probe, 'no-reader', 'the guard was still waiting on the FIFO after the hold');
  assert.equal(result.status, 2, result.stderr);
  const decision = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(decision.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason, /state database is not usable/);
});

const SELF = 'test/cli-swapped-inputs.test.js';
const PROOF_READER_TEST = 'the conductor proof reader refuses a file swapped for a FIFO after its check without waiting for a writer';
const TABLE_IMAGE_FIFO_TEST = ['test/table-image.test.js', 'table-image refuses FIFO input and output paths without waiting for a writer'];
const STORE_READ_DEADLINE = 'test/store-read-deadline.test.js';
const PATH_FLAG = /(^|-)(file|transcript|db|path)$/;
// Each path flag maps to the swap tests that show its readers refuse a FIFO without waiting, or to why it has none.
const PATH_FLAG_READS = {
  'attachment-file': {
    tests: [
      ['test/reply-files.test.js', 'a reply file swapped for a FIFO after its check is refused at open without waiting for a writer'],
      ['test/reply-files.test.js', 'a repeated reply call whose file grew after its check reads no more than the checked size and still conflicts'],
      ['test/reply-files.test.js', 'a repeated reply call whose file at exactly the 20 MiB limit grew after its check reads no more than the limit and still conflicts'],
      ['test/reply-files.test.js', 'a repeated reply call whose file at the 20 MiB limit grew by one byte after its check reads no more than the limit and still conflicts'],
      ['test/reply-files.test.js', 'a repeated reply call whose file shrank after its check stops at the end of the file and still conflicts']
    ]
  },
  db: {
    tests: [
      [SELF, 'courier-input gives up on a store swapped for a FIFO after its checks instead of waiting for a writer'],
      [SELF, 'courier-guard refuses a store swapped for a FIFO after its checks without waiting for a writer'],
      [STORE_READ_DEADLINE, 'peer-result gives up on a store swapped for a FIFO after its check instead of waiting for a writer'],
      [STORE_READ_DEADLINE, 'compact-store gives up on the original store swapped for a FIFO after its checks and leaves the original store untouched'],
      [STORE_READ_DEADLINE, 'compact-store gives up on the compacted copy swapped for a FIFO after its checks and leaves the original store untouched'],
      [STORE_READ_DEADLINE, 'compact-store gives up on the compacted copy reopened as a store swapped for a FIFO after its checks and leaves the original store untouched'],
      [STORE_READ_DEADLINE, 'compact-store --swap refuses a compacted copy swapped for a FIFO before its sync instead of waiting or renaming it']
    ]
  },
  'input-file': { tests: [TABLE_IMAGE_FIFO_TEST] },
  'intake-expectation-file': { tests: [['test/intake-recovery-expectation-file.test.js', 'a FIFO is refused without waiting for a writer']] },
  'output-file': { tests: [TABLE_IMAGE_FIFO_TEST] },
  'recipients-file': { tests: [
    ['test/town-hall-send.test.js', 'town-hall-send refuses a recipients FIFO without creating a broadcast'],
    ['test/town-hall-send.test.js', 'town-hall-send refuses a recipients file swapped for a FIFO without waiting for a writer']
  ] },
  'request-file': { tests: [[SELF, 'a decision request swapped for a FIFO before its open is refused without waiting for a writer']] },
  'secret-file': { tests: [[SELF, 'a Discord secret file swapped for a FIFO after its check is refused without waiting for a writer']] },
  'session-file': { tests: [[SELF, PROOF_READER_TEST]] },
  'speech-prompt-file': { tests: [['test/voice-message-transcript.test.js',
    'a speech prompt file swapped for a FIFO fails the recording without waiting for a writer']] },
  'target-file': { tests: [[SELF, 'agent-send refuses a target file swapped for a FIFO after its check without waiting for a writer']] },
  'text-file': {
    tests: [
      [SELF, 'native-reply refuses a text file swapped for a FIFO after its check without waiting for a writer'],
      [SELF, 'board-refresh refuses a text file swapped for a FIFO after its check without waiting for a writer'],
      ['test/direct-post-files.test.js', 'a caption file swapped for a FIFO after its check is refused without waiting for a writer']
    ]
  },
  transcript: { tests: [[SELF, 'a Claude transcript swapped for a FIFO after its check is refused without waiting for a writer']] },
  'worker-file': { tests: [[SELF, PROOF_READER_TEST]] }
};

test('every path flag the CLI accepts names its FIFO swap test or an exemption', () => {
  const root = path.join(__dirname, '..');
  const policy = fs.readFileSync(path.join(root, 'src', 'cli', 'flag-policy.js'), 'utf8');
  const flags = new Set([...policy.matchAll(/['"]([a-z][a-z0-9-]*)['"]/g)].map(match => match[1]).filter(flag => PATH_FLAG.test(flag)));
  assert.deepEqual([...flags].sort(), Object.keys(PATH_FLAG_READS).sort());
  for (const [flag, { tests = [], exempt = '' }] of Object.entries(PATH_FLAG_READS)) {
    assert.ok(tests.length > 0 || exempt.trim(), `--${flag} names no swap test and no exemption`);
    for (const [file, title] of tests) {
      assert.ok(fs.readFileSync(path.join(root, file), 'utf8').includes(`test('${title}'`), `--${flag}: ${file} has no test '${title}'`);
    }
  }
});
