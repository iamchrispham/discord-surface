'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { SurfaceState, READINESS } = require('../src/state');
const { publishThreadDeadlineRetries } = require('../src/cli/thread-deadline-status');

const CLI = path.resolve(__dirname, '../src/cli.js');
const PRELOAD = path.join(__dirname, 'helpers/gateway-connection-report-cli.cjs');
const TIME_LIMIT = { timeout: 35_000 };
const REPORT_KEY = 'gateway.connection-report';
const PREFIX = ' Discord Gateway ';

function makeStore(bindings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-718-status-'));
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  try {
    const secretFile = path.join(dir, 'fixture.secret');
    fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    state.setConfig({ operatorId: '100', guildId: 'guild-1', secretFile });
    for (let index = 0; index < bindings; index++) {
      const channelId = String(1000 + index);
      state.bind({ channelId, guildId: 'guild-1', provider: 'codex',
        nativeId: `00000000-0000-4000-8000-00000000000${index}`, workspace: dir }, { intakeCutoff: '100' });
      state.setIntakeBaseline(channelId, '100', 'fixture');
      state.markIntakeBoundary(channelId, READINESS.READY);
    }
  } finally { state.close(); }
  return { dir, db };
}

function launch(dir, mode, flags, initialReadBlocked = false) {
  return spawn(process.execPath, [CLI, mode, '--state-dir', dir, ...flags], {
    env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(PRELOAD)}`, DISCORD_SURFACE_LOCK_HELD: '1',
      DISCORD_718_FIXTURE_REPORT_READ_BLOCKED: initialReadBlocked ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe', ...(mode === 'run' ? ['ipc'] : [])]
  });
}

function processStart(pid) {
  return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
}

async function startFixture(t, bindings, sharedDb, initialReadBlocked) {
  const { dir, db } = sharedDb === undefined ? makeStore(bindings)
    : { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'discord-718-status-')), db: sharedDb };
  const child = launch(dir, 'run', ['--db', db], initialReadBlocked);
  const exited = once(child, 'exit');
  const startsAt = processStart(child.pid);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  t.after(async () => {
    if (child.connected) child.send({ action: 'exit' });
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function receive() {
    const reply = await Promise.race([
      once(child, 'message').then(([message]) => message),
      exited.then(result => assert.fail(`Gateway exited early: ${result.join(' ')} ${stderr}`))
    ]);
    assert.ifError(reply.error);
    return reply;
  }
  assert.equal((await receive()).login, true);
  return {
    dir, db,
    async send(request) {
      const response = receive();
      child.send(request);
      return response;
    },
    async rejectLogin() {
      child.send({ action: 'reject-login' });
      assert.deepEqual(await exited, [1, null]);
    },
    async kill() {
      assert.ok(startsAt);
      assert.equal(processStart(child.pid), startsAt);
      assert.equal(child.kill('SIGKILL'), true);
      assert.deepEqual(await exited, [null, 'SIGKILL']);
    }
  };
}

async function statusReport(dir, ...flags) {
  const child = launch(dir, 'status', flags);
  child.stderr.setEncoding('utf8');
  child.stdout.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  assert.deepEqual(await once(child, 'close'), [0, null], stderr);
  return JSON.parse(stdout);
}

async function status(dir, ...flags) {
  return (await statusReport(dir, ...flags)).gateway;
}

async function assertStatus(dir, processState, report, db) {
  for (const flags of [[], ['--all']]) {
    const gateway = await status(dir, ...flags, ...(db === undefined ? [] : ['--db', db]));
    assert.equal(gateway.state, processState);
    assert.deepEqual(gateway.lastConnectionReport, report);
    if (processState === 'running') assert.equal(gateway.connection, 'unverified-live');
  }
}

function reportLines(snapshot) {
  return snapshot.lines.filter(line => line.includes(PREFIX));
}

test('both status modes read the running Gateway thread deadline schedule', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 1);
  await gateway.send({ action: 'ready' });
  const observation = await gateway.send({ action: 'thread-deadline' });
  const expected = [{ threadId: '2000', attempts: 0, nextTryAt: new Date(Date.parse(observation.time) + 60_000).toISOString() }];
  for (const flags of [[], ['--all']]) {
    const report = await statusReport(gateway.dir, ...flags);
    assert.equal(report.gateway.state, 'running');
    assert.deepEqual(report.readiness.threadDeadlineRetries, expected);
  }
  await gateway.send({ action: 'stop' });
  assert.equal((await statusReport(gateway.dir)).readiness.threadDeadlineRetries, undefined);
});

test('both status modes print the exhausted thread recovery command with the selected store flags', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 1);
  await gateway.send({ action: 'ready' });
  await gateway.send({ action: 'thread-deadline' });
  const pidFile = path.join(gateway.dir, 'runtime.pid');
  const runtime = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  const [retry] = runtime.threadDeadlineRetries;
  publishThreadDeadlineRetries(pidFile, runtime, [{
    ...retry, attempts: 10, nextTryAt: null, retriesExhausted: true,
    recoverCommand: 'recover --intake-channel-id 2000'
  }]);
  const command = 'discord-surface recover --intake-channel-id 2000';
  for (const flags of [[], ['--all']]) {
    const report = await statusReport(gateway.dir, ...flags);
    assert.equal(report.readiness.threadDeadlineRetries[0].recoverCommand, `${command} --state-dir='${gateway.dir}'`);
    const explicitDb = await statusReport(gateway.dir, ...flags, '--db', gateway.db);
    assert.equal(explicitDb.readiness.threadDeadlineRetries[0].recoverCommand,
      `${command} --state-dir='${gateway.dir}' --db='${gateway.db}'`);
  }
});

test('both status modes show the dropped connection after its first save retry', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  const initial = await gateway.send({ action: 'ready' });
  const connected = { state: 'connected', since: initial.time, stale: false };
  await assertStatus(gateway.dir, 'running', connected);

  const dropped = await gateway.send({ events: ['shardReconnecting', 'shardReconnecting'], savesBlocked: true });
  await assertStatus(gateway.dir, 'running', connected);

  await gateway.send({ action: 'advance-retry', ms: 999, savesBlocked: false });
  await assertStatus(gateway.dir, 'running', connected);
  const retried = await gateway.send({ action: 'advance-retry', ms: 1 });
  await assertStatus(gateway.dir, 'running', { state: 'disconnected', since: dropped.time, stale: false });
  assert.deepEqual(retried.lines, dropped.lines);
  assert.equal(retried.retry, false);
  assert.equal(retried.timer, true);
});

const FIRST_EVENT_TIME = Date.parse('2026-12-14T20:00:00.000Z');

for (const [name, event, state, leavesReport] of [
  ['ready with a crashed predecessor', 'shardReady', 'connected', true],
  ['disconnect with a crashed predecessor', 'shardReconnecting', 'disconnected', true],
  ['ready with an empty store', 'shardReady', 'connected', false]
]) {
  test(`a locked first ${name} is current in both status modes after retry`, TIME_LIMIT, async t => {
    const predecessor = leavesReport ? await startFixture(t, 0) : undefined;
    let stale;
    if (predecessor) {
      const dropped = await predecessor.send({ action: 'ready', events: ['shardReconnecting'], at: FIRST_EVENT_TIME - 2_000 });
      stale = { state: 'disconnected', since: dropped.time, stale: true };
      await predecessor.kill();
    }
    const gateway = await startFixture(t, 0, predecessor?.db);
    await gateway.send({ action: 'fail-busy-immediately' });
    const lock = new DatabaseSync(gateway.db);
    let observation;
    try {
      lock.exec('BEGIN IMMEDIATE');
      observation = await gateway.send({ events: [event], at: FIRST_EVENT_TIME });
      assert.equal(observation.retry, true);
      assert.match(observation.lines.at(-1), /connection report write failed: database is locked/);
    } finally { lock.close(); }

    await gateway.send({ action: 'ready' });
    await gateway.send({ action: 'advance-retry', ms: 999 });
    await assertStatus(gateway.dir, 'running', stale, gateway.db);
    const retried = await gateway.send({ action: 'advance-retry', ms: 1 });
    await assertStatus(gateway.dir, 'running', { state, since: observation.time, stale: false }, gateway.db);
    assert.equal(retried.retry, false);
  });
}

test('a first retry uses the first readable value when startup and the first save cannot read it', TIME_LIMIT, async t => {
  const first = await startFixture(t, 0);
  const second = await startFixture(t, 0, first.db, true);
  const dropped = await second.send({ events: ['shardReconnecting'], savesBlocked: true, at: FIRST_EVENT_TIME });
  assert.equal(dropped.retry, true);
  const ready = await first.send({ action: 'ready', at: FIRST_EVENT_TIME + 100 });
  await assertStatus(first.dir, 'running', { state: 'connected', since: ready.time, stale: false }, first.db);

  await second.send({ action: 'advance-retry', ms: 1_000, readsBlocked: false, savesBlocked: false });
  await assertStatus(second.dir, 'running', { state: 'disconnected', since: dropped.time, stale: false }, first.db);
});

const FOREIGN_REPORT_SINCE = new Date(FIRST_EVENT_TIME + 100).toISOString();

for (const [name, replaceValue, foreign] of [
  ['an invalid timestamp', report => JSON.stringify({ ...report, since: 'invalid' })],
  ['invalid JSON', () => '{malformed'],
  ['a missing writer', ({ state, since }) => JSON.stringify({ state, since })],
  ['a valid foreign report', report => JSON.stringify({ ...report, state: 'connected', since: FOREIGN_REPORT_SINCE }), true]
]) {
  test(`a locked first ready retries with ${name} in the store`, TIME_LIMIT, async t => {
    const predecessor = await startFixture(t, 0);
    await predecessor.send({ action: 'ready', events: ['shardReconnecting'], at: FIRST_EVENT_TIME - 2_000 });
    const gateway = await startFixture(t, 0, predecessor.db);
    await gateway.send({ action: 'fail-busy-immediately' });
    const lock = new DatabaseSync(gateway.db);
    let ready;
    try {
      lock.exec('BEGIN IMMEDIATE');
      ready = await gateway.send({ events: ['shardReady'], at: FIRST_EVENT_TIME });
      assert.equal(ready.retry, true);
      assert.match(ready.lines.at(-1), /connection report write failed: database is locked/);
      const { value } = lock.prepare('SELECT value FROM meta WHERE key=?').get(REPORT_KEY);
      lock.prepare('UPDATE meta SET value=? WHERE key=?').run(replaceValue(JSON.parse(value)), REPORT_KEY);
      lock.exec('COMMIT');
    } finally { lock.close(); }

    const expected = { state: 'connected', since: foreign ? FOREIGN_REPORT_SINCE : ready.time, stale: Boolean(foreign) };
    const retried = await gateway.send({ action: 'advance-retry', ms: 1_000 });
    assert.equal(retried.retry, false);
    await assertStatus(gateway.dir, 'running', expected, gateway.db);
    if (foreign) await assertStatus(predecessor.dir, 'running', { ...expected, stale: false }, gateway.db);
  });
}

test('a first retry keeps a row written after an empty startup read, and stop leaves it in place', TIME_LIMIT, async t => {
  const first = await startFixture(t, 0);
  const second = await startFixture(t, 0, first.db);
  const ready = await first.send({ action: 'ready', at: FIRST_EVENT_TIME });
  const connected = { state: 'connected', since: ready.time, stale: false };
  const dropped = await second.send({ events: ['shardReconnecting'], savesBlocked: true, at: FIRST_EVENT_TIME + 100 });
  assert.equal(dropped.retry, true);

  const retried = await second.send({ action: 'advance-retry', ms: 1_000, savesBlocked: false });
  assert.equal(retried.retry, false);
  await assertStatus(first.dir, 'running', connected, first.db);
  await second.send({ action: 'stop' });
  await assertStatus(first.dir, 'running', connected, first.db);
});

async function assertForeignReportSurvives(t, readyOffset) {
  const first = await startFixture(t, 0);
  const second = await startFixture(t, 0, first.db);
  const at = Date.parse('2026-12-14T20:00:00.000Z');
  const firstReady = await first.send({ action: 'ready', at });
  const firstReport = { state: 'connected', since: firstReady.time, stale: false };
  await assertStatus(first.dir, 'running', firstReport, first.db);
  await assertStatus(second.dir, 'running', { ...firstReport, stale: true }, first.db);

  const dropped = await first.send({ events: ['shardReconnecting'], savesBlocked: true, at: at + 100 });
  assert.equal(dropped.retry, true);
  const secondReady = await second.send({ action: 'ready', at: at + readyOffset });
  const secondReport = { state: 'connected', since: secondReady.time, stale: false };
  const expectedInFirst = { ...secondReport, stale: true };
  const retried = await first.send({ action: 'advance-retry', ms: 1_000, savesBlocked: false });
  await assertStatus(second.dir, 'running', secondReport, first.db);
  await assertStatus(first.dir, 'running', expectedInFirst, first.db);
  assert.equal(retried.retry, false);

  const refreshed = await first.send({ action: 'advance', hours: 1 });
  assert.match(reportLines(refreshed).at(-1), /still disconnected for 1h/);
  await assertStatus(second.dir, 'running', secondReport, first.db);
  await first.send({ action: 'stop' });
  await assertStatus(second.dir, 'running', secondReport, first.db);
}

for (const [clock, readyOffset] of [['backward', 50], ['forward', 200], ['equal', 100]]) {
  test(`an older retry and hourly refresh preserve another Gateway report with the clock ${clock}`, TIME_LIMIT,
    t => assertForeignReportSurvives(t, readyOffset));
}

for (const previous of ['its own', 'missing']) {
  test(`a retry saves when the stored report is ${previous}`, TIME_LIMIT, async t => {
    const first = await startFixture(t, 0);
    const second = await startFixture(t, 0, first.db);
    const at = Date.parse('2026-12-14T20:00:00.000Z');
    await second.send({ action: 'ready', at });
    if (previous === 'its own') await first.send({ action: 'ready', at });
    const dropped = await first.send({ events: ['shardReconnecting'], savesBlocked: true, at: at + 100 });
    assert.equal(dropped.retry, true);
    if (previous === 'missing') await second.send({ action: 'stop' });

    const retried = await first.send({ action: 'advance-retry', ms: 1_000, savesBlocked: false });
    assert.equal(retried.retry, false);
    const firstReport = { state: 'disconnected', since: dropped.time, stale: false };
    await assertStatus(first.dir, 'running', firstReport, first.db);
    await assertStatus(second.dir, 'running', { ...firstReport, stale: true }, first.db);
    await first.send({ action: 'stop' });
    await assertStatus(first.dir, 'running', undefined, first.db);
  });
}

for (const bindings of [0, 1, 3]) {
  test(`24 hours disconnected with ${bindings} bindings`, TIME_LIMIT, async t => {
    const gateway = await startFixture(t, bindings);
    const initial = await gateway.send({ action: 'ready' });
    assert.deepEqual(reportLines(initial), [`${initial.time}${PREFIX}ready`]);
    const duplicateReady = await gateway.send({ events: ['shardReady'] });
    assert.deepEqual(reportLines(duplicateReady), reportLines(initial));
    await assertStatus(gateway.dir, 'running', { state: 'connected', since: initial.time, stale: false });

    const dropped = await gateway.send({ events: ['shardReconnecting', 'shardReconnecting', 'shardReconnecting'] });
    assert.equal(dropped.timer, true);
    assert.deepEqual(reportLines(dropped).slice(1), [`${dropped.time}${PREFIX}disconnected`]);
    const disconnected = { state: 'disconnected', since: dropped.time, stale: false };
    await assertStatus(gateway.dir, 'running', disconnected);

    const later = await gateway.send({ action: 'advance', hours: 24 });
    const repeats = reportLines(later).slice(2);
    assert.equal(repeats.length, 24);
    assert.deepEqual(repeats.map(line => line.match(/for (\d+)h/)[1]), Array.from({ length: 24 }, (_, i) => String(i + 1)));
    await assertStatus(gateway.dir, 'running', disconnected);

    const reconnected = await gateway.send({ events: ['shardReady', 'shardReady'] });
    assert.deepEqual(reportLines(reconnected).slice(26), [`${reconnected.time}${PREFIX}ready`]);
    assert.equal(reconnected.timer, false);
    await assertStatus(gateway.dir, 'running', { state: 'connected', since: reconnected.time, stale: false });
    const after = await gateway.send({ action: 'advance', hours: 1 });
    assert.deepEqual(reportLines(after), reportLines(reconnected));
  });
}

test('a disconnect during login survives login completion and a resume alone clears it', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  await assertStatus(gateway.dir, 'running', undefined);
  const dropped = await gateway.send({ events: ['shardReconnecting'] });
  const login = await gateway.send({ action: 'ready' });
  assert.deepEqual(reportLines(login), [`${dropped.time}${PREFIX}disconnected`]);
  await assertStatus(gateway.dir, 'running', { state: 'disconnected', since: dropped.time, stale: false });
  const resume = await gateway.send({ events: ['shardResume', 'resume'] });
  assert.deepEqual(reportLines(resume).slice(1), [`${resume.time}${PREFIX}ready`]);
  assert.equal(resume.timer, false);
  await assertStatus(gateway.dir, 'running', { state: 'connected', since: resume.time, stale: false });
});

test('failed login never creates a ready report', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  await assertStatus(gateway.dir, 'running', undefined);
  await gateway.rejectLogin();
  await assertStatus(gateway.dir, 'stopped', undefined);
});

test('clean stop cancels a disconnected repeat and removes the row', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  await gateway.send({ action: 'ready', events: ['shardReconnecting'] });
  const stopped = await gateway.send({ action: 'stop' });
  assert.equal(stopped.timer, false);
  const after = await gateway.send({ action: 'advance', hours: 1, events: ['shardReconnecting'] });
  assert.deepEqual(reportLines(after), reportLines(stopped));
  await assertStatus(gateway.dir, 'running', undefined);
});

test('clean stop cancels a pending report retry', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  await gateway.send({ action: 'ready' });
  const dropped = await gateway.send({ events: ['shardReconnecting'], savesBlocked: true });
  assert.equal(dropped.retry, true);

  const stopped = await gateway.send({ action: 'stop' });
  assert.equal(stopped.retry, false);
  assert.equal(stopped.timer, false);
  const after = await gateway.send({ action: 'advance-retry', ms: 1_000, savesBlocked: false });
  assert.deepEqual(after.lines, stopped.lines);
  await assertStatus(gateway.dir, 'running', undefined);
});

test('after SIGKILL both status modes show the stale observation from the dead Gateway', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  const dropped = await gateway.send({ action: 'ready', events: ['shardReconnecting'] });
  await gateway.kill();
  await assertStatus(gateway.dir, 'stale', { state: 'disconnected', since: dropped.time, stale: true });
  fs.unlinkSync(path.join(gateway.dir, 'runtime.pid'));
  await assertStatus(gateway.dir, 'stopped', { state: 'disconnected', since: dropped.time, stale: true });
});

test('status ignores a malformed report from its store', TIME_LIMIT, async t => {
  const gateway = await startFixture(t, 0);
  await gateway.send({ action: 'ready' });
  const state = new SurfaceState(gateway.db);
  try {
    state.db.prepare('UPDATE meta SET value=? WHERE key=?').run('{malformed', REPORT_KEY);
  } finally { state.close(); }
  await assertStatus(gateway.dir, 'running', undefined);
});

test('CLI Gateway output and process fallbacks use their existing owners', () => {
  const root = path.resolve(__dirname, '..');
  const files = ['src/cli.js', ...['src/cli', 'src/ordinary-bind'].flatMap(dir =>
    fs.readdirSync(path.join(root, dir), { recursive: true }).filter(file => /\.[jt]s$/.test(file))
      .map(file => path.join(dir, file)))];
  const outputs = files.flatMap(file => fs.readFileSync(path.join(root, file), 'utf8').split('\n')
    .filter(line => /\b(?:gateway|connection|lastConnectionReport):/.test(line) && !line.includes('run({ gateway: getGateway'))
    .map(line => [file, line.trim()]));
  assert.deepEqual(outputs.filter(([file]) => file !== 'src/cli/gateway-process.js'), [
    ['src/cli.js', 'print({ config, gateway: state.gatewayStatusWithConnectionReport(runtime), readiness, bindings, held, heldSessions,']
  ]);
});
