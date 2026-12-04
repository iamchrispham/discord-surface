const assert = require('node:assert/strict');
const { isUtf8 } = require('node:buffer');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069]/g;
const OVERRIDE = String.fromCodePoint(0x202E);
const ISOLATE = String.fromCodePoint(0x2066);
const LOCAL_GIT_VARIABLES = new Set(execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n'));
const GIT_ENVIRONMENT = Object.fromEntries(Object.entries(process.env).filter(([name]) => !LOCAL_GIT_VARIABLES.has(name)));
const gitBytes = (root, args) => execFileSync('git', args, { cwd: root, env: GIT_ENVIRONMENT, stdio: 'pipe' });
const git = (root, args) => gitBytes(root, args).toString('utf8');
// A binary is skipped by its name alone, so no byte inside a file, a NUL included, can take it out of the scan.
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.zip', '.gz', '.tgz', '.tar']);
const NOT_UTF8 = 'is not valid UTF-8, so the scan cannot see its characters: if the file is binary, add its extension to BINARY_EXTENSIONS in test/source-bidi-characters.test.js, and if it is text, save it as UTF-8';

// lstat on the file follows a symlinked folder above it, so each folder is checked on its own.
function symlinkedFolder(root, relativePath) {
  const folders = relativePath.split('/').slice(0, -1);
  return folders.map((_, index) => folders.slice(0, index + 1).join('/'))
    .find(folder => fs.lstatSync(path.join(root, folder), { throwIfNoEntry: false })?.isSymbolicLink());
}

// Reads only the files git tracks under root, so an untracked file is never read and a tracked symlink is skipped, not followed.
function rawBidiLines(root, listFiles = args => gitBytes(root, args)) {
  const found = [];
  const unreadable = [];
  const listed = new Set();
  const readAs = new Map();
  let scanned = 0;
  const deleted = new Set(listFiles(['ls-files', '--deleted', '-z']).toString('latin1').split('\0'));
  for (const row of listFiles(['ls-files', '--stage', '-z']).toString('latin1').split('\0').filter(Boolean)) {
    const name = row.slice(row.indexOf('\t') + 1);
    // git lists an unmerged path once per merge stage.
    if (listed.has(name)) continue;
    listed.add(name);
    const nameBytes = Buffer.from(name, 'latin1');
    const relativePath = nameBytes.toString('utf8');
    if (!isUtf8(nameBytes)) { unreadable.push(`${relativePath} has a name that is not valid UTF-8, so the scan cannot find it on disk`); continue; }
    if (row.startsWith('160000 ')) { unreadable.push(`${relativePath} is a submodule, and the scan does not read the files inside it`); continue; }
    // Safe to skip: the working tree holds no bytes of a deleted file, and any checkout that restores it scans it.
    if (deleted.has(name)) continue;
    const linkedFolder = symlinkedFolder(root, relativePath);
    if (linkedFolder) { unreadable.push(`${relativePath} is under ${linkedFolder}, which is a symlink on disk, so the scan does not read it`); continue; }
    const file = path.join(root, relativePath);
    const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (entry?.isSymbolicLink() && row.startsWith('120000 ')) continue;
    if (!entry?.isFile()) { unreadable.push(`${relativePath} is tracked but is not a file on disk`); continue; }
    if (BINARY_EXTENSIONS.has(path.extname(relativePath).toLowerCase())) continue;
    // A disk that ignores case or Unicode form, or a hard link, gives two tracked names one file, so one name's bytes are not on disk.
    const twin = readAs.get(`${entry.dev}:${entry.ino}`);
    if (twin) { unreadable.push(`${relativePath} and ${twin} are one file on disk, so the scan cannot read both`); continue; }
    readAs.set(`${entry.dev}:${entry.ino}`, relativePath);
    scanned += 1;
    const bytes = fs.readFileSync(file);
    if (!isUtf8(bytes)) { unreadable.push(`${relativePath} ${NOT_UTF8}`); continue; }
    bytes.toString('utf8').split('\n').forEach((line, index) => {
      const characters = line.match(BIDI_CONTROL);
      if (!characters) return;
      const codePoints = characters.map(character => `U+${character.codePointAt(0).toString(16).toUpperCase()}`);
      found.push(`${relativePath}:${index + 1} ${codePoints.join(' ')}`);
    });
  }
  assert.deepEqual(unreadable, [], 'git tracks entries the scan cannot read');
  assert.ok(scanned > 0, `git tracks no file outside the binary extensions under ${root}, so there is nothing to scan`);
  return found;
}

function assertNoRawBidi(root) {
  assert.deepEqual(rawBidiLines(root), [], 'write these as \\u escapes');
}

function scratchFolder(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-bidi-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

function trackedFixture(t, files) {
  const root = scratchFolder(t, files);
  git(root, ['init', '--quiet']);
  git(root, ['add', '--all', '--force']);
  return root;
}

test('tracked files carry no raw bidirectional override or isolate character', () => {
  assertNoRawBidi(path.resolve(__dirname, '..'));
});

test('a raw override character in a root or nested tracked file fails the check', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/nested/raw.ts': "const range = /[\\u202A-\\u202E]/;\n" });
  assert.deepEqual(rawBidiLines(root), []);
  fs.writeFileSync(path.join(root, 'README.md'), `# Title\nsee ${OVERRIDE}here\n`);
  fs.writeFileSync(path.join(root, 'src', 'nested', 'raw.ts'), `const a = 1;\nconst b = 'x${OVERRIDE}y${ISOLATE}';\n`);
  assert.deepEqual(rawBidiLines(root), ['README.md:2 U+202E', 'src/nested/raw.ts:2 U+202E U+2066']);
});

test('an untracked file is not read, even when it holds a raw override character', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n' });
  fs.mkdirSync(path.join(root, 'scripts', '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', '__pycache__', 'helper.cpython-312.pyc'), `x${OVERRIDE}y\n`);
  assert.deepEqual(rawBidiLines(root), []);
});

test('a tracked binary is skipped by its extension, and a NUL byte never hides any other file', t => {
  const binary = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(`x${OVERRIDE}y`)]);
  const nulInComment = `// header${String.fromCharCode(0)} comment\nconst b = '${OVERRIDE}';\n`;
  const root = trackedFixture(t, {
    'README.md': '# Title\n',
    'docs/logo.png': binary,
    'src/nul.js': nulInComment,
    'src/nul.ts': nulInComment,
    'docs/nul.md': nulInComment,
    'config/nul.json': nulInComment,
    'scripts/nul': nulInComment
  });
  assert.deepEqual(rawBidiLines(root), [
    'config/nul.json:2 U+202E', 'docs/nul.md:2 U+202E', 'scripts/nul:2 U+202E', 'src/nul.js:2 U+202E', 'src/nul.ts:2 U+202E'
  ]);
});

test('a symlink to a parent folder cannot make the scan loop, and no tracked symlink is read through', t => {
  const root = trackedFixture(t, { 'src/raw.ts': `const b = '${OVERRIDE}';\n` });
  fs.symlinkSync('..', path.join(root, 'src', 'zz-loop'));
  fs.symlinkSync('raw.ts', path.join(root, 'src', 'alias.ts'));
  assert.deepEqual(rawBidiLines(root), ['src/raw.ts:1 U+202E']);
  git(root, ['add', '--force', 'src/zz-loop', 'src/alias.ts']);
  const modes = git(root, ['ls-files', '-s', 'src/alias.ts', 'src/zz-loop']).split('\n').filter(Boolean).map(row => row.slice(0, 6));
  assert.deepEqual(modes, ['120000', '120000']);
  assert.deepEqual(rawBidiLines(root), ['src/raw.ts:1 U+202E']);
});

test('a folder where git tracks no text file fails the check instead of passing', t => {
  assert.throws(() => rawBidiLines(trackedFixture(t, {})), /nothing to scan/);
  assert.throws(() => rawBidiLines(trackedFixture(t, { 'logo.png': Buffer.from([0x89, 0x00]) })), /nothing to scan/);
  const copy = scratchFolder(t, { 'README.md': `see ${OVERRIDE}here\n` });
  assert.throws(() => rawBidiLines(copy), /not a git repository|nothing to scan/);
});

test('a tracked submodule fails the check by name, with or without its folder on disk', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n' });
  fs.mkdirSync(path.join(root, 'vendor', 'present'), { recursive: true });
  fs.writeFileSync(path.join(root, 'vendor', 'present', 'raw.ts'), `const b = '${OVERRIDE}';\n`);
  git(root, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/absent`]);
  git(root, ['update-index', '--add', '--cacheinfo', `160000,${'2'.repeat(40)},vendor/present`]);
  assert.throws(() => rawBidiLines(root), {
    actual: ['vendor/absent is a submodule, and the scan does not read the files inside it', 'vendor/present is a submodule, and the scan does not read the files inside it']
  });
});

test('a listed name that is not valid UTF-8 fails the check by name, also when git lists it as deleted', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n' });
  const name = Buffer.from('docs/caf\xe9.md\0', 'latin1');
  const staged = Buffer.concat([Buffer.from(`100644 ${'e'.repeat(40)} 0\t`), name]);
  const failure = { actual: [`docs/caf${String.fromCodePoint(0xFFFD)}.md has a name that is not valid UTF-8, so the scan cannot find it on disk`] };
  const onDisk = args => Buffer.concat([gitBytes(root, args), args.includes('--stage') ? staged : Buffer.alloc(0)]);
  assert.throws(() => rawBidiLines(root, onDisk), failure);
  const deletedFromDisk = args => Buffer.concat([gitBytes(root, args), args.includes('--stage') ? staged : name]);
  assert.throws(() => rawBidiLines(root, deletedFromDisk), failure);
});

test('a file git reports deleted is skipped, and a tracked path that is missing or a folder without that report fails', t => {
  const root = trackedFixture(t, {
    'README.md': '# Title\n', 'src/gone.ts': `const b = '${OVERRIDE}';\n`, 'src/sparse.ts': `const b = '${OVERRIDE}';\n`, 'src/folder.ts': '1;\n'
  });
  fs.rmSync(path.join(root, 'src', 'gone.ts'));
  assert.deepEqual(rawBidiLines(root), ['src/sparse.ts:1 U+202E']);
  git(root, ['update-index', '--skip-worktree', 'src/sparse.ts']);
  fs.rmSync(path.join(root, 'src', 'sparse.ts'));
  fs.rmSync(path.join(root, 'src', 'folder.ts'));
  fs.mkdirSync(path.join(root, 'src', 'folder.ts'));
  assert.equal(git(root, ['ls-files', '--deleted']), 'src/gone.ts\n');
  assert.throws(() => rawBidiLines(root), {
    actual: ['src/folder.ts is tracked but is not a file on disk', 'src/sparse.ts is tracked but is not a file on disk']
  });
});

test('a tracked file that is not valid UTF-8 fails the check by name, so a UTF-16 file cannot hide a control character', t => {
  const utf16 = Buffer.from(`const a = '${OVERRIDE}';\n`, 'utf16le');
  const wide = trackedFixture(t, {
    'README.md': '# Title\n',
    'src/wide-be.ts': Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]),
    'src/wide-le.ts': Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])
  });
  assert.throws(() => rawBidiLines(wide), { actual: [`src/wide-be.ts ${NOT_UTF8}`, `src/wide-le.ts ${NOT_UTF8}`] });
  assert.match(NOT_UTF8, /binary, add its extension to BINARY_EXTENSIONS in test\/source-bidi-characters\.test\.js/);
  const blob = Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from(`x${OVERRIDE}\n\ny${ISOLATE}\n`)]);
  const binary = trackedFixture(t, { 'README.md': `see ${OVERRIDE}here\n`, 'docs/blob.bin': blob });
  assert.throws(() => assertNoRawBidi(binary), { actual: [`docs/blob.bin ${NOT_UTF8}`] });
  const marked = trackedFixture(t, { 'src/bom.ts': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`const a = '${OVERRIDE}';\n`)]) });
  assert.deepEqual(rawBidiLines(marked), ['src/bom.ts:1 U+202E']);
});

test('two tracked names that are one file on disk fail the check by name', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'docs/a.md': '# A\n', 'docs/café.md': '# Cafe\n' });
  fs.writeFileSync(path.join(root, 'hidden'), `see ${OVERRIDE}here\n`);
  const hidden = git(root, ['hash-object', '-w', 'hidden']).trim();
  fs.rmSync(path.join(root, 'hidden'));
  fs.linkSync(path.join(root, 'docs', 'a.md'), path.join(root, 'docs', 'b.md'));
  for (const twin of ['README.MD', 'docs/b.md', 'docs/café.md']) {
    git(root, ['-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${hidden},${twin}`]);
  }
  // A disk that keeps case and Unicode form apart holds no file for those twins, so git reports them deleted and the hard link is the only twin.
  const folds = twin => fs.existsSync(path.join(root, twin));
  assert.throws(() => rawBidiLines(root), {
    actual: [
      ...(folds('README.MD') ? ['README.md and README.MD are one file on disk, so the scan cannot read both'] : []),
      'docs/b.md and docs/a.md are one file on disk, so the scan cannot read both',
      ...(folds('docs/café.md') ? ['docs/café.md and docs/café.md are one file on disk, so the scan cannot read both'] : [])
    ]
  });
});

test('an unmerged path is read once, not once per merge stage', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/merge.ts': `const m = '${OVERRIDE}';\n` });
  const blob = git(root, ['rev-parse', ':src/merge.ts']).trim();
  const stages = [`0 ${'0'.repeat(40)}\tsrc/merge.ts`, ...[1, 2, 3].map(stage => `100644 ${blob} ${stage}\tsrc/merge.ts`)];
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, env: GIT_ENVIRONMENT, input: stages.join('\n') + '\n' });
  assert.equal(git(root, ['ls-files', '--stage', 'src/merge.ts']).trim().split('\n').length, 3);
  assert.deepEqual(rawBidiLines(root), ['src/merge.ts:1 U+202E']);
});

test('a tracked file under a folder that is a symlink on disk fails the check by name and is not read through the link', t => {
  const outside = scratchFolder(t, { 'a.ts': `const a = '${OVERRIDE}';\n` });
  fs.chmodSync(path.join(outside, 'a.ts'), 0o000);
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/nested/a.ts': '1;\n' });
  fs.rmSync(path.join(root, 'src', 'nested'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'src', 'nested'));
  assert.throws(() => rawBidiLines(root), {
    actual: ['src/nested/a.ts is under src/nested, which is a symlink on disk, so the scan does not read it']
  });
});

test('a tracked file replaced on disk by a symlink fails the check by name instead of being skipped', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/b.ts': `const b = '${OVERRIDE}';\n`, 'src/clean.ts': '1;\n' });
  fs.rmSync(path.join(root, 'src', 'b.ts'));
  fs.symlinkSync('clean.ts', path.join(root, 'src', 'b.ts'));
  assert.throws(() => rawBidiLines(root), { actual: ['src/b.ts is tracked but is not a file on disk'] });
});
