'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const HANDED = 'handed';
const SIGNAL = 'signal';
const NONE = 'none';
const WRITE = 'write';
const WAITS = new Set(['waitForRecoveryOperation', 'wait']);
// Wait operations whose reads keep a signal of their own or are left running on purpose, one entry per operation.
const OWN_SIGNAL_EXCEPTIONS = [
  'src/cli/ticket-thread-operator.js', // its outcome handling reads state the operation keeps writing
  'src/discord/pending-reconciliation.js', // the reconciliation lookup keeps a late answer
  'src/discord/startup-thread-enrollment.js', // one active-thread listing is shared by waits and aborted at its deadline
  'src/discord/thread-enrollment.ts', // the lookup and the refused-thread reads take their attempt's signal
  'src/discord/thread-enrollment.ts',
  'src/discord/unrecorded-answer-notice.js' // the notice lookup takes a signal aborted at its deadline
];

// Every call under src that can make a Discord GET, by call form and not by receiver name, in source order. A `handed`
// call runs inside withRequestSignal, so the transport aborts it when its wait gives up. A `signal` call passes a signal
// itself. A `none` call is not awaited under a wait that gives up, has its own deadline transport, or is left running on
// purpose. A `write` matches the form of a call but sends POST, PUT, PATCH or DELETE.
const SITES = {
  'src/agent-attachment.ts': [SIGNAL, NONE],
  'src/board-refresh.ts': [SIGNAL, SIGNAL, SIGNAL],
  // The command fence client's own transport refuses every request after its deadline.
  'src/cli/binding-commands.js': [NONE, NONE, NONE, NONE, NONE, NONE],
  'src/cli/conductor-handoff.js': [NONE, NONE, NONE, NONE],
  'src/cli/ordinary-handoff.js': [NONE, NONE],
  'src/cli/provision-commands.js': [NONE, NONE, NONE],
  'src/cli/ticket-thread-archive.js': [NONE, NONE, NONE],
  'src/cli/ticket-thread-commands.js': [HANDED, HANDED, HANDED, HANDED],
  // Its outcome handling reads state the operation keeps writing after the wait gives up.
  'src/cli/ticket-thread-operator.js': [NONE, NONE],
  'src/direct-post/delivery-identity.ts': [SIGNAL],
  'src/discord/board-refresh.ts': [SIGNAL],
  'src/discord/channel-provisioning.js': [WRITE, NONE, NONE],
  'src/discord/forwarded-history.js': [SIGNAL],
  'src/discord/handoff-fence.ts': [NONE, NONE, NONE],
  'src/discord/history-access.ts': [HANDED],
  'src/discord/http-transport.js': [WRITE, SIGNAL],
  'src/discord/live-checkpoint.js': [HANDED, HANDED],
  'src/discord/notice-history.js': [HANDED, SIGNAL, SIGNAL, SIGNAL, HANDED],
  'src/discord/operator-town-hall.js': [HANDED, SIGNAL, SIGNAL, HANDED],
  // Reply delivery and its reply-channel lookup keep running past their deadline on purpose.
  'src/discord/outbound-delivery.js': [NONE, NONE, NONE, NONE],
  // The reconciliation lookup keeps a late answer on purpose.
  'src/discord/pending-reconciliation.js': [NONE],
  'src/discord/recovery-fetch.ts': [NONE],
  'src/discord/refused-thread-recovery.js': [NONE],
  'src/discord/refused-thread-transport.js': [SIGNAL, SIGNAL, NONE, NONE],
  'src/discord/reply-context-fetch.js': [SIGNAL],
  'src/discord/startup-thread-enrollment.js': [SIGNAL, HANDED],
  'src/discord/thread-enrollment.ts': [NONE, SIGNAL, NONE, NONE, HANDED],
  // The fallback sender reads its reaction target under no wait.
  'src/discord/transport-receipts.js': [HANDED, WRITE, HANDED, NONE],
  'src/discord/unrecorded-answer-notice.js': [SIGNAL, SIGNAL, SIGNAL, SIGNAL],
  'src/discord-interaction.ts': [NONE, WRITE],
  // A stop during a projection read is reported by the stop check after it, so those reads finish.
  'src/discord.js': [NONE, NONE, NONE, HANDED, HANDED],
  'src/ordinary-bind/channel-resolution.ts': [NONE, NONE],
  'src/ordinary-bind/codex.js': [NONE, NONE, NONE],
  'src/ordinary-bind/index.js': [NONE],
  'src/peer/server.js': [SIGNAL],
  // The recording's download and its read by id take the signal of their transcription job, aborted at its deadline.
  'src/voice-transcript/download.js': [SIGNAL],
  'src/voice-transcript/queue.js': [HANDED]
};

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

const unwrap = node => (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node);
const lastName = node => {
  node = unwrap(node);
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isIdentifier(node) ? node.text : null;
};

// Any fetch or fetchX call, a bare global fetch, and a REST get by its receiver or by a route argument.
function isRead(call) {
  const callee = unwrap(call.expression);
  const name = lastName(callee);
  if (/^fetch(?:[A-Z]|$)/.test(name ?? '')) return true;
  if (name !== 'get' || !ts.isPropertyAccessExpression(callee)) return false;
  return /rest$/i.test(lastName(callee.expression) ?? '') || /^Routes\./.test(call.arguments[0]?.getText() ?? '');
}

const enclosing = (node, test) => {
  for (let parent = node.parent; parent; parent = parent.parent) if (test(parent)) return parent;
  return null;
};
const isCallTo = names => node => ts.isCallExpression(node) && names.has(unwrap(node.expression).getText());
const handsSignal = call => call.arguments.some(argument => /signal/i.test(argument.getText()));
const HAND_OFF = isCallTo(new Set(['withRequestSignal']));

// The request object a call is given, followed to its nearest earlier declaration when it is passed by name.
function requestObject(argument, source) {
  if (ts.isObjectLiteralExpression(argument)) return argument;
  let found = null;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(argument) && node.name.getText() === argument.text &&
      node.end <= argument.pos && node.initializer && ts.isObjectLiteralExpression(node.initializer)) found = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
const isWrite = (call, source) => call.arguments.some(argument => requestObject(argument, source)?.properties.some(property =>
  property.name?.getText() === 'method' && /^['"](?:POST|PUT|PATCH|DELETE)['"]$/.test(property.initializer?.getText() ?? '')));

function scan(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const sites = [];
  const strays = [];
  const visit = node => {
    if (ts.isCallExpression(node) && isRead(node)) {
      if (enclosing(node, HAND_OFF)) sites.push(HANDED);
      else if (isWrite(node, source)) sites.push(WRITE);
      else sites.push(handsSignal(node) ? SIGNAL : NONE);
    }
    // Every read inside a wait operation runs inside withRequestSignal with the operation's own signal, or is passed it.
    const operation = isCallTo(WAITS)(node) && node.arguments[0] && ts.isFunctionLike(node.arguments[0]) ? node.arguments[0] : null;
    if (operation) {
      const own = operation.parameters[0]?.name.getText();
      const takes = read => Boolean(own) && (read.arguments.some(argument => argument.getText() === own) ||
        Boolean(enclosing(read, call => HAND_OFF(call) && call.arguments[0].getText() === own)));
      let stray = false;
      const check = child => {
        stray ||= ts.isCallExpression(child) && isRead(child) && !isWrite(child, source) && !takes(child);
        ts.forEachChild(child, check);
      };
      check(operation.body);
      if (stray) strays.push(path.relative(ROOT, file));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { sites, strays };
}

test('every call under src that can make a Discord GET says whether it takes the signal of its wait', () => {
  const found = {};
  for (const file of sourceFiles(SRC)) {
    const { sites } = scan(file);
    if (sites.length) found[path.relative(ROOT, file)] = sites;
  }
  assert.deepEqual(found, SITES);
});

test('a wait operation hands its own signal to the reads inside it', () => {
  assert.deepEqual(sourceFiles(SRC).flatMap(file => scan(file).strays), OWN_SIGNAL_EXCEPTIONS);
});
