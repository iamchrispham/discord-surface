'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OWNER = 'src/scheduled-callback.js';
const SCHEDULERS = new Set(['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask']);
const WATCHERS = new Set(['watch', 'watchFile']);
const TIMER_MODULES = new Set(['timers', 'node:timers', 'timers/promises', 'node:timers/promises']);

// Callbacks scheduled outside the owner, each unable to reach a synchronous database call.
// A new scheduling call goes through src/scheduled-callback.js, or adds a row here saying why it cannot.
const UNGUARDED = {
  'src/acknowledgment/delivery.ts': [1, 'backoff sleep only resolves'],
  'src/acknowledgment/watch.ts': [4, 'timer calls the async drain, retry calls arm() which catches, the watch callback only schedules'],
  'src/agent-attachment.ts': [1, 'fetch deadline only aborts'],
  'src/claude/socket-ownership.ts': [1, 'socket probe deadline only rejects'],
  'src/claude/socket-ownership/bound-identity.ts': [1, 'qualification deadline only rejects'],
  'src/cli/runtime-custody.js': [1, 'lock wait only resolves'],
  'src/discord-interaction.ts': [1, 'callback deadline only aborts and rejects'],
  'src/discord/board-refresh.ts': [1, 'request deadline only aborts and rejects'],
  'src/discord/channel-provisioning.js': [1, 'topic migration deadline only aborts and rejects'],
  'src/discord/http-transport.js': [2, 'request deadlines only abort and reject'],
  'src/discord/reply-context-fetch.js': [1, 'fetch budget only aborts'],
  'src/liaison-process.js': [3, 'process waits only resolve'],
  'src/native-transcript.ts': [2, 'scan deadline only rejects (no caller passes onDeadline), yield only resolves'],
  'src/native/claude-identity.ts': [2, 'probe deadlines only destroy the socket and reject'],
  'src/native/observation.ts': [1, 'sleep only resolves']
};

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

function schedulingSites(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const sites = [];
  const visit = node => {
    if (ts.isIdentifier(node) && SCHEDULERS.has(node.text) && !ts.isTypeQueryNode(node.parent) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && node.parent.expression.getText() !== 'globalThis')) {
      sites.push(node);
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'nextTick') {
      sites.push(node);
    } else if (ts.isPropertyAccessExpression(node) && WATCHERS.has(node.name.text)) {
      sites.push(node);
    } else if (ts.isStringLiteralLike(node) && TIMER_MODULES.has(node.text)) {
      sites.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites.map(node => `${path.relative(ROOT, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
}

test('every callback scheduled in src goes through the scheduled-callback owner or a ledger row', () => {
  const counts = {};
  const sites = [];
  for (const file of sourceFiles(SRC)) {
    const relative = path.relative(ROOT, file);
    if (relative === OWNER) continue;
    const found = schedulingSites(file);
    if (!found.length) continue;
    counts[relative] = found.length;
    sites.push(...found);
  }
  const expected = Object.fromEntries(Object.entries(UNGUARDED).map(([file, [count]]) => [file, count]));
  assert.deepEqual(counts, expected,
    `scheduling calls outside ${OWNER} changed. Route the callback through ${OWNER}, or add a ledger row naming why it cannot reach the database.\n${sites.join('\n')}`);
});

test('the inventory sees a bare scheduling call in any spelling', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'scheduled-callback-inventory-'));
  try {
    const probe = path.join(dir, 'probe.ts');
    fs.writeFileSync(probe, [
      'setTimeout(() => {}, 1);',
      'globalThis.setImmediate(() => {});',
      'const later = queueMicrotask;',
      'process.nextTick(() => {});',
      'fs.watch(dir, () => {});',
      "const { setInterval: every } = require('node:timers');",
      'let handle: ReturnType<typeof setTimeout>;',
      'owner.scheduleTimeout("x", () => {}, 1);'
    ].join('\n'));
    const lines = schedulingSites(probe).map(site => Number(site.split(':').pop()));
    assert.deepEqual(lines, [1, 2, 3, 4, 5, 6, 6], 'a type position and an owner call are not scheduling sites');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
