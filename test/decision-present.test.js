const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SurfaceState, READINESS } = require('../src/state');
const { presentDecision, parseDecisionRequest, readDecisionRequest } = require('../src/decision-present');
const { resolveDirectBinding } = require('../src/direct-post');
const { CANONICAL_OPERATIONS, resolveCanonicalRoute, runCanonicalOperation } = require('../src/decision-canonical');
const { decisionPresent } = require('../src/cli');
const { decodeDecisionCustomId } = require('../src/discord-interaction');
const questionFixture = path.join(__dirname, 'helpers/decision-question-fixture.mjs');
const installedQuestionModule = path.join(os.homedir(), '.claude', 'skills', 'phone-notify', 'scripts', 'tg-canonical.mjs');

const NATIVE = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const OPERATOR_ID = '123456789012345678';

function fixture(t, executable = questionFixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-present-'));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db, { machineIdReader: () => null });
  const secretFile = path.join(dir, 'secret.env');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  state.setConfig({ operatorId: OPERATOR_ID, guildId: 'guild', secretFile });
  const binding = state.bindOrdinary({ channelId: 'channel', guildId: 'guild', provider: 'codex', nativeId: NATIVE, workspace: dir },
    { sessionId: NATIVE, threadId: NATIVE }, '100');
  state.recordOrdinaryPreflight(binding, { file: path.join(dir, 'fixture.jsonl'), sessionId: NATIVE, threadId: NATIVE, workspace: dir });
  state.setBindingReadiness('channel', READINESS.READY);
  const canonical = { executable, stateRoot: path.join(dir, 'canonical'),
    environment: { TELEGRAM_ROOT: path.join(dir, 'producer'), TG_CANONICAL_STATE_ROOT: undefined } };
  const request = { namespace: 'discord-p2', requestId: 'presentation-test', target: 'run:p2-presentation',
    head: '-', question: 'Promote this change?', menu: [{ key: 'promote', consequence: 'publish the reviewed change' }, 'hold'],
    channelId: 'channel', provider: 'codex', nativeId: NATIVE, generation: 1 };
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, state, canonical, request };
}

test('producer sends canonical menu once and reopens saved presentation without a second post', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const posts = [];
  const fetchImpl = async (_url, options) => {
    posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ id: '123456789' }) };
  };
  const args = { ...f, token: 'fixture-token', authorizeOrdinary: async binding => assert.equal(binding.nativeId, NATIVE), fetchImpl };
  const first = await presentDecision(args);
  assert.equal(first.presentationOutcome, 'sent');
  assert.deepEqual(first.keys, ['promote', 'hold', 'research']);
  assert.match(posts[0].content, /promote: publish the reviewed change/);
  assert.match(posts[0].content, /research: you decide/);
  assert.deepEqual(posts[0].allowed_mentions, { parse: [], users: [OPERATOR_ID] });
  assert.equal(posts[0].content, `<@${OPERATOR_ID}> ${first.content}`);
  assert.equal(posts[0].enforce_nonce, true);
  const buttons = posts[0].components.flatMap(row => row.components);
  assert.deepEqual(buttons.map(button => button.label), first.keys);
  assert.deepEqual(buttons.map(button => decodeDecisionCustomId(button.custom_id).selectedIndex), [0, 1, 2]);
  const reopened = new SurfaceState(f.db);
  try {
    const driftRoot = path.join(f.dir, 'new-ambient-root');
    const again = await presentDecision({ ...args, state: reopened, canonical: { environment: { TELEGRAM_ROOT: driftRoot, TG_CANONICAL_STATE_ROOT: driftRoot } } });
    assert.equal(fs.existsSync(driftRoot), false);
    assert.equal(again.messageId, first.messageId);
    assert.equal(posts.length, 1);
    assert.equal(again.canonicalRoute.stateRoot, f.canonical.stateRoot);
    assert.equal(again.canonicalRoute.telegramRoot, f.canonical.environment.TELEGRAM_ROOT);
    assert.equal(posts[0].content, `<@${OPERATOR_ID}> ${again.content}`);
    await assert.rejects(presentDecision({ ...args, request: { ...f.request, question: 'A different question?' } }), /canonical registration incomplete/);
    assert.equal(posts.length, 1);
  } finally { reopened.close(); }
});

test('refused registration names the question service error code and message', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const args = { ...f, token: 'fixture-token', authorizeOrdinary: async () => {},
    fetchImpl: async () => ({ ok: true, json: async () => ({ id: '123456789' }) }) };
  await presentDecision(args);
  const conflicting = { ...f.request, question: 'A different question?' };
  const route = await resolveCanonicalRoute(f.canonical);
  const refusal = (await runCanonicalOperation(route, CANONICAL_OPERATIONS.REGISTER, conflicting, f.canonical)).payload.error;
  assert.equal(refusal.code, 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(presentDecision({ ...args, request: conflicting }),
    { message: `canonical registration incomplete: ${refusal.code}: ${refusal.message}` });
});

function fakeService(f, behaviour) {
  const executable = path.join(f.dir, 'fake-service.mjs');
  fs.writeFileSync(executable, `import * as path from 'node:path';
export const resolveStateRoot = flags => flags['state-root'];
export function canonicalPathsFor(stateRoot, env) {
  const at = name => path.join(stateRoot, name);
  return { root: env.TELEGRAM_ROOT, stateDir: at('state'), questionDir: at('questions'), answerDir: at('answers'),
    answeredDir: at('answered'), claimsDir: at('claims'), claimsDoneDir: at('claims-done'),
    acceptsFile: at('accepts'), disarmFile: at('disarm') };
}
if (process.argv[2] === 'register') {
  process.stderr.write('service diagnostics');
  ${behaviour}
}
`);
  return { ...f.canonical, executable };
}

const reply = (stdout, exitCode) => `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${exitCode};`;

for (const [shape, behaviour, reason] of [
  ['a plain-string error and exit 0', reply('{"ok":false,"error":"store disarmed"}', 0), 'store disarmed'],
  ['a plain-string error and exit 1', reply('{"ok":false,"error":"store disarmed"}', 1), 'store disarmed'],
  ['a code and no message', reply('{"ok":false,"error":{"code":"DISARMED"}}', 1), 'DISARMED'],
  ['a message and no code', reply('{"ok":false,"error":{"message":"store disarmed"}}', 1), 'store disarmed'],
  ['no usable error and exit 1', reply('{"ok":false}', 1), 'register exited with status 1'],
  ['no usable error and exit 0', reply('{"ok":false,"error":{}}', 0), 'register exited with status 0'],
  ['a failed exit that claims success', reply('{"ok":true,"operation":"register"}', 3), 'register exited with status 3'],
  ['a signal', "process.kill(process.pid, 'SIGTERM');", 'register ended by signal SIGTERM'],
  ['output that is not JSON', reply('not json', 1), 'canonical child returned no complete JSON result']
]) {
  test(`registration refused with ${shape} reports ${reason}`, { timeout: 15000 }, async t => {
    const f = fixture(t);
    await assert.rejects(presentDecision({ ...f, canonical: fakeService(f, behaviour), token: 'fixture-token',
      authorizeOrdinary: async () => {}, fetchImpl: async () => assert.fail('a refused registration must not post') }),
    { message: `canonical registration incomplete: ${reason}` });
  });
}

function failingLookup(f, lookup) {
  // A space in the home directory leaves part of it behind if a path is taken to end at whitespace.
  const home = path.join(f.dir, 'home sentinel');
  const executable = path.join(f.dir, 'failing-lookup.mjs');
  fs.writeFileSync(executable, `${lookup}\n`);
  const environment = { ...f.canonical.environment, HOME: home, LOOKUP_COUNT: path.join(f.dir, 'lookup-count') };
  return { home, executable, canonical: { ...f.canonical, executable, environment } };
}

const service = body => `import * as fs from 'node:fs';
import * as path from 'node:path';
${body}
export const resolveStateRoot = flags => flags['state-root'];
export function canonicalPathsFor(stateRoot, env) {
  const at = name => path.join(stateRoot, name);
  return { root: env.TELEGRAM_ROOT, stateDir: at('state'), questionDir: at('questions'), answerDir: at('answers'),
    answeredDir: at('answered'), claimsDir: at('claims'), claimsDoneDir: at('claims-done'),
    acceptsFile: at('accepts'), disarmFile: at('disarm') };
}`;

// The first two lookups resolve the route and the third is the route check before registration.
const atRouteCheck = action => service(`fs.appendFileSync(process.env.LOOKUP_COUNT, '.');
if (fs.readFileSync(process.env.LOOKUP_COUNT, 'utf8').length === 3) { ${action} }`);

const killedAtRouteCheck = atRouteCheck("process.kill(process.pid, 'SIGKILL');");

const lookupArgs = (f, canonical, signal) => ({ ...f, canonical, signal, token: 'fixture-token', authorizeOrdinary: async () => {},
  fetchImpl: async () => assert.fail('a failed lookup must not post') });

for (const [name, prepare, expected] of [
  ['is missing', () => {}, 'file not found'],
  ['is a directory', file => fs.mkdirSync(file), 'expected a regular file'],
  ['cannot be read', file => fs.writeFileSync(file, 'export {};', { mode: 0o000 }), 'file could not be read'],
  ['throws while loading', file => fs.writeFileSync(file, "throw new Error('private module error');"), 'module could not be loaded'],
  ['has no state root resolver', file => fs.writeFileSync(file, 'export const canonicalPathsFor = () => ({});'), 'missing the resolveStateRoot function'],
  ['has no path resolver', file => fs.writeFileSync(file, "export const resolveStateRoot = flags => flags['state-root'];"), 'missing the canonicalPathsFor function']
]) {
  test(`decision presentation explains when the question module ${name} before any write or post`, {
    skip: name === 'cannot be read' && process.getuid?.() === 0 ? 'root can read a file with mode 000' : false
  }, async t => {
    const f = fixture(t);
    const executable = path.join(f.dir, 'question.mjs');
    prepare(executable);
    const receipts = f.state.listReceipts();
    await assert.rejects(presentDecision(lookupArgs(f, { ...f.canonical, executable })), error => {
      assert.ok(error.message.includes(executable), error.message);
      assert.ok(error.message.includes(expected), error.message);
      assert.match(error.message, /The package includes a question module for decision-present/);
      assert.match(error.message, /Restore the selected file/);
      assert.match(error.message, /decision-questions\/.*--canonical-state-root/);
      assert.match(error.message, /--canonical-cli/);
      assert.doesNotMatch(error.message, /private module error/);
      return true;
    });
    assert.equal(f.state.findDecisionPresentation(f.request), null);
    assert.deepEqual(f.state.listReceipts(), receipts);
    assert.equal(fs.existsSync(f.canonical.stateRoot), false);
  });
}

test('a question module path with hidden characters is shown with them escaped', async t => {
  const f = fixture(t);
  const executable = path.join(f.dir, 'a\u200eb\u200bc\u2028d\u202ee.mjs');
  await assert.rejects(presentDecision(lookupArgs(f, { ...f.canonical, executable })), error => {
    assert.ok(error.message.includes('a\\u200eb\\u200bc\\u2028d\\u202ee.mjs'), error.message);
    assert.doesNotMatch(error.message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    return true;
  });
});

for (const phase of ['before replay verification', 'after replay verification']) {
  test(`the CLI refuses a replacement question module ${phase} and a second run completes`, { timeout: 15000 }, async t => {
    const f = fixture(t);
    const executable = path.join(f.dir, 'question.mjs');
    const replacement = path.join(f.dir, 'replacement.mjs');
    const effect = path.join(f.dir, 'replacement-ran');
    fs.copyFileSync(questionFixture, executable);
    fs.writeFileSync(replacement, `${fs.readFileSync(questionFixture, 'utf8')}
if (process.argv[2] === 'register') fs.writeFileSync(${JSON.stringify(effect)}, 'ran');`);
    const owner = require('../dist/decision-canonical/process');
    const execute = owner.executeFile;
    let lookups = 0;
    const replacing = t.mock.method(owner, 'executeFile', (file, args, ...options) => {
      const replace = phase === 'before replay verification'
        ? args.includes('resolve-canonical-paths') && ++lookups === 3
        : args.includes('run-canonical-operation');
      if (replace) fs.renameSync(replacement, executable);
      return execute(file, args, ...options);
    });
    const requestFile = path.join(f.dir, 'request.json');
    fs.writeFileSync(requestFile, JSON.stringify(f.request));
    await assert.rejects(decisionPresent({
      db: f.db, 'request-file': requestFile, 'canonical-cli': executable, 'canonical-state-root': f.canonical.stateRoot
    }, {
      environment: f.canonical.environment,
      resolveInvocationIdentity: () => ({ sessionId: NATIVE, threadId: NATIVE }),
      fetchImpl: async () => assert.fail('a changed module must not post')
    }), {
      message: `Question module at ${JSON.stringify(executable)} changed while the question was being prepared. Run the command again.`
    });
    assert.equal(fs.existsSync(effect), false);
    assert.equal(f.state.findDecisionPresentation(f.request), null);
    replacing.mock.restore();
    const again = await presentDecision({ ...lookupArgs(f, { ...f.canonical, executable }),
      fetchImpl: async () => ({ ok: true, json: async () => ({ id: '123456789' }) }) });
    assert.equal(again.presentationOutcome, 'sent');
  });
}

test('public CLI refuses a missing question module without initializing store metadata', async t => {
  const f = fixture(t);
  const file = path.join(f.dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(f.request));
  const metadata = () => f.state.db.prepare('SELECT key, value FROM meta ORDER BY key').all();
  const before = metadata();
  assert.ok(before.every(row => row.key !== 'town-hall-machine-tag'));
  await assert.rejects(decisionPresent({ db: f.db, 'request-file': file, 'canonical-cli': path.join(f.dir, 'missing.mjs') }, {
    environment: f.canonical.environment,
    resolveInvocationIdentity: () => ({ sessionId: NATIVE, threadId: NATIVE }),
    fetchImpl: async () => assert.fail('a missing module must not post')
  }), /question module unavailable/i);
  assert.deepEqual(metadata(), before);
});

const refusedStoreDependencies = { fetchImpl: async () => assert.fail('a refused store must not post') };

test('public CLI tightens the folder on a schema refusal and preserves the store', async t => {
  const f = fixture(t);
  const file = path.join(f.dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(f.request));
  for (const version of ['1.7', '9.0']) {
    f.state.db.prepare("UPDATE meta SET value = ? WHERE key = 'schema'").run(version);
    fs.chmodSync(f.dir, 0o755);
    const before = { files: fs.readdirSync(f.dir), store: fs.readFileSync(f.db) };
    await assert.rejects(decisionPresent({ db: f.db, 'request-file': file }, refusedStoreDependencies), {
      message: "state database is not usable: unsupported state schema. Its schema version is not this release's. Run discord-surface decision-present from the release that runs this store's Gateway, or start this release's Gateway once to migrate an older store."
    });
    assert.deepEqual({ files: fs.readdirSync(f.dir), store: fs.readFileSync(f.db) }, before);
    assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  }
});

test('public CLI refuses a missing or empty store with a next step and creates nothing', async t => {
  const f = fixture(t);
  const file = path.join(f.dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(f.request));
  const empty = path.join(f.dir, 'empty.sqlite');
  fs.writeFileSync(empty, '');
  for (const db of [path.join(f.dir, 'absent', 'surface.sqlite'), empty]) {
    const before = fs.readdirSync(f.dir);
    await assert.rejects(decisionPresent({ db, 'request-file': file }, refusedStoreDependencies), {
      message: 'state database is missing. Set up the surface with discord-surface configure --state-dir <dir> as INSTALL.md shows, or pass the --state-dir the Gateway uses.'
    });
    assert.deepEqual(fs.readdirSync(f.dir), before);
    assert.equal(fs.statSync(empty).size, 0);
  }
});

const windowsStatePath = ['C:', 'Users', 'Customer Acme', 'state.json'].join('\\');

for (const [shape, lookup, output, reason] of [
  ['a resolver that throws',
    "export function resolveStateRoot(flags, env) { throw new Error(`no state root under ${env.HOME}/state in ${new URL(import.meta.url).pathname}`); }",
    'at resolveStateRoot', 'canonical path resolver exited with status 1: Error: no state root under <path>'],
  ['a resolver that throws with a quoted path holding a space and another quote',
    "import { fileURLToPath } from 'node:url';\nexport function resolveStateRoot() { throw new Error(`ENOENT: open \"${fileURLToPath(new URL(\"it's state dir/state.json\", import.meta.url))}\"`); }",
    'dir/state.json', 'canonical path resolver exited with status 1: Error: ENOENT: open "<path>'],
  ['a resolver that throws with a backslash path',
    `export function resolveStateRoot() { throw new Error(${JSON.stringify('cannot open ' + windowsStatePath)}); }`,
    'Customer Acme', 'canonical path resolver exited with status 1: Error: cannot open C:<path>'],
  ['a resolver that throws a long error', "export function resolveStateRoot() { throw new Error('x'.repeat(500)); }",
    'x'.repeat(151), `canonical path resolver exited with status 1: Error: ${'x'.repeat(150)}...`],
  ['a resolver that writes no error line and exits', "process.stderr.write(`RAW-OUTPUT ${process.env.HOME}\\n`); process.exit(1);",
    'RAW-OUTPUT', 'canonical path resolver exited with status 1'],
  ['a signal the caller did not send', "export function resolveStateRoot() { process.kill(process.pid, 'SIGKILL'); }",
    'cancelled', 'canonical path resolver ended by signal SIGKILL'],
  ['a signal the caller did not send during the route check before registration', killedAtRouteCheck,
    'cancelled', 'canonical path resolver ended by signal SIGKILL'],
  ['output that is not JSON', "export function resolveStateRoot() { process.stdout.write('STDOUT'); }\nexport const canonicalPathsFor = () => ({});",
    'STDOUT', 'canonical path resolver returned invalid JSON'],
  ['a resolver that throws with control characters', "export function resolveStateRoot() { throw new Error('bell\\u0007 escape\\u001b[31m tab\\there'); }",
    '\u001b', 'canonical path resolver exited with status 1: Error: bell escape[31m tabhere'],
  ['a resolver that throws a long error cut inside an emoji', "export function resolveStateRoot() { throw new Error('x'.repeat(149) + '\\u{1F600}'.repeat(20)); }",
    '\uD83D', `canonical path resolver exited with status 1: Error: ${'x'.repeat(149)}...`],
  ['a resolver that throws with bidirectional override and isolate characters',
    "export function resolveStateRoot() { throw new Error('a\\u202Ab\\u202Bc\\u202Cd\\u202De\\u202Ef\\u2066g\\u2067h\\u2068i\\u2069j'); }",
    '\u202E', 'canonical path resolver exited with status 1: Error: abcdefghij']
]) {
  test(`state root lookup with ${shape} reports its own short reason without the command, script, home directory or output`, { timeout: 15000 }, async t => {
    const f = fixture(t);
    const { home, executable, canonical } = failingLookup(f, lookup);
    await assert.rejects(presentDecision(lookupArgs(f, canonical)), error => {
      for (const leak of [process.execPath, '--input-type=module', 'pathToFileURL', home, 'sentinel', executable, os.homedir(), output]) {
        assert.equal(error.message.includes(leak), false, `failed lookup message carries ${leak}`);
      }
      assert.equal(error.message, reason);
      return true;
    });
  });
}

test('state root lookup cancelled by the caller reports a cancel', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const started = path.join(f.dir, 'lookup-started');
  const { canonical } = failingLookup(f, `import * as fs from 'node:fs';
fs.writeFileSync(process.env.LOOKUP_STARTED, '');
setTimeout(() => process.exit(9), 60000);
await new Promise(() => {});`);
  canonical.environment.LOOKUP_STARTED = started;
  const controller = new AbortController();
  let settled = false;
  const run = presentDecision(lookupArgs(f, canonical, controller.signal));
  run.then(() => {}, () => {}).finally(() => { settled = true; });
  while (!settled && !fs.existsSync(started)) await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(run, { message: 'canonical path resolver was cancelled' });
});

test('route check cancelled by the caller reports a cancel of the operation', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const started = path.join(f.dir, 'route-check-started');
  const { canonical } = failingLookup(f, atRouteCheck(`fs.writeFileSync(process.env.LOOKUP_STARTED, '');
  setTimeout(() => process.exit(9), 60000);
  await new Promise(() => {});`));
  canonical.environment.LOOKUP_STARTED = started;
  const controller = new AbortController();
  let settled = false;
  const run = presentDecision(lookupArgs(f, canonical, controller.signal));
  run.then(() => {}, () => {}).finally(() => { settled = true; });
  while (!settled && !fs.existsSync(started)) await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(run, { message: 'canonical registration incomplete: canonical operation was cancelled while checking its route' });
});

for (const [shape, operation, reason] of [
  ['an operation that throws naming a file path',
    "if (process.argv[2] === 'register') throw new Error(`cannot open ${process.env.HOME}/questions/q.json`);",
    'canonical child returned no complete JSON result: Error: cannot open <path>'],
  ['a refusal with no reason whose error line names a file path',
    "if (process.argv[2] === 'register') { process.stderr.write(`TypeError: bad state in ${process.env.HOME}/q.json\\n`); process.stdout.write('{\"ok\":false}'); process.exitCode = 1; }",
    'register exited with status 1: TypeError: bad state in <path>']
]) {
  test(`registration with ${shape} reports its own error line without the command, script, home directory or path`, { timeout: 15000 }, async t => {
    const f = fixture(t);
    const { home, executable, canonical } = failingLookup(f, service(operation));
    await assert.rejects(presentDecision(lookupArgs(f, canonical)), error => {
      for (const leak of [process.execPath, '--input-type=module', 'pathToFileURL', 'run-canonical-operation', 'Command failed',
        home, 'sentinel', executable, os.homedir(), 'q.json']) {
        assert.equal(error.message.includes(leak), false, `failed operation message carries ${leak}`);
      }
      assert.equal(error.message, `canonical registration incomplete: ${reason}`);
      return true;
    });
  });
}

test('ambiguous send remains unknown across a repeat and authority failure sends nothing', { timeout: 15000 }, async t => {
  const f = fixture(t);
  let calls = 0;
  const args = { ...f, token: 'fixture-token', authorizeOrdinary: async () => {},
    fetchImpl: async () => { calls += 1; throw new Error('connection lost after send'); } };
  const first = await presentDecision(args);
  assert.equal(first.presentationOutcome, 'unknown');
  const second = await presentDecision(args);
  assert.equal(second.presentationOutcome, 'unknown');
  assert.equal(calls, 1);
  await assert.rejects(presentDecision({ ...args, request: { ...f.request, generation: 2 } }), /no active ordinary/);
  assert.equal(calls, 1);
});

test('a rate-limited question presentation keeps its reason across reopen and does not post again', { timeout: 15000 }, async t => {
  const f = fixture(t);
  let posts = 0;
  const args = { ...f, token: 'fixture-token', authorizeOrdinary: async () => {}, fetchImpl: async () => {
    posts += 1;
    return { ok: false, status: 429 };
  } };
  const first = await presentDecision(args);
  assert.equal(first.presentationOutcome, 'rate_limited');
  const reopened = new SurfaceState(f.db);
  try {
    const saved = await presentDecision({ ...args, state: reopened });
    assert.equal(saved.presentationReason, 'Discord HTTP 429');
    assert.equal(posts, 1);
  } finally { reopened.close(); }
});

test('decision rejects malformed operator id before canonical registration', { timeout: 15000 }, async t => {
  const f = fixture(t);
  f.state.setConfig({ operatorId: 'not-a-discord-id' });
  let posts = 0;
  await assert.rejects(presentDecision({ ...f, token: 'fixture-token', authorizeOrdinary: async () => {},
    fetchImpl: async () => { posts += 1; return { ok: true, json: async () => ({ id: 'never-sent' }) }; } }), error => {
    assert.equal(error.name, 'OperatorMentionError');
    return true;
  });
  assert.equal(posts, 0);
  assert.equal(f.state.findDecisionPresentation(f.request), null);
  f.state.setConfig({ operatorId: OPERATOR_ID });
  const sent = await presentDecision({ ...f, request: { ...f.request, question: 'A corrected question?' }, token: 'fixture-token',
    authorizeOrdinary: async () => {}, fetchImpl: async () => { posts += 1; return { ok: true, json: async () => ({ id: '123456789' }) }; } });
  assert.equal(sent.presentationOutcome, 'sent');
  assert.equal(posts, 1);
});

async function assertLimitMatchesRegistration(t, menu) {
  const f = fixture(t, fs.existsSync(installedQuestionModule) ? installedQuestionModule : questionFixture);
  f.request.menu = menu;
  const route = await resolveCanonicalRoute(f.canonical);
  const probe = await runCanonicalOperation(route, CANONICAL_OPERATIONS.REGISTER,
    { ...f.request, requestId: 'mention-limit-probe', question: 'q' }, f.canonical);
  const probeLines = probe.payload.answers.map(key => probe.payload.consequences?.[key] === undefined
    ? key : `${key}: ${probe.payload.consequences[key]}`);
  const longest = 2000 - `<@${OPERATOR_ID}> `.length - `\n\n${probeLines.join('\n')}`.length;
  const posts = [];
  const args = { ...f, token: 'fixture-token', authorizeOrdinary: async () => {}, fetchImpl: async (_url, options) => {
    posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ id: '123456789' }) };
  } };
  const tooLong = { ...f.request, question: 'q'.repeat(longest + 1) };
  await assert.rejects(presentDecision({ ...args, request: tooLong }),
    /complete decision with operator mention exceeds one Discord message/);
  assert.equal(posts.length, 0);
  assert.equal(f.state.findDecisionPresentation(f.request), null);
  const unspent = await runCanonicalOperation(route, CANONICAL_OPERATIONS.REGISTER, tooLong, f.canonical);
  assert.equal(unspent.payload.outcome, 'registered', 'the refused ask must not have registered its question');
  const sent = await presentDecision({ ...args, request: { ...f.request, requestId: 'presentation-fits', question: 'q'.repeat(longest) } });
  assert.equal(sent.presentationOutcome, 'sent');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].content.length, 2000);
}

test('decision mention counts toward the limit before registration uses the request id', { timeout: 30000 }, t =>
  assertLimitMatchesRegistration(t, [{ key: 'promote', consequence: 'publish the reviewed change' }, 'hold=keep the change open']));

for (const [form, menu] of [
  ['an empty consequence', [{ key: 'promote', consequence: 'publish the reviewed change' }, 'hold=']],
  ['a menu that already names research', [{ key: 'promote', consequence: 'publish the reviewed change' }, 'research']],
  ['an entry object with no consequence', [{ key: 'promote', consequence: 'publish the reviewed change' }, { key: 'hold' }]],
  ['research in another case', [{ key: 'promote', consequence: 'publish the reviewed change' }, 'RESEARCH']],
  ['research in another case with its own consequence', [{ key: 'promote', consequence: 'publish the reviewed change' }, 'Research=let a panel decide']],
  ['an entry object whose key contains =', [{ key: 'promote', consequence: 'publish the reviewed change' }, { key: 'hold=keep the change open' }]]
]) {
  test(`decision limit counts ${form} the way registration renders it`, { timeout: 30000 }, t => assertLimitMatchesRegistration(t, menu));
}

test('already registered long decision reopens without a second post', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const route = await resolveCanonicalRoute(f.canonical);
  const probe = await runCanonicalOperation(route, CANONICAL_OPERATIONS.REGISTER,
    { ...f.request, requestId: 'long-decision-probe', question: 'q', menu: ['hold'] }, f.canonical);
  const probePayload = probe.payload;
  const probeLines = probePayload.answers.map(key => probePayload.consequences?.[key] === undefined
    ? key : `${key}: ${probePayload.consequences[key]}`);
  const question = 'q'.repeat(2000 - (`\n\n${probeLines.join('\n')}`).length);
  const request = { ...f.request, requestId: 'long-decision', question, menu: ['hold'] };
  const registration = await runCanonicalOperation(route, CANONICAL_OPERATIONS.REGISTER, request, f.canonical);
  assert.equal(registration.status, 'complete');
  const payload = registration.payload;
  const lines = payload.answers.map(key => payload.consequences?.[key] === undefined
    ? key : `${key}: ${payload.consequences[key]}`);
  const content = `${question}\n\n${lines.join('\n')}`;
  assert.equal(content.length, 2000);
  const binding = resolveDirectBinding(f.state, { ...request, ordinary: true });
  const saved = f.state.registerDecisionPresentation({
    presentationId: payload.qid, namespace: request.namespace, requestId: request.requestId, qid: payload.qid,
    questionGeneration: payload.question_generation, target: request.target, guildId: binding.guildId,
    channelId: binding.channelId, binding: { ...binding, provider: request.provider, readiness: READINESS.READY },
    keys: payload.answers, content,
    canonicalRoute: { executable: route.replay.executable, stateRoot: route.replay.stateRoot, telegramRoot: route.replay.telegramRoot }
  });
  assert.equal(saved.created, true);
  const posts = [];
  const reopened = await presentDecision({ state: f.state, request, token: 'fixture-token', canonical: f.canonical,
    authorizeOrdinary: async () => {}, fetchImpl: async (_url, options) => {
      posts.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ id: 'must-not-send' }) };
    } });
  assert.equal(reopened.content, content);
  assert.equal(posts.length, 0);
});

test('public CLI uses ordinary invocation identity and restores signal listeners after completion', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const file = path.join(f.dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(f.request));
  const args = { db: f.db, 'request-file': file, 'canonical-cli': f.canonical.executable, 'canonical-state-root': f.canonical.stateRoot };
  const baseline = ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
  let posts = 0;
  const dependencies = { environment: f.canonical.environment,
    resolveInvocationIdentity: () => ({ sessionId: NATIVE, threadId: 'different-task' }),
    fetchImpl: async () => { posts += 1; return { ok: true, json: async () => ({ id: '123456790' }) }; } };
  await assert.rejects(decisionPresent(args, dependencies), /identity does not match/);
  assert.equal(fs.existsSync(f.canonical.stateRoot), false);
  assert.equal(posts, 0);
  dependencies.resolveInvocationIdentity = () => ({ sessionId: NATIVE, threadId: NATIVE });
  const sent = await decisionPresent(args, dependencies);
  assert.equal(sent.messageId, '123456790');
  assert.equal(posts, 1);
  assert.deepEqual(['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name)), baseline);
});

test('request boundary refuses invented fields, invalid vocabulary and oversized files', t => {
  const f = fixture(t);
  assert.throws(() => parseDecisionRequest({ ...f.request, provider: 'other' }), /provider/);
  assert.throws(() => parseDecisionRequest({ ...f.request, generation: '1' }), /generation/);
  assert.throws(() => parseDecisionRequest({ ...f.request, qid: 'caller-owned' }), /unknown.*field/);
  assert.throws(() => parseDecisionRequest({ ...f.request, menu: Array(26).fill('hold') }), /1 to 25/);
  const file = path.join(f.dir, 'oversized.json');
  fs.writeFileSync(file, ' '.repeat(65537));
  assert.throws(() => readDecisionRequest(file), /64 KiB/);
});
