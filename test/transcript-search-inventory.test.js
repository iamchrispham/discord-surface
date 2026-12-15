'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '../src');
const references = {
  walk: { 'native-transcript.ts': 5, 'native.ts': 2 },
  walkAsync: { 'native-transcript.ts': 3, 'native.ts': 2 },
  findCodexSessionFile: { 'native-transcript.ts': 1, 'native/observation.ts': 2, 'native.ts': 2 },
  findCodexSessionFileAsync: { 'native-transcript.ts': 1, 'native/transcript-search.ts': 4 },
  readCodexSessionIdentity: { 'native-transcript.ts': 2, 'native.ts': 2 },
  validateCodexSessionIdentity: {
    'cli.js': 1, 'cli/native-completion-commands.js': 1, 'cli/ordinary-handoff.js': 1,
    'native-transcript.ts': 1, 'native.ts': 2, 'ordinary-bind/codex.js': 1
  },
  readInitialCursor: { 'native/observation.ts': 1, 'native.ts': 1 },
  sessionCandidates: { 'native-transcript.ts': 3 }
};

test('Gateway transcript discovery cannot bypass the shared finder', () => {
  const actual = Object.fromEntries(Object.keys(references).map(name => [name, {}]));
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!/\.[jt]s$/.test(file)) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    if (!Object.keys(actual).some(name => text.includes(name))) continue;
    const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function record(node) {
      if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && Object.hasOwn(actual, node.text)) {
        actual[node.text][file] = (actual[node.text][file] || 0) + 1;
      }
      ts.forEachChild(node, record);
    }
    record(parsed);
  }
  assert.deepEqual(actual, references);
});
