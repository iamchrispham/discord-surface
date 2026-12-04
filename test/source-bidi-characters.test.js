const assert = require('node:assert/strict');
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
const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: GIT_ENVIRONMENT, stdio: 'pipe' });

// Reads only the files git tracks under root, so an untracked file is never read and a tracked symlink is skipped, not followed.
function rawBidiLines(root) {
  const found = [];
  let scanned = 0;
  for (const relativePath of git(root, ['ls-files', '-z']).split('\0').filter(Boolean)) {
    const file = path.join(root, relativePath);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = fs.readFileSync(file);
    // git's own binary test (a NUL in the first 8000 bytes), so every file a diff shows as text is scanned.
    if (bytes.subarray(0, 8000).includes(0)) continue;
    scanned += 1;
    bytes.toString('utf8').split('\n').forEach((line, index) => {
      const characters = line.match(BIDI_CONTROL);
      if (!characters) return;
      const codePoints = characters.map(character => `U+${character.codePointAt(0).toString(16).toUpperCase()}`);
      found.push(`${relativePath}:${index + 1} ${codePoints.join(' ')}`);
    });
  }
  assert.ok(scanned > 0, `git tracks no text file under ${root}, so there is nothing to scan`);
  return found;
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
  assert.deepEqual(rawBidiLines(path.resolve(__dirname, '..')), [], 'write these as \\u escapes');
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

test('a tracked binary file is skipped, but a NUL past the first 8000 bytes does not hide a text file', t => {
  const binary = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(`x${OVERRIDE}y`)]);
  const lateNul = Buffer.concat([Buffer.from('a'.repeat(8000)), Buffer.from([0x00]), Buffer.from(`\nx${OVERRIDE}y\n`)]);
  const root = trackedFixture(t, { 'docs/logo.png': binary, 'docs/late.md': lateNul });
  assert.deepEqual(rawBidiLines(root), ['docs/late.md:2 U+202E']);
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
