'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../src');
const OWNER = 'state/connection-report.js';
const ROW_KEY = 'gateway.connection-report';
const META_ACCESS = /\b(?:FROM|JOIN|INTO|UPDATE(?:\s+OR\s+\w+)?)\s+(?:main\s*\.\s*)?["`\[]?meta\b/gi;

// Parameterized SQL can reach the report without spelling its key.
const OTHER_META_ACCESSES = {
  'state/decision/answer-notice-schedule.js': 6,
  'state/decision/deleted-answer-failures.ts': 19,
  'state/decision/ended-answer-notice.ts': 5,
  'state/decision/journal-reads.ts': 7,
  'state/missing-transcripts.js': 4,
  'state/notice-retries.js': 3,
  'state/schema/creation.js': 1,
  'state/schema/migration.js': 6,
  'state/schema/validation.js': 1,
  'state/store-compaction.js': 1,
  'state/thread-enrollment/held-messages.ts': 6,
  'state/thread-enrollment/refusals.ts': 13,
  'state/thread-enrollment/refused-messages.js': 5,
  'state/town-hall-journal/held-children.ts': 10,
  'state/town-hall-journal/machine-tag.ts': 3,
  'state/transport-receipts.js': 5,
  'state/unreadable-message.js': 4
};

test('only the state companion owns the Gateway connection report row', () => {
  const keyFiles = [];
  const otherMetaAccesses = {};
  for (const entry of fs.readdirSync(ROOT, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolute = path.join(entry.parentPath, entry.name);
    const file = path.relative(ROOT, absolute).split(path.sep).join('/');
    const source = fs.readFileSync(absolute, 'utf8');
    if (source.includes(ROW_KEY)) keyFiles.push(file);
    if (file === OWNER) continue;
    const matches = source.match(META_ACCESS);
    if (matches) otherMetaAccesses[file] = matches.length;
  }
  assert.deepEqual({ keyFiles: keyFiles.sort(), otherMetaAccesses }, {
    keyFiles: [OWNER],
    otherMetaAccesses: OTHER_META_ACCESSES
  });
});
