'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SurfaceState } = require('../src/state');
const { openStore, refuseNonRegularStoreFiles } = require('../src/state/store-open');
const { recordPid, settleAll, startFifoWriter } = require('./helpers/store-fifo-swap.cjs');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const PRELOAD = path.join(__dirname, 'helpers', 'store-open-preload.cjs');
// A refused open returns long before this, and a command still blocked on the FIFO then is freed by its writer.
const HOLD_MS = 8000;
const PATHS = ['', '-journal', '-wal'];
const MODES = ['600', '400'];
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEX_')));

function cli(args, { env = {}, input = '' } = {}) {
  const started = Date.now();
  const child = spawn(process.execPath, ['--require', PRELOAD, CLI, ...args],
    { cwd: ROOT, env: { ...ENV, ...env }, timeout: 30000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'pipe'] });
  recordPid(child.pid);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr, elapsedMs: Date.now() - started }));
  });
}

// Its real path, since a refusal names the file SQLite opens and the temp folder can sit behind a link (/var on macOS).
function folder(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'store-open-fifo-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function store(t, configured = false) {
  const dir = folder(t);
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  if (configured) {
    state.setConfig({ operatorId: 'operator-1', guildId: 'guild-1', secretFile: path.join(dir, 'discord.secret') });
    fs.writeFileSync(path.join(dir, 'discord.secret'), 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  }
  state.close();
  return { dir, db };
}

// SQLite reads the journal and write-ahead log beside real.sqlite, which the refusal names by its resolved folder.
function linkedStore(t) {
  const { dir, db } = store(t);
  fs.renameSync(db, path.join(dir, 'real.sqlite'));
  fs.symlinkSync('real.sqlite', db);
  return { dir, db, real: path.join(fs.realpathSync(dir), 'real.sqlite') };
}

// Name, type, mode and size of everything in the folder, so a refused open is seen to create, change and remove nothing.
function listing(dir) {
  return fs.readdirSync(dir).sort().map(name => {
    const stat = fs.lstatSync(path.join(dir, name));
    const type = stat.isSymbolicLink() ? 'link' : stat.isFIFO() ? 'fifo' : stat.isDirectory() ? 'dir' : 'file';
    return `${name.replace(/(compact-(?:copy-)?)[0-9TZ-]+$/, '$1<time>')} ${type} ${(stat.mode & 0o777).toString(8)} ${type === 'file' ? stat.size : '-'}`;
  });
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function placeFifo(file, mode) {
  fs.rmSync(file, { force: true });
  execFileSync('mkfifo', ['-m', mode, file]);
}

const refusal = file => `the store could not be opened: ${file} is a FIFO, not a regular file`;

const COURIER_NATIVE = '01a27000-0000-7000-8000-000000000701';
const COMMANDS = {
  'peer-result': { args: dir => ['peer-result', '--state-dir', dir, '--provider', 'codex', '--correlation-id', 'fifo'] },
  status: { args: dir => ['status', '--state-dir', dir] },
  'courier-guard': { args: dir => ['courier-guard', '--state-dir', dir, '--courier-route-id', 'route-1'], input: '{}', status: 2, bare: true },
  'courier-input': {
    args: dir => ['courier-input', '--db', path.join(dir, 'surface.sqlite'), '--courier-route-id', 'route-1',
      '--message-id', 'message-1', '--attempt-id', 'attempt-1', '--native-id', COURIER_NATIVE],
    env: { CODEX_SESSION_ID: COURIER_NATIVE, CODEX_THREAD_ID: COURIER_NATIVE }
  },
  start: { args: dir => ['start', '--state-dir', dir] },
  run: { args: dir => ['run', '--state-dir', dir], env: { DISCORD_SURFACE_LOCK_HELD: '1' } },
  'compact-store': { args: dir => ['compact-store', '--state-dir', dir] },
  'compact-store --swap': { args: dir => ['compact-store', '--state-dir', dir, '--swap'] },
  'recover --resolution hold_released': { args: dir => ['recover', '--state-dir', dir, '--message-id', '101', '--resolution', 'hold_released'] }
};

// The command's log of what it asked Node to create, kept beside the store's folder so the folder listing ignores it.
function createdLog(t, dir) {
  const log = `${dir}.created`;
  t.after(() => fs.rmSync(log, { force: true }));
  return { log, read: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
}

async function refusedAtOnce(t, name, suffix, mode, linked) {
  const command = COMMANDS[name];
  const { dir, db, real = db } = linked ? linkedStore(t) : store(t);
  const created = createdLog(t, dir);
  const file = `${real}${suffix}`;
  placeFifo(file, mode);
  const bytes = suffix ? sha256(db) : null;
  const before = listing(dir);
  const writer = startFifoWriter(file, HOLD_MS);
  const result = await cli(command.args(dir), { env: { ...command.env, DISCORD_SURFACE_TEST_CREATED_LOG: created.log }, input: command.input });
  const after = listing(dir);
  writer.writeNow();
  assert.equal(await writer.result, 'no-reader', `${name} was still waiting on a mode ${mode} FIFO at ${file}`);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, command.status ?? 1, result.stderr);
  assert.equal(result.stderr, `${command.bare ? '' : 'discord-surface: '}${refusal(file)}\n`);
  assert.deepEqual(after, before, 'the refused open changed the folder');
  assert.equal(created.read(), '', 'the refused open created a file, even if it removed it again');
  if (bytes) assert.equal(sha256(db), bytes, 'the refused open changed the store');
}

for (const name of Object.keys(COMMANDS)) {
  test(`${name} refuses a store, journal or write-ahead log that is a FIFO at once, behind a link to the store too, names it and changes nothing`, async t => {
    await settleAll(PATHS.flatMap(suffix => MODES.flatMap(mode => [false, true].map(linked => refusedAtOnce(t, name, suffix, mode, linked)))));
  });
}

test('a FIFO beside the name of a link to the store does not refuse the store behind it, for any command', async t => {
  await settleAll(Object.entries(COMMANDS).map(async ([name, command]) => {
    const outcome = async withFifo => {
      const { dir, db } = linkedStore(t);
      const fifo = `${db}-journal`;
      if (withFifo) placeFifo(fifo, '600');
      const writer = withFifo ? startFifoWriter(fifo, HOLD_MS) : null;
      const result = await cli(command.args(dir), { env: command.env, input: command.input });
      writer?.writeNow();
      const files = listing(dir).filter(row => !row.startsWith('surface.sqlite-journal ')).map(row => row.split(' ').slice(0, 3).join(' '));
      const stderr = result.stderr.split(fs.realpathSync(dir)).join('<dir>').split(dir).join('<dir>');
      return { status: result.status, signal: result.signal, stderr, files, writer: await writer?.result };
    };
    const beside = await outcome(true);
    assert.equal(beside.writer, 'no-reader', `${name} opened the FIFO beside the link`);
    if (name === 'compact-store --swap') {
      // The swap refuses anything at the -journal beside the name it renames over, as it does on main.
      assert.equal(beside.stderr, 'discord-surface: <dir>/surface.sqlite-journal exists; nothing was replaced\n');
      return;
    }
    const plain = await outcome(false);
    assert.deepEqual({ ...beside, writer: undefined }, { ...plain, writer: undefined }, `${name} treated the store behind the link differently`);
  }));
});

// Each layout returns where it wants the FIFO and the file the refusal must name, which is the one SQLite would read.
const LINK_LAYOUTS = {
  'a chain of two links': (dir, db) => {
    new SurfaceState(path.join(dir, 'real.sqlite')).close();
    fs.symlinkSync('real.sqlite', path.join(dir, 'middle.sqlite'));
    fs.symlinkSync('middle.sqlite', db);
    const journal = path.join(fs.realpathSync(dir), 'real.sqlite-journal');
    return { fifo: journal, named: journal };
  },
  'a relative link into another folder': (dir, db, other) => {
    new SurfaceState(path.join(other, 'real.sqlite')).close();
    fs.symlinkSync(path.join('..', path.basename(other), 'real.sqlite'), db);
    const journal = path.join(fs.realpathSync(other), 'real.sqlite-journal');
    return { fifo: journal, named: journal };
  },
  'a link that leads nowhere': (dir, db) => {
    fs.symlinkSync('missing.sqlite', db);
    const journal = path.join(fs.realpathSync(dir), 'missing.sqlite-journal');
    return { fifo: journal, named: journal };
  },
  'a journal that links to a FIFO': (dir, db, other) => {
    new SurfaceState(db).close();
    fs.symlinkSync(path.join(other, 'elsewhere.fifo'), `${db}-journal`);
    return { fifo: path.join(other, 'elsewhere.fifo'), named: `${db}-journal` };
  }
};

test('status follows a chain of links, a relative link into another folder and a link that leads nowhere to the journal SQLite reads, and refuses a journal that links to a FIFO', async t => {
  await settleAll(Object.entries(LINK_LAYOUTS).map(async ([label, make]) => {
    const dir = folder(t);
    const other = folder(t);
    const db = path.join(dir, 'surface.sqlite');
    const { fifo, named } = make(dir, db, other);
    placeFifo(fifo, '400');
    const before = [listing(dir), listing(other)];
    const writer = startFifoWriter(fifo, HOLD_MS);
    const result = await cli(['status', '--state-dir', dir]);
    const after = [listing(dir), listing(other)];
    writer.writeNow();
    assert.equal(await writer.result, 'no-reader', `${label}: status was still waiting on the FIFO`);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    assert.equal(result.stderr, `discord-surface: ${refusal(named)}\n`, label);
    assert.deepEqual(after, before, `${label}: the refused open changed a folder`);
  }));
});

const dirAt = (...parts) => { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
const linkAt = (at, target) => { fs.symlinkSync(target, at); return at; };
function chainAt(dir, length, last) {
  for (let i = 1; i < length; i += 1) linkAt(path.join(dir, `l${i}`), `l${i + 1}`);
  linkAt(path.join(dir, `l${length}`), last);
  return linkAt(path.join(dir, 'surface.sqlite'), 'l1');
}

// Each shape builds a store in r and returns its path as SQLite is given it. A new way of writing the path is a new row.
const OPENED_SHAPES = {
  'a plain file': r => path.join(dirAt(r, 's'), 'surface.sqlite'),
  'a link in the same folder': r => linkAt(path.join(dirAt(r, 's'), 'surface.sqlite'), 'real.sqlite'),
  'a chain of three links': r => chainAt(dirAt(r, 's'), 2, 'real.sqlite'),
  'a relative target into another folder': r => { dirAt(r, 'o'); return linkAt(path.join(dirAt(r, 's'), 'surface.sqlite'), '../o/real.sqlite'); },
  'a target with .. after a folder link': r => {
    dirAt(r, 'actual', 'nested');
    linkAt(path.join(dirAt(r, 's'), 'redirect'), '../actual/nested');
    return linkAt(path.join(r, 's', 'surface.sqlite'), 'redirect/../real.sqlite');
  },
  'a target with .. after a link to a folder in another tree': r => {
    linkAt(path.join(dirAt(r, 'D'), 'd'), dirAt(r, 'X', 'deep', 'inner'));
    return linkAt(path.join(r, 'D', 'surface.sqlite'), 'd/../real.sqlite');
  },
  'a target with . parts and doubled slashes': r => { dirAt(r, 's', 'sub'); return linkAt(path.join(r, 's', 'surface.sqlite'), './sub//./real.sqlite'); },
  'a target with a trailing slash': r => { dirAt(r, 's', 'sub'); return linkAt(path.join(r, 's', 'surface.sqlite'), 'sub/real.sqlite/'); },
  'an absolute target': r => linkAt(path.join(dirAt(r, 's'), 'surface.sqlite'), path.join(dirAt(r, 'o'), 'real.sqlite')),
  'a store path whose middle folder is a link': r => { dirAt(r, 'realdir'); return `${linkAt(path.join(r, 'm'), 'realdir')}/surface.sqlite`; },
  'a store path with .. after a folder link': r => { dirAt(r, 'a', 'b'); return `${linkAt(path.join(r, 'm'), 'a/b')}/../surface.sqlite`; },
  'a middle folder link whose target has .. after a folder link': r => {
    linkAt(path.join(r, 'redirect'), path.relative(r, dirAt(r, 'actual', 'nested')));
    return `${linkAt(path.join(r, 'm'), 'redirect/..')}/surface.sqlite`;
  },
  'a link that leads nowhere': r => linkAt(path.join(dirAt(r, 's'), 'surface.sqlite'), 'missing.sqlite'),
  'a chain whose last link leads nowhere': r => chainAt(dirAt(r, 's'), 1, 'missing.sqlite'),
  'a link that leads nowhere through .. after a folder link': r => {
    dirAt(r, 'actual', 'nested');
    linkAt(path.join(dirAt(r, 's'), 'redirect'), '../actual/nested');
    return linkAt(path.join(r, 's', 'surface.sqlite'), 'redirect/../missing.sqlite');
  },
  'a chain of 45 links, more than the kernel follows in one lookup': r => chainAt(dirAt(r, 's'), 44, 'real.sqlite'),
  'a store path whose middle folder is a chain of 45 links': r => {
    dirAt(r, 'realdir');
    const chain = dirAt(r, 'c');
    for (let i = 1; i < 45; i += 1) linkAt(path.join(chain, `l${i}`), `l${i + 1}`);
    linkAt(path.join(chain, 'l45'), '../realdir');
    return path.join(chain, 'l1', 'surface.sqlite');
  }
};
const UNOPENED_SHAPES = {
  'a link whose target folder does not exist': r => linkAt(path.join(dirAt(r, 's'), 'surface.sqlite'), 'nofolder/real.sqlite'),
  'a loop of two links': r => chainAt(dirAt(r, 's'), 1, 'surface.sqlite'),
  'a link into a folder without search permission': r => {
    const closed = dirAt(r, 'closed');
    fs.writeFileSync(path.join(closed, 'real.sqlite'), '');
    fs.chmodSync(closed, 0o600);
    return linkAt(path.join(dirAt(r, 's'), 'surface.sqlite'), '../closed/real.sqlite');
  }
};

// Every name under dir, links not followed, so SQLite's journal is found where it is and every link is a name on the way.
function namesUnder(dir, found = []) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return found; }
  for (const name of names) {
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch { continue; }
    found.push({ file, link: stat.isSymbolicLink() });
    if (stat.isDirectory()) namesUnder(file, found);
  }
  return found;
}

// A -journal beside each link, beside each link's target read as text, and beside the store path read as text, except
// where one of them is the journal SQLite uses.
function unrelatedJournals(r, db, journal) {
  const links = namesUnder(r).filter(entry => entry.link).map(entry => entry.file);
  const names = [path.resolve(db), ...links, ...links.map(link => path.resolve(path.dirname(link), fs.readlinkSync(link)))];
  const landsAt = file => path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
  return [...new Set(names.map(name => `${name}-journal`))].filter(file => {
    if (!file.startsWith(`${r}${path.sep}`)) return false;
    try { fs.accessSync(path.dirname(file), fs.constants.W_OK | fs.constants.X_OK); } catch { return false; }
    return landsAt(file) !== journal;
  });
}

test('the check names the journal and write-ahead log SQLite uses for every way of writing the store path, measured by a write through it', async t => {
  for (const [label, make] of Object.entries(OPENED_SHAPES)) await t.test(label, () => {
    const r = folder(t);
    const db = make(r);
    const sqlite = new DatabaseSync(db);
    let journals;
    try {
      sqlite.exec('CREATE TABLE IF NOT EXISTS shape (x); BEGIN; INSERT INTO shape VALUES (1);');
      journals = namesUnder(r).map(entry => entry.file).filter(file => file.endsWith('-journal'));
      sqlite.exec('COMMIT');
    } finally { sqlite.close(); }
    assert.equal(journals.length, 1, `${label}: SQLite wrote ${journals.join(', ') || 'no journal'}`);
    const [journal] = journals;
    const store = journal.slice(0, -'-journal'.length);
    const unrelated = unrelatedJournals(r, db, journal);
    // A store at each name the path gives when read as text, for a check that resolves it that way to stop at.
    for (const file of unrelated) {
      try { fs.writeFileSync(file.slice(0, -'-journal'.length), '', { flag: 'wx' }); } catch {}
      placeFifo(file, '600');
    }
    for (const when of ['with the store', 'before the store exists']) {
      if (when === 'before the store exists') fs.rmSync(store);
      assert.doesNotThrow(() => refuseNonRegularStoreFiles(db), `${label} ${when}: refused for one of ${unrelated.join(', ')}`);
      for (const file of [journal, `${store}-wal`]) {
        placeFifo(file, '600');
        assert.throws(() => refuseNonRegularStoreFiles(db), { message: refusal(file) }, `${label} ${when}`);
        fs.rmSync(file);
      }
    }
  });
  for (const [label, make] of Object.entries(UNOPENED_SHAPES)) await t.test(label, () => {
    const r = folder(t);
    try {
      const db = make(r);
      assert.throws(() => new DatabaseSync(db).close(), /unable to open database file/, label);
      const unrelated = unrelatedJournals(r, db, null);
      for (const file of unrelated) placeFifo(file, '600');
      assert.doesNotThrow(() => refuseNonRegularStoreFiles(db), `${label}: refused for one of ${unrelated.join(', ')}`);
    } finally {
      if (fs.existsSync(path.join(r, 'closed'))) fs.chmodSync(path.join(r, 'closed'), 0o700);
    }
  });
});

test('an open of an existing store opens the file SQLite opens for every way of writing its path, and never creates one', async t => {
  for (const [label, make] of Object.entries(OPENED_SHAPES)) await t.test(label, () => {
    const r = folder(t);
    const db = make(r);
    new DatabaseSync(db).close();
    const sqlite = openStore(db, { existingOnly: true });
    let journals;
    try {
      sqlite.exec('CREATE TABLE IF NOT EXISTS shape (x); BEGIN; INSERT INTO shape VALUES (1);');
      journals = namesUnder(r).map(entry => entry.file).filter(file => file.endsWith('-journal'));
      sqlite.exec('COMMIT');
    } finally { sqlite.close(); }
    assert.equal(journals.length, 1, `${label}: the open wrote ${journals.join(', ') || 'no journal'}`);
    const store = journals[0].slice(0, -'-journal'.length);
    fs.rmSync(store);
    const before = namesUnder(r).map(entry => entry.file);
    assert.throws(() => openStore(db, { existingOnly: true }).close(), /unable to open database file/, label);
    assert.deepEqual(namesUnder(r).map(entry => entry.file), before, `${label}: the open of a missing store created a file`);
  });
});

const HELD_NATIVE = '01a27000-0000-7000-8000-000000000702';

// One uncertain delivery, which is the hold `recover --resolution hold_released` releases.
function holdMessage(db, workspace) {
  const state = new SurfaceState(db);
  try {
    state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile: path.join(workspace, 'unused.secret') });
    state.bind({ channelId: '1000', guildId: 'guild', provider: 'codex', nativeId: HELD_NATIVE, workspace }, { intakeCutoff: '0' });
    assert.equal(state.acceptDiscordMessage({ id: '101', channelId: '1000', guildId: 'guild', authorId: 'operator', content: 'held', isBot: false },
      { ready: true }).accepted, true);
    assert.equal(state.claimDispatch('101').claimed, true);
    state.markUncertain('101', new Error('transport lost confirmation'));
  } finally { state.close(); }
}

const released = store => {
  const state = new SurfaceState(store, { readOnly: true });
  try { return state.listReceiptsOfKind('uncertain-hold-released').map(row => row.discord_id); } finally { state.close(); }
};

const releaseHold = (r, db) => cli(['recover', '--state-dir', r, '--db', db, '--message-id', '101', '--resolution', 'hold_released']);

// A FIFO at the journal SQLite would read is refused by that name, and one beside any other name on the way is not read.
async function releasesThrough(r, db, label) {
  const stores = namesUnder(r).filter(entry => !entry.link && entry.file.endsWith('.sqlite')).map(entry => entry.file);
  assert.equal(stores.length, 1, `${label}: stores ${stores.join(', ')}`);
  const [store] = stores;
  const journal = `${store}-journal`;
  for (const file of unrelatedJournals(r, db, journal)) {
    try { fs.writeFileSync(file.slice(0, -'-journal'.length), '', { flag: 'wx' }); } catch {}
    placeFifo(file, '600');
  }
  placeFifo(journal, '600');
  const writer = startFifoWriter(journal, HOLD_MS);
  const refused = await releaseHold(r, db);
  writer.writeNow();
  assert.equal(await writer.result, 'no-reader', `${label}: the release was still waiting on the journal FIFO`);
  assert.equal(refused.status, 1, `${label}: ${refused.stderr}`);
  assert.equal(refused.stderr, `discord-surface: ${refusal(journal)}\n`, label);
  fs.rmSync(journal);
  const links = namesUnder(r).filter(entry => entry.link).map(entry => entry.file);
  const result = await releaseHold(r, db);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.ok(JSON.parse(result.stdout).holdReleasedAt, label);
  assert.deepEqual(released(store), ['101'], `${label}: the hold was not released in the store SQLite opens`);
  assert.deepEqual(namesUnder(r).filter(entry => entry.link).map(entry => entry.file), links, `${label}: a link changed`);
}

test('a hold release refuses a missing store and creates neither it nor its folder', async t => {
  const r = folder(t);
  const missing = path.join(r, 'missing');
  const result = await releaseHold(missing, path.join(missing, 'surface.sqlite'));
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, 'discord-surface: state database is missing\n');
  assert.deepEqual(fs.readdirSync(r), []);
});

test('a hold release through a linked folder, a `..` after a link and a linked store file releases the hold in the store SQLite opens', async t => {
  for (const label of ['a store path whose middle folder is a link', 'a target with .. after a folder link', 'a relative target into another folder']) {
    await t.test(label, async () => {
      const r = folder(t);
      const db = OPENED_SHAPES[label](r);
      holdMessage(db, r);
      await releasesThrough(r, db, label);
    });
  }
});

test('a hold release opens the store named by a folder with a space, a %, a ?, a # and a non-ASCII character', async t => {
  const r = folder(t);
  const db = path.join(dirAt(r, 'a b%25?c#dé'), 'surface.sqlite');
  holdMessage(db, r);
  await releasesThrough(r, db, 'special characters');
});

test('the Gateway refuses its store at start and at every restart without a step toward Discord, and starts once it is repaired', async t => {
  const { dir, db } = store(t, true);
  const journal = `${db}-journal`;
  const marker = path.join(dir, 'client-marker');
  const created = createdLog(t, dir);
  const env = { DISCORD_SURFACE_LOCK_HELD: '1', DISCORD_SURFACE_TEST_CLIENT_MARKER: marker };
  for (const mode of MODES) {
    for (const attempt of ['start', 'restart']) {
      // Placed again for each attempt, because the writer makes the FIFO writable to open it.
      placeFifo(journal, mode);
      const before = listing(dir);
      const writer = startFifoWriter(journal, HOLD_MS);
      const result = await cli(['run', '--state-dir', dir], { env: { ...env, DISCORD_SURFACE_TEST_CREATED_LOG: created.log } });
      const after = listing(dir);
      writer.writeNow();
      assert.equal(await writer.result, 'no-reader', `the ${attempt} was still waiting on the FIFO`);
      assert.equal(result.status, 1, `${attempt}: ${result.stderr}`);
      assert.equal(result.stderr, `discord-surface: ${refusal(journal)}\n`, attempt);
      assert.deepEqual(after, before, `the ${attempt} left a pid file, a lock or another change behind`);
      assert.equal(created.read(), '', `the ${attempt} created a file, even if it removed it again`);
      assert.equal(fs.existsSync(marker), false, `the ${attempt} took a step toward Discord`);
    }
  }
  fs.rmSync(journal);
  const repaired = await cli(['run', '--state-dir', dir], { env });
  assert.equal(repaired.status, 1, repaired.stderr);
  assert.match(repaired.stderr, /the fixture stops before Discord/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'client', 'the repaired start did not reach its Discord client');
  assert.equal(fs.existsSync(path.join(dir, 'runtime.pid')), false);
});

const TARGETS = { copy: 'surface.sqlite.compact-copy-<time>', compacted: 'surface.sqlite.compact-<time>' };

// With elsewhere, the target is a link to a FIFO of the same name in that folder.
test('compact-store refuses a FIFO, or a link to one, at the target of its copy or its compacted copy at once and leaves it and the store as they were', async t => {
  const cases = Object.keys(TARGETS).flatMap(target => MODES.flatMap(mode => ['check', 'create'].flatMap(at => [false, true].map(linked => ({ target, mode, at, linked })))));
  await settleAll(cases.map(async ({ target, mode, at, linked }) => {
    const { dir, db } = store(t);
    const elsewhere = linked ? folder(t) : undefined;
    const bytes = sha256(db);
    const prefix = `${target === 'copy' ? 'surface.sqlite.compact-copy-' : 'surface.sqlite.compact-'}`;
    const writer = startFifoWriter(`${path.join(elsewhere ?? dir, prefix)}*`, HOLD_MS, 20000);
    const result = await cli(['compact-store', '--state-dir', dir],
      { env: { DISCORD_SURFACE_TEST_FIFO_TARGET: JSON.stringify({ target, mode, at, elsewhere }) } });
    writer.writeNow();
    const label = `${target} ${mode} at its ${at}${linked ? ' behind a link' : ''}`;
    assert.equal(await writer.result, 'no-reader', `${label}: compact-store was still waiting on the FIFO`);
    const name = fs.readdirSync(dir).find(entry => entry.startsWith(prefix));
    assert.ok(name, `${label}: nothing was placed`);
    const file = path.join(dir, name);
    const fifo = path.join(elsewhere ?? dir, name);
    assert.ok(fs.lstatSync(fifo).isFIFO(), `${label}: the FIFO is gone`);
    assert.equal(result.signal, null, `${label}: ${result.stderr}`);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    const why = at === 'check' ? refusal(fifo) : 'EEXIST';
    assert.equal(result.stderr, `discord-surface: ${file} could not be created (${why}); nothing was replaced\n`, label);
    assert.equal(sha256(db), bytes, `${label}: the store changed`);
    assert.deepEqual(listing(dir).map(row => row.split(' ').slice(0, 2).join(' ')), ['surface.sqlite file', `${TARGETS[target]} ${linked ? 'link' : 'fifo'}`],
      `${label}: the refused target was removed, or a lock or copy was left`);
  }));
});

test('a directory, a socket or a link to a FIFO at the store path is refused and named', async t => {
  const { dir, db } = store(t);
  const cases = {
    directory: [() => fs.mkdirSync(db), 'a directory'],
    socket: [() => new Promise((resolve, reject) => {
      const server = net.createServer().once('error', reject);
      server.listen(db, () => { server.unref(); t.after(() => server.close()); resolve(); });
    }), 'a socket'],
    'link to a FIFO': [() => { execFileSync('mkfifo', ['-m', '400', `${db}.fifo`]); fs.symlinkSync(`${db}.fifo`, db); }, 'a FIFO']
  };
  for (const [name, [make, kind]] of Object.entries(cases)) {
    fs.rmSync(db, { recursive: true, force: true });
    fs.rmSync(`${db}.fifo`, { force: true });
    await make();
    const before = listing(dir);
    const named = name === 'link to a FIFO' ? `${db}.fifo` : db;
    assert.throws(() => new SurfaceState(db), { message: `the store could not be opened: ${named} is ${kind}, not a regular file` }, name);
    assert.deepEqual(listing(dir), before, name);
  }
});

test('a store that does not exist yet, one behind a link and a journal left by an interrupted write still open', async t => {
  const { dir } = store(t);
  const fresh = path.join(dir, 'fresh', 'surface.sqlite');
  new SurfaceState(fresh).close();
  assert.ok(fs.lstatSync(fresh).isFile(), 'a first run did not create its store');

  const linked = path.join(dir, 'linked.sqlite');
  fs.symlinkSync(fresh, linked);
  new SurfaceState(linked).close();

  // The child ends itself mid-write once its changed pages are on disk, leaving the journal SQLite must roll back.
  const db = path.join(dir, 'surface.sqlite');
  const state = new SurfaceState(db);
  state.setConfig({ operatorId: 'operator-1', guildId: 'guild-1', secretFile: path.join(dir, 'discord.secret') });
  state.close();
  const interrupted = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size = 1; BEGIN; CREATE TABLE filler (value TEXT); UPDATE config SET value = 'interrupted';");
    const insert = db.prepare('INSERT INTO filler VALUES (?)');
    for (let row = 0; row < 2000; row++) insert.run('x'.repeat(500));
    process.kill(process.pid, 'SIGKILL');
  `, db], { stdio: 'ignore', timeout: 20000, killSignal: 'SIGKILL' });
  recordPid(interrupted.pid);
  const [, signal] = await new Promise(resolve => interrupted.once('close', (...args) => resolve(args)));
  assert.equal(signal, 'SIGKILL');
  assert.ok(fs.lstatSync(`${db}-journal`).size > 0, 'the interrupted write left no journal');
  const recovered = new SurfaceState(db);
  try {
    assert.equal(recovered.requireConfig().operatorId, 'operator-1');
    assert.equal(recovered.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='filler'").get().n, 0);
  } finally { recovered.close(); }
});
