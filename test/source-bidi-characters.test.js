const assert = require('node:assert/strict');
const { isUtf8 } = require('node:buffer');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069]/g;
const OVERRIDE = String.fromCodePoint(0x202E);
const ISOLATE = String.fromCodePoint(0x2066);
const LOCAL_GIT_VARIABLES = new Set(execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n'));
const GIT_ENVIRONMENT = Object.fromEntries(Object.entries(process.env).filter(([name]) => !LOCAL_GIT_VARIABLES.has(name)));
// Past this git is stopped and the read throws ENOBUFS, so the scan fails rather than reading a cut reply.
const SCAN_OUTPUT_LIMIT = 256 * 1024 * 1024;
// Without these a replace ref would swap the bytes the scan reads, and a partial clone would fetch a missing object.
// GIT_ALLOW_PROTOCOL lists no transport, so a git older than GIT_NO_LAZY_FETCH is refused before it connects.
const SCAN_ENVIRONMENT = { ...GIT_ENVIRONMENT, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
const scanGit = (root, args, input, env = SCAN_ENVIRONMENT) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: root, env, input, maxBuffer: SCAN_OUTPUT_LIMIT, stdio: 'pipe'
});
// Fixtures ignore this machine's git settings, since a global attributes file, filter or autocrlf changes what `git add` stores.
const FIXTURE_ENVIRONMENT = { ...GIT_ENVIRONMENT, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
const gitBytes = (root, args, input) => execFileSync('git', args, { cwd: root, env: FIXTURE_ENVIRONMENT, input, stdio: 'pipe' });
const git = (root, args, input) => gitBytes(root, args, input).toString('utf8');
// A binary is skipped by its name alone, so no byte inside a file, a NUL included, can take it out of the scan.
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.zip', '.gz', '.tgz', '.tar']);
const NOT_UTF8 = 'is not valid UTF-8, so the scan cannot see its characters';
const RENAME_BINARY = 'if it is text, save it as UTF-8, and if it is binary, rename it to an extension no tracked text file uses and add that to BINARY_EXTENSIONS in test/source-bidi-characters.test.js';
const listBinary = extension => `if it is binary, add ${extension} to BINARY_EXTENSIONS in test/source-bidi-characters.test.js, and if it is text, save it as UTF-8`;
const extensionOf = name => path.extname(name).toLowerCase();
const codePoints = characters => characters.map(character => `U+${character.codePointAt(0).toString(16).toUpperCase()}`).join(' ');
const printable = name => name.replace(BIDI_CONTROL, character => `\\u${character.codePointAt(0).toString(16).toUpperCase()}`);

// lstat on the file follows a symlinked folder above it, so each folder is checked on its own.
// No entry and no refusal means the path is absent under real folders the scan could search.
function diskEntry(root, relativePath) {
  const parts = relativePath.split('/');
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const where = parts.slice(0, depth).join('/');
    let entry;
    try {
      entry = fs.lstatSync(path.join(root, where), { throwIfNoEntry: false });
    } catch (error) {
      return { refusal: `is tracked, and the scan cannot look it up on disk (${error.code} at ${printable(where)})` };
    }
    if (!entry || depth === parts.length) return { entry };
    if (entry.isSymbolicLink()) return { refusal: `is under ${printable(where)}, which is a symlink on disk, so the scan does not read it` };
    if (!entry.isDirectory()) return { refusal: `is under ${printable(where)}, which is not a folder on disk` };
  }
}

// Listing an extension that tracked text files use would take them out of the scan, and no extension cannot be listed.
function notUtf8Advice(extension, textExtensions) {
  return `${NOT_UTF8}: ${extension && !textExtensions.has(extension) ? listBinary(extension) : RENAME_BINARY}`;
}

function joinCopies(staged, disk) {
  return [...new Set([...staged, ...disk])].map(line => {
    if (!disk.includes(line)) return [line, ' (staged copy only)'];
    return [line, staged.includes(line) ? '' : ' (on disk only)'];
  });
}

// Reads both copies of every tracked entry: the blob the index names, which a commit records, and the regular file on disk,
// which the tests and the package build read. An untracked file is never read, a tracked symlink is never followed, and the scan opens no file outside root.
function rawBidiLines(root, runGit = (args, input) => scanGit(root, args, input)) {
  const found = [];
  const unreadable = [];
  const staged = { hits: [], notUtf8: [] };
  const disk = { hits: [], notUtf8: [] };
  const textExtensions = new Set();
  const labelExtensions = new Map();
  const read = (copy, label, extension, bytes) => {
    if (!isUtf8(bytes)) { copy.notUtf8.push(label); labelExtensions.set(label, extension); return; }
    textExtensions.add(extension);
    bytes.toString('utf8').split('\n').forEach((line, index) => {
      const characters = line.match(BIDI_CONTROL);
      if (characters) copy.hits.push(`${label}:${index + 1} ${codePoints(characters)}`);
    });
  };
  const paths = new Map();
  const requests = [];
  const deleted = new Set(runGit(['ls-files', '--deleted', '-z']).toString('latin1').split('\0').map(name => Buffer.from(name, 'latin1').toString('utf8')));
  for (const row of runGit(['ls-files', '--stage', '-z']).toString('latin1').split('\0').filter(Boolean)) {
    const [mode, id, stage] = row.slice(0, row.indexOf('\t')).split(' ');
    const nameBytes = Buffer.from(row.slice(row.indexOf('\t') + 1), 'latin1');
    const relativePath = nameBytes.toString('utf8');
    const label = stage === '0' ? printable(relativePath) : `${printable(relativePath)} (stage ${stage})`;
    if (!isUtf8(nameBytes)) { unreadable.push(`${label} has a name that is not valid UTF-8, so the scan cannot find it on disk`); continue; }
    if (!paths.has(relativePath)) {
      paths.set(relativePath, mode);
      const characters = relativePath.match(BIDI_CONTROL);
      if (characters) found.push(`${printable(relativePath)} (name) ${codePoints(characters)}`);
    }
    if (mode === '160000') unreadable.push(`${label} is a submodule, and the scan does not read the files inside it`);
    else if (!BINARY_EXTENSIONS.has(extensionOf(relativePath))) requests.push({ id, label, extension: extensionOf(relativePath) });
  }
  let reply;
  let failure = '';
  try {
    reply = runGit(['cat-file', '--batch'], requests.map(({ id }) => `${id}\n`).join(''));
  } catch (error) {
    // A git older than GIT_NO_LAZY_FETCH tries the fetch, the transport refusal fails it, and git exits at that object.
    if (typeof error.status !== 'number' || !Buffer.isBuffer(error.stdout)) throw error;
    reply = error.stdout;
    failure = `${error.stderr}`.trim().split('\n').pop() || `exit ${error.status}`;
  }
  let offset = 0;
  for (const { id, label, extension } of requests) {
    if (failure && offset === reply.length) { unreadable.push(`${label} is staged as ${id}, and git cat-file stopped there: ${failure}`); failure = ''; break; }
    const headerEnd = reply.indexOf(10, offset);
    const [replyId, type, size] = reply.toString('latin1', offset, headerEnd).split(' ');
    // A reply checked against its request is never read as another entry's bytes.
    if (replyId !== id) throw new Error(`git cat-file answered ${replyId || 'nothing'} for ${label}, which is staged as ${id}`);
    offset = headerEnd + 1;
    if (type === 'missing') { unreadable.push(`${label} is staged as ${id}, which is not in this repository, and the scan does not fetch it`); continue; }
    const end = offset + Number(size);
    if (reply[end] !== 10) throw new Error(`git cat-file sent fewer than the ${size} bytes of ${label}`);
    read(staged, label, extension, reply.subarray(offset, end));
    offset = end + 1;
  }
  if (failure) throw new Error(`git cat-file answered every entry and then failed: ${failure}`);
  if (offset !== reply.length) throw new Error('git cat-file sent more than the scan asked for');
  for (const [relativePath, mode] of paths) {
    // A submodule is refused by name above.
    if (mode === '160000') continue;
    const label = printable(relativePath);
    const { entry, refusal } = diskEntry(root, relativePath);
    if (refusal) { unreadable.push(`${label} ${refusal}`); continue; }
    // A file git reports deleted has no bytes on disk, and its staged copy is read above.
    if (!entry && deleted.has(relativePath)) continue;
    const file = path.join(root, relativePath);
    if (entry?.isSymbolicLink() && mode === '120000') continue;
    if (!entry?.isFile()) { unreadable.push(`${label} is tracked but is not a file on disk`); continue; }
    if (!BINARY_EXTENSIONS.has(extensionOf(relativePath))) read(disk, label, extensionOf(relativePath), fs.readFileSync(file));
  }
  unreadable.push(...joinCopies(staged.notUtf8, disk.notUtf8).map(([label, where]) => `${label}${where} ${notUtf8Advice(labelExtensions.get(label), textExtensions)}`));
  assert.deepEqual(unreadable, [], 'git tracks entries the scan cannot read');
  assert.ok(requests.length > 0, `git tracks no file outside the binary extensions under ${root}, so there is nothing to scan`);
  return [...found, ...joinCopies(staged.hits, disk.hits).map(([line, where]) => `${line}${where}`)];
}

function assertNoRawBidi(root) {
  assert.deepEqual(rawBidiLines(root), [], 'write these as \\u escapes, and rename a file whose name holds one. "staged copy only" means the file was fixed on disk and not staged again, or a .gitattributes conversion hides it on disk. "on disk only" means an edit not staged yet, or a .gitattributes conversion writes it on checkout');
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

const commitAll = root => git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--message', 'fixture']);

test('tracked files carry no raw bidirectional override or isolate character', () => {
  assertNoRawBidi(path.resolve(__dirname, '..'));
});

test('a raw override character in a root or nested tracked file fails the check', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/nested/raw.ts': "const range = /[\\u202A-\\u202E]/;\n" });
  assert.deepEqual(rawBidiLines(root), []);
  fs.writeFileSync(path.join(root, 'README.md'), `# Title\nsee ${OVERRIDE}here\n`);
  fs.writeFileSync(path.join(root, 'src', 'nested', 'raw.ts'), `const a = 1;\nconst b = 'x${OVERRIDE}y${ISOLATE}';\n`);
  git(root, ['add', '--all']);
  assert.deepEqual(rawBidiLines(root), ['README.md:2 U+202E', 'src/nested/raw.ts:2 U+202E U+2066']);
});

test('a character in the staged copy fails the check when the file on disk is clean', t => {
  const marked = `const a = '${OVERRIDE}';\n`;
  const root = trackedFixture(t, {
    'README.md': '# Title\n', 'deleted.ts': marked, 'ident.ts': `// $Id: ${OVERRIDE} $\n`, 'skipped.ts': marked, 'smudged.ts': marked, 'staged.ts': marked, 'wide.ts': marked
  });
  fs.writeFileSync(path.join(root, '.gitattributes'), 'ident.ts ident\nsmudged.ts filter=strip\nwide.ts working-tree-encoding=UTF-16LE\n');
  git(root, ['add', '.gitattributes']);
  git(root, ['config', 'filter.strip.smudge', "perl -pe 's/\\xe2\\x80\\xae//g'"]);
  for (const name of ['ident.ts', 'smudged.ts', 'wide.ts']) fs.rmSync(path.join(root, name));
  git(root, ['checkout', '--', 'ident.ts', 'smudged.ts', 'wide.ts']);
  // A git built without iconv cannot write this file, so the checkout or this line fails instead of the test passing.
  assert.deepEqual(fs.readFileSync(path.join(root, 'wide.ts')), Buffer.from(marked, 'utf16le'));
  git(root, ['update-index', '--skip-worktree', 'skipped.ts']);
  for (const name of ['skipped.ts', 'staged.ts']) fs.writeFileSync(path.join(root, name), 'const a = 1;\n');
  fs.rmSync(path.join(root, 'deleted.ts'));
  for (const name of ['ident.ts', 'skipped.ts', 'smudged.ts', 'staged.ts']) assert.equal(fs.readFileSync(path.join(root, name), 'utf8').includes(OVERRIDE), false);
  assert.deepEqual(rawBidiLines(root), ['deleted.ts', 'ident.ts', 'skipped.ts', 'smudged.ts', 'staged.ts', 'wide.ts'].map(name => `${name}:1 U+202E (staged copy only)`));
});

test('a character on disk fails the check when the staged copy is clean', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'edited.ts': 'const a = 1;\n', '.gitattributes': 'latin.js working-tree-encoding=ISO-8859-1\n' });
  // These bytes are U+202E in UTF-8, and git stages them as three Latin-1 characters that are not control characters.
  const latin = Buffer.concat([Buffer.from("const a = '"), Buffer.from([0xe2, 0x80, 0xae]), Buffer.from("';\n")]);
  fs.writeFileSync(path.join(root, 'latin.js'), latin);
  git(root, ['add', 'latin.js']);
  fs.rmSync(path.join(root, 'latin.js'));
  git(root, ['checkout', '--', 'latin.js']);
  assert.deepEqual(fs.readFileSync(path.join(root, 'latin.js')), latin);
  fs.writeFileSync(path.join(root, 'edited.ts'), `const a = '${OVERRIDE}';\n`);
  assert.deepEqual(rawBidiLines(root), ['edited.ts:1 U+202E (on disk only)', 'latin.js:1 U+202E (on disk only)']);
});

test('a tracked name that holds a control character fails the check', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', [`docs${ISOLATE}/x.md`]: '# X\n', [`src/a${OVERRIDE}b.ts`]: 'const a = 1;\n' });
  assert.deepEqual(rawBidiLines(root), ['docs\\u2066/x.md (name) U+2066', 'src/a\\u202Eb.ts (name) U+202E']);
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

test('a NUL byte hides no character in either copy', t => {
  const nul = text => `// header${String.fromCharCode(0)} comment\n${text}`;
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'scripts/disk': nul('const b = 1;\n'), 'src/staged.js': nul(`const b = '${OVERRIDE}';\n`) });
  fs.writeFileSync(path.join(root, 'scripts', 'disk'), nul(`const b = '${OVERRIDE}';\n`));
  fs.writeFileSync(path.join(root, 'src', 'staged.js'), nul('const b = 1;\n'));
  assert.deepEqual(rawBidiLines(root), ['src/staged.js:2 U+202E (staged copy only)', 'scripts/disk:2 U+202E (on disk only)']);
});

test('a symlink to a parent folder cannot make the scan loop, no tracked symlink is read through, and its target text is scanned', t => {
  const root = trackedFixture(t, { 'src/raw.ts': `const b = '${OVERRIDE}';\n` });
  fs.symlinkSync('..', path.join(root, 'src', 'zz-loop'));
  fs.symlinkSync('raw.ts', path.join(root, 'src', 'alias.ts'));
  assert.deepEqual(rawBidiLines(root), ['src/raw.ts:1 U+202E']);
  git(root, ['add', '--force', 'src/zz-loop', 'src/alias.ts']);
  const modes = git(root, ['ls-files', '-s', 'src/alias.ts', 'src/zz-loop']).split('\n').filter(Boolean).map(row => row.slice(0, 6));
  assert.deepEqual(modes, ['120000', '120000']);
  assert.deepEqual(rawBidiLines(root), ['src/raw.ts:1 U+202E']);
  fs.symlinkSync(`x${OVERRIDE}y`, path.join(root, 'src', 'odd'));
  git(root, ['add', '--force', 'src/odd']);
  assert.deepEqual(rawBidiLines(root), ['src/odd:1 U+202E (staged copy only)', 'src/raw.ts:1 U+202E']);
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
  const listed = { '--stage': Buffer.from(`100644 ${'e'.repeat(40)} 0\tdocs/caf\xe9.md\0`, 'latin1'), '--deleted': Buffer.from('docs/caf\xe9.md\0', 'latin1') };
  const failure = { actual: [`docs/caf${String.fromCodePoint(0xFFFD)}.md has a name that is not valid UTF-8, so the scan cannot find it on disk`] };
  const listing = flags => (args, input) => Buffer.concat([scanGit(root, args, input), ...flags.filter(flag => args.includes(flag)).map(flag => listed[flag])]);
  assert.throws(() => rawBidiLines(root, listing(['--stage'])), failure);
  assert.throws(() => rawBidiLines(root, listing(['--stage', '--deleted'])), failure);
});

test('a file git reports deleted is read from the index alone, and a tracked path that is missing or a folder without that report fails', t => {
  const root = trackedFixture(t, {
    'README.md': '# Title\n', 'src/gone.ts': `const b = '${OVERRIDE}';\n`, 'src/sparse.ts': `const b = '${OVERRIDE}';\n`, 'src/folder.ts': '1;\n'
  });
  fs.rmSync(path.join(root, 'src', 'gone.ts'));
  assert.deepEqual(rawBidiLines(root), ['src/gone.ts:1 U+202E (staged copy only)', 'src/sparse.ts:1 U+202E']);
  git(root, ['update-index', '--skip-worktree', 'src/sparse.ts']);
  fs.rmSync(path.join(root, 'src', 'sparse.ts'));
  fs.rmSync(path.join(root, 'src', 'folder.ts'));
  fs.mkdirSync(path.join(root, 'src', 'folder.ts'));
  assert.equal(git(root, ['ls-files', '--deleted']), 'src/gone.ts\n');
  assert.throws(() => rawBidiLines(root), {
    actual: ['src/folder.ts is tracked but is not a file on disk', 'src/sparse.ts is tracked but is not a file on disk']
  });
});

test('a tracked file that is not valid UTF-8 fails the check by name, and the advice never lists an extension tracked text files use', t => {
  const utf16 = Buffer.from(`const a = '${OVERRIDE}';\n`, 'utf16le');
  const wide = trackedFixture(t, {
    'README.md': '# Title\n',
    'scripts/tool': Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
    'src/text.ts': 'const a = 1;\n',
    'src/wide-be.ts': Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]),
    'src/wide-le.ts': Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])
  });
  assert.throws(() => rawBidiLines(wide), { actual: ['scripts/tool', 'src/wide-be.ts', 'src/wide-le.ts'].map(name => `${name} ${NOT_UTF8}: ${RENAME_BINARY}`) });
  fs.writeFileSync(path.join(wide, 'src', 'text.ts'), Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]));
  git(wide, ['rm', '--cached', '--quiet', 'scripts/tool', 'src/wide-be.ts', 'src/wide-le.ts']);
  assert.throws(() => rawBidiLines(wide), { actual: [`src/text.ts (on disk only) ${NOT_UTF8}: ${RENAME_BINARY}`] });
  const blob = Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from(`x${OVERRIDE}\n\ny${ISOLATE}\n`)]);
  const binary = trackedFixture(t, { 'README.md': `see ${OVERRIDE}here\n`, 'docs/blob.bin': blob });
  assert.throws(() => assertNoRawBidi(binary), { actual: [`docs/blob.bin ${NOT_UTF8}: ${listBinary('.bin')}`] });
  const marked = trackedFixture(t, { 'src/bom.ts': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`const a = '${OVERRIDE}';\n`)]) });
  assert.deepEqual(rawBidiLines(marked), ['src/bom.ts:1 U+202E']);
});

test('two tracked names that are one file on disk each have their staged copy read', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'docs/a.md': '# A\n', 'docs/café.md': '# Cafe\n' });
  const hidden = git(root, ['hash-object', '-w', '--stdin'], `see ${OVERRIDE}here\n`).trim();
  fs.linkSync(path.join(root, 'docs', 'a.md'), path.join(root, 'docs', 'b.md'));
  for (const twin of ['README.MD', 'docs/b.md', 'docs/café.md']) {
    git(root, ['-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${hidden},${twin}`]);
  }
  // A disk that keeps case and Unicode form apart has no file for two twins and git reports them deleted; on either disk only the staged copy holds it.
  assert.deepEqual(rawBidiLines(root), ['README.MD', 'docs/b.md', 'docs/café.md'].map(twin => `${twin}:1 U+202E (staged copy only)`));
});

test('every stage of an unmerged path is read, and its file on disk once', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/merge.ts': `const m = 1;\nconst n = '${ISOLATE}';\n` });
  const clean = git(root, ['hash-object', '-w', '--stdin'], 'const m = 1;\n').trim();
  const marked = git(root, ['hash-object', '-w', '--stdin'], `const m = '${OVERRIDE}';\n`).trim();
  const stages = [`0 ${'0'.repeat(40)}\tsrc/merge.ts`, ...[clean, marked, clean].map((blob, index) => `100644 ${blob} ${index + 1}\tsrc/merge.ts`)];
  git(root, ['update-index', '--index-info'], stages.join('\n') + '\n');
  assert.equal(git(root, ['ls-files', '--stage', 'src/merge.ts']).trim().split('\n').length, 3);
  assert.deepEqual(rawBidiLines(root), ['src/merge.ts (stage 2):1 U+202E (staged copy only)', 'src/merge.ts:2 U+2066 (on disk only)']);
});

test('a staged object missing from a partial clone fails the check by name, and the scan does not fetch it', t => {
  const origin = trackedFixture(t, { 'README.md': '# Title\n', 'src/a.ts': `const a = '${OVERRIDE}';\n` });
  commitAll(origin);
  git(origin, ['config', 'uploadpack.allowFilter', 'true']);
  const clone = path.join(scratchFolder(t, {}), 'clone');
  git(origin, ['clone', '--quiet', '--no-checkout', '--filter=blob:none', pathToFileURL(origin).href, clone]);
  git(clone, ['read-tree', 'HEAD']);
  git(clone, ['checkout', '--', 'README.md']);
  const id = git(clone, ['rev-parse', ':src/a.ts']).trim();
  // Listing the objects on disk never fetches, on any git.
  const stored = () => git(clone, ['cat-file', '--batch-check=%(objectname)', '--batch-all-objects']).split('\n').includes(id);
  const namesMissing = error => error.actual?.length === 1 && error.actual[0].startsWith(`src/a.ts is staged as ${id}, `);
  assert.equal(stored(), false);
  assert.throws(() => rawBidiLines(clone), namesMissing);
  assert.equal(stored(), false);
  const { GIT_NO_LAZY_FETCH, ...olderGit } = SCAN_ENVIRONMENT;
  assert.throws(() => rawBidiLines(clone, (args, input) => scanGit(clone, args, input, olderGit)), namesMissing);
  assert.equal(stored(), false);
});

test('a replace ref cannot hide a staged blob', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/a.ts': `const a = '${OVERRIDE}';\n` });
  const clean = git(root, ['hash-object', '-w', '--stdin'], 'const a = 1;\n').trim();
  git(root, ['replace', git(root, ['rev-parse', ':src/a.ts']).trim(), clean]);
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'const a = 1;\n');
  assert.deepEqual(rawBidiLines(root), ['src/a.ts:1 U+202E (staged copy only)']);
});

test('a replace ref on a tree cannot change which entries a sparse index lists', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'dir/a.ts': `const a = '${OVERRIDE}';\n` });
  commitAll(root);
  git(root, ['sparse-checkout', 'set', '--cone', '--sparse-index']);
  const clean = git(root, ['hash-object', '-w', '--stdin'], 'const a = 1;\n').trim();
  git(root, ['replace', git(root, ['rev-parse', 'HEAD:dir']).trim(), git(root, ['mktree'], `100644 blob ${clean}\tb.ts\n`).trim()]);
  assert.throws(() => rawBidiLines(root), { actual: ['dir/a.ts is tracked but is not a file on disk'] });
});

test('a staged copy over the default 1 MiB output limit is read whole', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/large.ts': `${'// filler\n'.repeat(200000)}const a = '${OVERRIDE}';\n` });
  fs.writeFileSync(path.join(root, 'src', 'large.ts'), 'const a = 1;\n');
  assert.deepEqual(rawBidiLines(root), ['src/large.ts:200001 U+202E (staged copy only)']);
});

test('a cat-file reply that does not answer its request fails instead of being read as another entry', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/a.ts': `const a = '${OVERRIDE}';\n` });
  const answer = change => (args, input) => (args.includes('cat-file') ? change(input) : scanGit(root, args, input));
  const reordered = answer(input => scanGit(root, ['cat-file', '--batch'], input.trim().split('\n').reverse().map(id => `${id}\n`).join('')));
  assert.throws(() => rawBidiLines(root, reordered), /answered [0-9a-f]+ for README\.md, which is staged as [0-9a-f]+/);
  const short = answer(input => scanGit(root, ['cat-file', '--batch'], input).subarray(0, -2));
  assert.throws(() => rawBidiLines(root, short), /fewer than the \d+ bytes of src\/a\.ts/);
  const long = answer(input => Buffer.concat([scanGit(root, ['cat-file', '--batch'], input), Buffer.from('\n')]));
  assert.throws(() => rawBidiLines(root, long), /more than the scan asked for/);
  const failsLate = answer(input => { throw Object.assign(new Error('git failed'), { status: 1, stdout: scanGit(root, ['cat-file', '--batch'], input), stderr: Buffer.from('fatal: late\n') }); });
  assert.throws(() => rawBidiLines(root, failsLate), /answered every entry and then failed: fatal: late/);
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

test('a tracked folder replaced on disk by a symlink fails the check by name when git reports its file deleted, whether the link points at a folder without the file or nowhere', t => {
  for (const target of ['elsewhere', 'nowhere']) {
    const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/nested/a.ts': '1;\n' });
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.rmSync(path.join(root, 'src', 'nested'), { recursive: true });
    fs.symlinkSync(path.join('..', target), path.join(root, 'src', 'nested'));
    assert.equal(git(root, ['ls-files', '--deleted']), 'src/nested/a.ts\n');
    assert.throws(() => rawBidiLines(root), {
      actual: ['src/nested/a.ts is under src/nested, which is a symlink on disk, so the scan does not read it']
    }, target);
  }
});

test('a tracked folder replaced on disk by a file fails the check by name when git reports its file deleted', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/nested/a.ts': '1;\n' });
  fs.rmSync(path.join(root, 'src', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'nested'), '1;\n');
  assert.equal(git(root, ['ls-files', '--deleted']), 'src/nested/a.ts\n');
  assert.throws(() => rawBidiLines(root), { actual: ['src/nested/a.ts is under src/nested, which is not a folder on disk'] });
});

test('a tracked file under a folder the scan cannot search fails the check by name instead of being taken as deleted', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/nested/a.ts': '1;\n' });
  fs.writeFileSync(path.join(root, 'src', 'nested', 'a.ts'), `const a = '${OVERRIDE}';\n`);
  const folder = path.join(root, 'src', 'nested');
  fs.chmodSync(folder, 0o000);
  try {
    let searchable = true;
    try { fs.readdirSync(folder); } catch { searchable = false; }
    // A user that mode 000 does not stop, such as root, reads the file, so the check reports its line instead.
    if (searchable) assert.deepEqual(rawBidiLines(root), ['src/nested/a.ts:1 U+202E (on disk only)']);
    else {
      assert.equal(git(root, ['ls-files', '--deleted']), 'src/nested/a.ts\n');
      assert.throws(() => rawBidiLines(root), { actual: ['src/nested/a.ts is tracked, and the scan cannot look it up on disk (EACCES at src/nested/a.ts)'] });
    }
  } finally {
    fs.chmodSync(folder, 0o755);
  }
});

test('a tracked file replaced on disk by a symlink to a file that holds a character fails the check by name instead of being skipped', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/b.ts': 'const b = 1;\n' });
  fs.writeFileSync(path.join(root, 'src', 'held.ts'), `const b = '${OVERRIDE}';\n`);
  fs.rmSync(path.join(root, 'src', 'b.ts'));
  fs.symlinkSync('held.ts', path.join(root, 'src', 'b.ts'));
  assert.throws(() => rawBidiLines(root), { actual: ['src/b.ts is tracked but is not a file on disk'] });
});
