const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SCANNED = ['src', 'test', 'scripts', 'docs'];
const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069]/g;

function rawBidiLines(root) {
  const found = [];
  for (const directory of SCANNED) {
    const base = path.join(root, directory);
    if (!fs.existsSync(base)) continue;
    // Recursive readdir lists symlinks without descending into them, so the walk ends.
    for (const entry of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        const characters = line.match(BIDI_CONTROL);
        if (!characters) return;
        const codePoints = characters.map(character => `U+${character.codePointAt(0).toString(16).toUpperCase()}`);
        found.push(`${path.relative(root, file).split(path.sep).join('/')}:${index + 1} ${codePoints.join(' ')}`);
      });
    }
  }
  return found;
}

test('source, test, script and doc files carry no raw bidirectional override or isolate character', () => {
  assert.deepEqual(rawBidiLines(path.resolve(__dirname, '..')), [], 'write these as \\u escapes');
});

test('a raw override character in a nested file fails the check', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'surface-bidi-scan-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'nested', 'clean.ts'), "const range = /[\\u202A-\\u202E]/;\n");
    assert.deepEqual(rawBidiLines(root), []);
    fs.writeFileSync(path.join(root, 'src', 'nested', 'raw.ts'), `const a = 1;\nconst b = 'x${'\u202E'}y${'\u2066'}';\n`);
    assert.deepEqual(rawBidiLines(root), ['src/nested/raw.ts:2 U+202E U+2066']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
