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
const NO_BOM = 'looks like UTF-16 or UTF-32 text with no byte order mark, so the scan cannot see its characters';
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
      entry = fs.lstatSync(path.join(root, where), { throwIfNoEntry: false, bigint: true });
    } catch (error) {
      return { refusal: `is tracked, and the scan cannot look it up on disk (${error.code} at ${printable(where)})` };
    }
    if (!entry || depth === parts.length) return { entry };
    if (entry.isSymbolicLink()) return { refusal: `is under ${printable(where)}, which is a symlink on disk, so the scan does not read it` };
    if (!entry.isDirectory()) return { refusal: `is under ${printable(where)}, which is not a folder on disk` };
  }
}

// Listing an extension that tracked text files use would take them out of the scan, and no extension cannot be listed.
function textAdvice(extension, textExtensions) {
  return extension && !textExtensions.has(extension) ? listBinary(extension) : RENAME_BINARY;
}

// git treats these spellings as one encoding whatever the case or dash, and one that names no byte order takes it from a byte order mark.
const WIDE_ENCODING = /^utf-?(16|32)(le|be|le-bom)?$/i;

function decodeWide(bytes, encoding) {
  const [, bits, order] = encoding.match(WIDE_ENCODING);
  const little = order ? order.toLowerCase() !== 'be' : bytes[0] === 0xff && bytes[1] === 0xfe;
  try {
    if (bits === '16') return new TextDecoder(little ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(bytes);
    let text = '';
    for (let at = 0; at < bytes.length; at += 4) text += String.fromCodePoint(little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at));
    return text;
  } catch {
    return undefined;
  }
}

// Latin-script wide text has a NUL in every other byte. Wide text with few NULs that is also valid UTF-8, such as some CJK, is read as UTF-8 and its characters go unseen (#530).
function looksWide(bytes) {
  return [0, 1].some(parity => {
    let nul = 0;
    for (let at = parity; at < bytes.length; at += 2) if (bytes[at] === 0) nul += 1;
    return nul > 0 && nul * 4 >= bytes.length;
  });
}

function textsOf(bytes, encoding) {
  if (encoding) {
    const wide = decodeWide(bytes, encoding);
    if (wide === undefined) return { refusal: `is not valid ${encoding}, which its working-tree-encoding attribute names, so the scan cannot see its characters: save it as ${encoding}` };
    // An attribute added without a checkout leaves the disk copy in UTF-8, so valid UTF-8 bytes are read that way too.
    return isUtf8(bytes) ? [wide, bytes.toString('utf8')] : [wide];
  }
  if (!isUtf8(bytes)) return { refusal: NOT_UTF8 };
  if (looksWide(bytes)) return { refusal: NO_BOM };
  return [bytes.toString('utf8')];
}

function joinCopies(staged, disk, twins) {
  return [...new Set([...staged, ...disk])].map(line => {
    if (!disk.includes(line)) return [line, ' (staged copy only)'];
    if (staged.includes(line)) return [line, ''];
    return [line, twins.has(line) ? ` (on disk only, one file on disk with ${twins.get(line)})` : ' (on disk only)'];
  });
}

// Reads both copies of every tracked entry: the blob the index names, which a commit records, and the entry on disk,
// which the tests and the package build read. An untracked file is never read, a tracked symlink is never followed, and the scan opens no file outside root.
function rawBidiLines(root, runGit = (args, input) => scanGit(root, args, input)) {
  const found = [];
  const unreadable = [];
  const staged = { hits: [], refused: [] };
  const disk = { hits: [], refused: [], twins: new Map() };
  const textExtensions = new Set();
  const labelExtensions = new Map();
  const read = (copy, label, extension, bytes, encoding, twins) => {
    const note = line => { if (twins) copy.twins.set(line, twins); return line; };
    const texts = textsOf(bytes, encoding);
    if (!Array.isArray(texts)) { copy.refused.push(note(`${label}\0${texts.refusal}`)); labelExtensions.set(label, extension); return; }
    textExtensions.add(extension);
    const hits = new Set();
    for (const text of texts) {
      text.split('\n').forEach((line, index) => {
        const characters = line.match(BIDI_CONTROL);
        if (characters) hits.add(`${label}:${index + 1} ${codePoints(characters)}`);
      });
    }
    for (const hit of hits) copy.hits.push(note(hit));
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
  // git stages a file with this attribute as UTF-8 and writes it on disk in the encoding the attribute names.
  const attributes = runGit(['check-attr', '-z', '--stdin', 'working-tree-encoding'], [...paths.keys()].map(name => `${name}\0`).join('')).toString('utf8').split('\0');
  const encodings = new Map();
  for (let at = 0; at + 2 < attributes.length; at += 3) if (WIDE_ENCODING.test(attributes[at + 2])) encodings.set(attributes[at], attributes[at + 2]);
  const onDisk = [];
  const sharers = new Map();
  for (const [relativePath, mode] of paths) {
    // A submodule is refused by name above.
    if (mode === '160000') continue;
    const label = printable(relativePath);
    const { entry, refusal } = diskEntry(root, relativePath);
    if (refusal) { unreadable.push(`${label} ${refusal}`); continue; }
    // A file git reports deleted has no bytes on disk, and its staged copy is read above.
    if (!entry && deleted.has(relativePath)) continue;
    const link = entry?.isSymbolicLink() && mode === '120000';
    if (!link && !entry?.isFile()) { unreadable.push(`${label} is tracked but is not a file on disk`); continue; }
    if (BINARY_EXTENSIONS.has(extensionOf(relativePath))) continue;
    const file = `${entry.dev}:${entry.ino}`;
    if (!sharers.has(file)) sharers.set(file, []);
    sharers.get(file).push(label);
    onDisk.push({ relativePath, label, link, file });
  }
  for (const { relativePath, label, link, file } of onDisk) {
    const where = path.join(root, relativePath);
    // A symlink's staged copy is its target text, so on disk the target is read without following the link.
    const bytes = link ? fs.readlinkSync(where, { encoding: 'buffer' }) : fs.readFileSync(where);
    read(disk, label, extensionOf(relativePath), bytes, link ? undefined : encodings.get(relativePath), sharers.get(file).filter(name => name !== label).join(', '));
  }
  unreadable.push(...joinCopies(staged.refused, disk.refused, disk.twins).map(([entry, where]) => {
    const [label, refusal] = entry.split('\0');
    const advised = refusal === NOT_UTF8 || refusal === NO_BOM;
    return `${label}${where} ${refusal}${advised ? `: ${textAdvice(labelExtensions.get(label), textExtensions)}` : ''}`;
  }));
  assert.deepEqual(unreadable, [], 'git tracks entries the scan cannot read');
  assert.ok(requests.length > 0, `git tracks no file outside the binary extensions under ${root}, so there is nothing to scan`);
  return [...found, ...joinCopies(staged.hits, disk.hits, disk.twins).map(([line, where]) => `${line}${where}`)];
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
    'README.md': '# Title\n', 'deleted.ts': marked, 'ident.ts': `// $Id: ${OVERRIDE} $\n`, 'skipped.ts': marked, 'smudged.ts': marked, 'staged.ts': marked
  });
  fs.writeFileSync(path.join(root, '.gitattributes'), 'ident.ts ident\nsmudged.ts filter=strip\n');
  git(root, ['add', '.gitattributes']);
  git(root, ['config', 'filter.strip.smudge', "perl -pe 's/\\xe2\\x80\\xae//g'"]);
  for (const name of ['ident.ts', 'smudged.ts']) fs.rmSync(path.join(root, name));
  git(root, ['checkout', '--', 'ident.ts', 'smudged.ts']);
  git(root, ['update-index', '--skip-worktree', 'skipped.ts']);
  for (const name of ['skipped.ts', 'staged.ts']) fs.writeFileSync(path.join(root, name), 'const a = 1;\n');
  fs.rmSync(path.join(root, 'deleted.ts'));
  for (const name of ['ident.ts', 'skipped.ts', 'smudged.ts', 'staged.ts']) assert.equal(fs.readFileSync(path.join(root, name), 'utf8').includes(OVERRIDE), false);
  assert.deepEqual(rawBidiLines(root), ['deleted.ts', 'ident.ts', 'skipped.ts', 'smudged.ts', 'staged.ts'].map(name => `${name}:1 U+202E (staged copy only)`));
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

test('a file whose working-tree-encoding is UTF-16 or UTF-32 has its disk copy read in that encoding, so an unstaged edit fails the check', t => {
  const encodings = { 'be.ts': 'UTF-16BE', 'be32.ts': 'utf-32be', 'bom.ts': 'UTF-16', 'bom32.ts': 'UTF-32', 'le.ts': 'UTF16LE', 'le32.ts': 'UTF-32LE', 'lebom.ts': 'UTF-16LE-BOM' };
  const names = Object.keys(encodings);
  const marked = `const a = '${OVERRIDE}';\n`;
  const root = trackedFixture(t, { 'README.md': '# Title\n', ...Object.fromEntries(names.map(name => [name, marked])) });
  fs.writeFileSync(path.join(root, '.gitattributes'), names.map(name => `${name} working-tree-encoding=${encodings[name]}\n`).join(''));
  git(root, ['add', '.gitattributes']);
  for (const name of names) fs.rmSync(path.join(root, name));
  git(root, ['checkout', '--', ...names]);
  // A git built without iconv cannot write these files, so the checkout or this line fails instead of the test passing.
  assert.deepEqual(fs.readFileSync(path.join(root, 'le.ts')), Buffer.from(marked, 'utf16le'));
  // Staging a clean copy leaves the character, written by git in each encoding, as an edit not staged yet.
  const clean = git(root, ['hash-object', '-w', '--stdin'], 'const a = 1;\n').trim();
  for (const name of names) git(root, ['update-index', '--cacheinfo', `100644,${clean},${name}`]);
  assert.deepEqual(rawBidiLines(root), names.map(name => `${name}:1 U+202E (on disk only)`));
  fs.writeFileSync(path.join(root, 'le.ts'), Buffer.from([0x41]));
  fs.writeFileSync(path.join(root, 'le32.ts'), Buffer.from([0x00, 0x00, 0x11, 0x00]));
  assert.throws(() => rawBidiLines(root), {
    actual: ['le.ts', 'le32.ts'].map(name => `${name} (on disk only) is not valid ${encodings[name]}, which its working-tree-encoding attribute names, so the scan cannot see its characters: save it as ${encodings[name]}`)
  });
});

test('a disk copy still in UTF-8 after a working-tree-encoding attribute is added is also read as UTF-8', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'a.ts': 'const ab = 1;\n' });
  // A branch switch that keeps the blob leaves the file unconverted, so the attribute names an encoding the disk copy is not in.
  fs.writeFileSync(path.join(root, '.gitattributes'), 'a.ts working-tree-encoding=UTF-16LE\n');
  git(root, ['add', '.gitattributes']);
  const edited = Buffer.from(`const ab = '${OVERRIDE}';\n`);
  assert.equal(edited.length, 18);
  fs.writeFileSync(path.join(root, 'a.ts'), edited);
  assert.deepEqual(rawBidiLines(root), ['a.ts:1 U+202E (on disk only)']);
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
  assert.deepEqual(rawBidiLines(root), ['src/odd:1 U+202E', 'src/raw.ts:1 U+202E']);
});

test('a tracked symlink re-pointed on disk has its new target text scanned', t => {
  const root = trackedFixture(t, { 'README.md': '# Title\n' });
  fs.symlinkSync('README.md', path.join(root, 'link.md'));
  git(root, ['add', 'link.md']);
  assert.deepEqual(rawBidiLines(root), []);
  fs.rmSync(path.join(root, 'link.md'));
  fs.symlinkSync(`x${OVERRIDE}y`, path.join(root, 'link.md'));
  assert.deepEqual(rawBidiLines(root), ['link.md:1 U+202E (on disk only)']);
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

test('a text file in UTF-16 with no byte order mark fails the check by name, in the staged copy and on disk', t => {
  const wide = Buffer.from(`const a = '${OVERRIDE}';\n`, 'utf16le');
  // Every byte is below 0x80, so both copies are valid UTF-8 and only the NUL bytes give the encoding away.
  assert.equal(isUtf8(wide), true);
  const root = trackedFixture(t, { 'README.md': '# Title\n', 'src/be.ts': Buffer.from(wide).swap16(), 'src/edited.ts': 'const a = 1;\n', 'src/le.ts': wide });
  fs.writeFileSync(path.join(root, 'src', 'edited.ts'), wide);
  assert.throws(() => rawBidiLines(root), {
    actual: [`src/be.ts ${NO_BOM}: ${RENAME_BINARY}`, `src/le.ts ${NO_BOM}: ${RENAME_BINARY}`, `src/edited.ts (on disk only) ${NO_BOM}: ${RENAME_BINARY}`]
  });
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

test('a character on disk under two tracked names for one file says the names share it', t => {
  const marked = `see ${OVERRIDE}here\n`;
  const stage = (root, name, text) => git(root, ['update-index', '--add', '--cacheinfo', `100644,${git(root, ['hash-object', '-w', '--stdin'], text).trim()},${name}`]);
  const linked = trackedFixture(t, { 'README.md': '# Title\n', 'docs/a.md': marked });
  fs.linkSync(path.join(linked, 'docs', 'a.md'), path.join(linked, 'docs', 'b.md'));
  stage(linked, 'docs/a.md', '# A\n');
  stage(linked, 'docs/b.md', marked);
  assert.deepEqual(rawBidiLines(linked), ['docs/b.md:1 U+202E', 'docs/a.md:1 U+202E (on disk only, one file on disk with docs/b.md)']);
  const cased = trackedFixture(t, { 'README.md': marked });
  stage(cased, 'README.md', '# Title\n');
  stage(cased, 'README.MD', marked);
  // A disk that keeps case apart has no file for README.MD, so git reports it deleted and the edit on disk is README.md's own.
  const ignoresCase = fs.existsSync(path.join(cased, 'README.MD'));
  assert.deepEqual(rawBidiLines(cased), ignoresCase
    ? ['README.MD:1 U+202E', 'README.md:1 U+202E (on disk only, one file on disk with README.MD)']
    : ['README.MD:1 U+202E (staged copy only)', 'README.md:1 U+202E (on disk only)']);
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
  const folder = path.join(root, 'src', 'nested');
  // An empty folder that keeps its read bit can still be removed, so a run killed before the mode is restored leaves nothing stuck.
  fs.rmSync(path.join(folder, 'a.ts'));
  fs.chmodSync(folder, 0o644);
  try {
    let searchable = true;
    try { fs.lstatSync(path.join(folder, 'a.ts'), { throwIfNoEntry: false }); } catch { searchable = false; }
    assert.equal(git(root, ['ls-files', '--deleted']), 'src/nested/a.ts\n');
    // A user the mode does not stop, such as root, finds the file gone, as git does.
    if (searchable) assert.deepEqual(rawBidiLines(root), []);
    else assert.throws(() => rawBidiLines(root), { actual: ['src/nested/a.ts is tracked, and the scan cannot look it up on disk (EACCES at src/nested/a.ts)'] });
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
