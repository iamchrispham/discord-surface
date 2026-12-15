'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = path.resolve(__dirname, '../src');

test('held message release and rejection have one route each', () => {
  const matches = pattern => fs.readdirSync(source, { recursive: true })
    .filter(file => /\.[jt]s$/.test(file)).sort()
    .flatMap(file => fs.readFileSync(path.join(source, file), 'utf8').split('\n')
      .filter(line => pattern.test(line)).map(line => `${file}: ${line.trim()}`));
  assert.deepEqual(matches(/\.boundMessage\s*\(/), [
    'discord.js: for (const { message } of waiting) this.boundMessage(message, binding);'
  ]);
  const gateway = fs.readFileSync(path.join(source, 'discord.js'), 'utf8');
  assert.match(gateway, /releaseHeldEnrollmentMessages\(thread, waiting\) \{\s+const \{ binding \} = reconcileHeldMessages\(this, thread\.id, thread\.parentId, waiting, \{ transferred: true \}\);\s+for \(const \{ message \} of waiting\) this\.boundMessage\(message, binding\);/);
  assert.deepEqual(matches(/\.releaseHeldEnrollmentMessages\s*\(/), [
    'discord.js: if (transferCutoff) this.releaseHeldEnrollmentMessages(thread, waiting);'
  ]);
  assert.deepEqual(matches(/\.receipt\(null, INTAKE_REJECTED,/), [
    'state/intake-rejection.js: state.receipt(null, INTAKE_REJECTED, {'
  ]);
  assert.deepEqual(matches(/^\s*recordIntakeRejection\([^)]*\{/), [
    'state/message-intake.js: recordIntakeRejection(this, {'
  ]);
  assert.deepEqual(matches(/\.receipt\(null, THREAD_RECEIPT_KINDS\.HELD_DROP,/), [
    'state/thread-enrollment/held-messages.ts: state.receipt(null, THREAD_RECEIPT_KINDS.HELD_DROP, {'
  ]);
});
