'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const HANDED = 'handed';
const REST_SIGNAL = 'rest-signal';
const NONE = 'none';
const MANAGERS = new Set(['channels', 'messages', 'members', 'threads', 'guilds']);
const MANAGER_READS = new Set(['fetch', 'fetchActive', 'fetchArchived']);

// Every Discord read called under src, in source order. A `handed` read runs inside withRequestSignal, so the transport
// aborts it when its wait gives up. A `rest-signal` read hands REST a signal itself. A `none` read is not awaited under a
// wait that gives up, or is left running on purpose.
const SITES = {
  // The fence client's own transport refuses every request after its deadline.
  'src/cli/binding-commands.js': [NONE, NONE, NONE, NONE, NONE, NONE],
  'src/cli/conductor-handoff.js': [NONE, NONE, NONE, NONE],
  'src/cli/ordinary-handoff.js': [NONE, NONE],
  'src/cli/provision-commands.js': [NONE, NONE, NONE],
  'src/cli/ticket-thread-commands.js': [HANDED, HANDED, HANDED, HANDED],
  // Its outcome handling reads state the operation keeps writing after the wait gives up.
  'src/cli/ticket-thread-operator.js': [NONE, NONE],
  'src/discord/channel-provisioning.js': [NONE, NONE],
  // Started before its wait, with the history read's signal.
  'src/discord/forwarded-history.js': [REST_SIGNAL],
  'src/discord/history-access.ts': [HANDED],
  'src/discord/live-checkpoint.js': [HANDED, HANDED],
  'src/discord/notice-history.js': [HANDED, HANDED],
  'src/discord/operator-town-hall.js': [HANDED, HANDED],
  // Reply delivery, and the reply-channel lookup whose late failure is recorded on purpose.
  'src/discord/outbound-delivery.js': [NONE, NONE, NONE],
  // The reconciliation lookup keeps a late answer on purpose.
  'src/discord/pending-reconciliation.js': [NONE],
  'src/discord/refused-thread-transport.js': [REST_SIGNAL, NONE, NONE],
  'src/discord/reply-context-fetch.js': [REST_SIGNAL],
  'src/discord/startup-thread-enrollment.js': [REST_SIGNAL, HANDED],
  'src/discord/thread-enrollment.ts': [NONE, REST_SIGNAL, NONE, HANDED],
  // The target read starts before its wait exists.
  'src/discord/transport-receipts.js': [HANDED, NONE, NONE],
  'src/discord/unrecorded-answer-notice.js': [NONE, REST_SIGNAL],
  'src/discord.js': [NONE, HANDED, HANDED, HANDED, HANDED],
  'src/ordinary-bind/channel-resolution.ts': [NONE, NONE],
  'src/ordinary-bind/codex.js': [NONE, NONE, NONE],
  'src/ordinary-bind/index.js': [NONE]
};

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

const lastName = node => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isIdentifier(node)) return node.text;
  return null;
};

function isRead(call) {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const method = callee.name.text;
  const receiver = lastName(callee.expression);
  return method === 'fetchHistory' || (method === 'get' && receiver === 'rest') ||
    (MANAGER_READS.has(method) && MANAGERS.has(receiver));
}

function insideHandOff(node, source) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isCallExpression(parent) && parent.expression.getText(source) === 'withRequestSignal') return true;
  }
  return false;
}

function passesRestSignal(call) {
  const options = call.arguments[1];
  return lastName(call.expression.expression) === 'rest' && Boolean(options) && ts.isObjectLiteralExpression(options) &&
    options.properties.some(property => property.name && property.name.getText() === 'signal');
}

function readSites(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const sites = [];
  const visit = node => {
    if (ts.isCallExpression(node) && isRead(node)) {
      if (insideHandOff(node, source)) sites.push(HANDED);
      else sites.push(passesRestSignal(node) ? REST_SIGNAL : NONE);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

test('every Discord read under src says whether it takes the signal of the wait it runs under', () => {
  const found = {};
  for (const file of sourceFiles(SRC)) {
    const sites = readSites(file);
    if (sites.length) found[path.relative(ROOT, file)] = sites;
  }
  assert.deepEqual(found, SITES);
});
