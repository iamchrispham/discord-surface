'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readIntakeRecoveryExpectation } = require('../src/cli/intake-recovery-expectation');
const { CHILD_KILL_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');

const owner = require.resolve('../src/cli/intake-recovery-expectation');
const channel = '1000';
const invalidFile = 'invalid private intake expectation file';
const changed = 'intake expectation file changed';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-expectation-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'expectation.json');
  const proof = {
    requestId: 'incident-1',
    deadlineMs: Date.now() + 300000,
    binding: { channel_id: channel, guild_id: '100', provider: 'codex', native_id: '11111111-1111-1111-1111-111111111111',
      workspace: dir, session_root: null, endpoint: null, category_id: null, conductor_id: null, repo_key: null,
      readiness: 'unavailable', generation: 1, active: 1, updated_at: 'before' },
    watermark: { channel_id: channel, guild_id: '100', last_seen_id: '120', recovered_through_id: null,
      last_accepted_id: '119', state: 'unavailable', gap_from: '100', gap_to: '120',
      detail: 'getaddrinfo ENOTFOUND discord.com', updated_at: 'before' }
  };
  const write = (content, target = file) => fs.writeFileSync(target, content, { mode: 0o600 });
  write(JSON.stringify(proof));
  const read = (target = file) => readIntakeRecoveryExpectation(target, channel);
  assert.equal(read().requestId, proof.requestId, 'the fixture is accepted before any check is exercised');
  return { dir, file, proof, write, read };
}

test('the path must be absolute even when a relative one names an accepted file', t => {
  const f = setup(t);
  const relative = path.relative(process.cwd(), f.file);
  assert.equal(path.isAbsolute(relative), false);
  assert.throws(() => f.read(relative), { message: 'an absolute private intake expectation file is required' });
});

test('a platform without process.getuid, O_NOFOLLOW or O_NONBLOCK refuses before opening the file', t => {
  const f = setup(t);
  const getuid = process.getuid;
  process.getuid = undefined;
  try {
    assert.throws(() => f.read(), { message: 'an absolute private intake expectation file is required' });
  } finally {
    process.getuid = getuid;
  }
  for (const constant of ['O_NOFOLLOW', 'O_NONBLOCK']) {
    const platformFs = { ...fs, constants: { ...fs.constants, [constant]: undefined } };
    const cached = require.cache[owner];
    const load = Module.prototype.require;
    delete require.cache[owner];
    const loader = t.mock.method(Module.prototype, 'require', function(id) {
      return id === 'node:fs' ? platformFs : load.call(this, id);
    });
    let platform;
    try {
      platform = require(owner);
    } finally {
      loader.mock.restore();
      require.cache[owner] = cached;
    }
    assert.notEqual(platform, require(owner));
    assert.throws(() => platform.readIntakeRecoveryExpectation(f.file, channel),
      { message: 'an absolute private intake expectation file is required' }, constant);
  }
});

test('a FIFO is refused without waiting for a writer', { timeout: CHILD_TEST_TIMEOUT_MS }, t => {
  const f = setup(t);
  const fifo = path.join(f.dir, 'expectation.fifo');
  // Sized for a loaded machine: mkfifo can take seconds to start, and a killed probe fails on the timeout instead of the FIFO check.
  const created = spawnSync('mkfifo', ['-m', '600', fifo], { timeout: 15000 });
  assert.equal(created.status, 0, String(created.stderr));
  const script = `try { require(process.argv[1]).readIntakeRecoveryExpectation(process.argv[2], '1000'); }
    catch (error) { process.stdout.write(error.message); }`;
  // No self-exit: an open that blocks on the FIFO also blocks the child's timers, so this limit is what ends it.
  const child = spawnSync(process.execPath, ['-e', script, owner, fifo], { encoding: 'utf8', timeout: CHILD_KILL_MS });
  assert.equal(child.signal, null, 'opening the FIFO blocked');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, invalidFile);
});

test('a descriptor that is not a regular file is refused', t => {
  const f = setup(t);
  const fstat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    const stats = fstat(fd, options);
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { isFile: () => false });
  });
  assert.throws(() => f.read(), { message: invalidFile });
});

test('a file owned by another user is refused', t => {
  const f = setup(t);
  const uid = process.getuid();
  t.mock.method(process, 'getuid', () => uid + 1);
  assert.throws(() => f.read(), { message: invalidFile });
});

test('a file with a second hard link is refused', t => {
  const f = setup(t);
  fs.linkSync(f.file, path.join(f.dir, 'second-link.json'));
  assert.throws(() => f.read(), { message: invalidFile });
});

test('an empty file is refused as a file, not as JSON', t => {
  const f = setup(t);
  f.write('');
  assert.throws(() => f.read(), { message: invalidFile });
});

test('a file larger than 32 KiB is refused and one of exactly 32 KiB is read', t => {
  const f = setup(t);
  const json = JSON.stringify(f.proof);
  f.write(json.padEnd(32768, ' '));
  assert.equal(f.read().requestId, f.proof.requestId);
  f.write(json.padEnd(32769, ' '));
  assert.throws(() => f.read(), { message: invalidFile });
});

test('a short read is refused as a changed file', t => {
  const f = setup(t);
  t.mock.method(fs, 'readSync', () => 0);
  assert.throws(() => f.read(), { message: changed });
});

test('a path swapped to another accepted file during the read is refused', t => {
  const f = setup(t);
  const replacement = path.join(f.dir, 'replacement');
  fs.mkdirSync(replacement);
  f.write(JSON.stringify(f.proof), path.join(replacement, 'expectation.json'));
  const readSync = fs.readSync;
  let swapped = false;
  t.mock.method(fs, 'readSync', (...params) => {
    const count = readSync(...params);
    if (!swapped) {
      swapped = true;
      fs.renameSync(f.dir, f.dir + '-original');
      fs.renameSync(path.join(f.dir + '-original', 'replacement'), f.dir);
      t.after(() => fs.rmSync(f.dir + '-original', { recursive: true, force: true }));
    }
    return count;
  });
  assert.throws(() => f.read(), { message: changed });
  assert.equal(swapped, true);
});

test('malformed JSON and malformed UTF-8 are refused as invalid JSON', t => {
  const f = setup(t);
  f.write('{"requestId":');
  assert.throws(() => f.read(), { message: 'invalid intake expectation JSON' });
  const json = JSON.stringify(f.proof);
  const insideText = json.indexOf('"before"') + '"before'.length;
  f.write(Buffer.concat([Buffer.from(json.slice(0, insideText)), Buffer.from([0xff]), Buffer.from(json.slice(insideText))]));
  assert.throws(() => f.read(), { message: 'invalid intake expectation JSON' });
});
