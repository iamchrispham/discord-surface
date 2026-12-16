'use strict';

const { writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');

const marker = process.argv[2];
assert.ok(process.env.NODE_TEST_CONTEXT && marker);
process.on('SIGTERM', () => writeFileSync(marker + '.term', ''));
writeFileSync(marker, String(process.pid));
setTimeout(() => process.exit(0), 12_000);
