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
  'src/native-transcript.ts': [2, 'scan deadline only rejects and aborts the scan, yield only resolves'],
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
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && !['globalThis', 'global'].includes(node.parent.expression.getText()))) {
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
      'global.setTimeout(() => {}, 1);',
      'const later = queueMicrotask;',
      'process.nextTick(() => {});',
      'fs.watch(dir, () => {});',
      "const { setInterval: every } = require('node:timers');",
      'let handle: ReturnType<typeof setTimeout>;',
      'owner.scheduleTimeout("x", () => {}, 1);'
    ].join('\n'));
    const lines = schedulingSites(probe).map(site => Number(site.split(':').pop()));
    assert.deepEqual(lines, [1, 2, 3, 4, 5, 6, 7, 7], 'a type position and an owner call are not scheduling sites');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const REGISTRARS = new Set(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener', 'addEventListener']);
const GUARD = 'guardListener';

// Listeners registered outside the owner's guard, keyed `event:listener`, each unable to reach a synchronous database call.
// A new listener is built with guardListener from src/scheduled-callback.js, or adds an entry here saying why it cannot.
const UNGUARDED_LISTENERS = {
  'src/acknowledgment/delivery.ts': [['abort:finish'], 'backoff sleep only resolves'],
  'src/acknowledgment/watch.ts': [['error:inline'], 'logs and re-arms the watch'],
  'src/agent-attachment.ts': [['abort:onAbort', 'abort:onAbort', 'abort:relayAbort'], 'only reject or abort the fetch'],
  'src/claude-channel.ts': [['=onclose:handleTransportClose', '=onerror:handleTransportClose', 'data:inline', 'end:inline', 'error:reject', 'error:reject'],
    'Claude channel process: request body parsing, server errors, and an async stop that catches'],
  'src/claude-monitor.js': [['close:onStdoutClose', 'error:onError', 'error:onStdoutError'], 'stdout plumbing whose handlers catch'],
  'src/claude/socket-ownership.ts': [['abort:onAbort', 'connect:inline', 'error:inline'], 'socket probe only settles'],
  'src/claude/socket-ownership/bound-identity.ts': [['abort:onAbort', 'aborted:inline', 'close:inline', 'close:onServerClose', 'end:inline',
    'error:inline', 'error:inline', 'error:onServerError', 'request:onRequest', 'response:inline'], 'socket qualification only settles'],
  'src/cli.js': [['SIGINT:abort', 'SIGINT:abort', 'SIGTERM:abort', 'SIGTERM:abort'], 'CLI process signal handlers only abort'],
  'src/cli/binding-commands.js': [['SIGINT:stop', 'SIGTERM:stop'], 'CLI process signal handlers only abort'],
  'src/cli/board-refresh-commands.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only abort'],
  'src/cli/claude-listeners.js': [['SIGINT:exit', 'SIGINT:handleSignal', 'SIGTERM:exit', 'SIGTERM:handleSignal', 'close:exit', 'close:onStdoutTransportFailure',
    'end:exit', 'error:onStdoutTransportFailure'], 'Claude listener process: async stop with a catch'],
  'src/cli/direct-post-commands.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only abort'],
  'src/cli/ordinary-handoff.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only set a flag'],
  'src/cli/runtime-custody.js': [['data:inline', 'error:fail', 'exit:inline'], 'lock holder child plumbing only settles'],
  'src/cli/runtime-lifecycle.js': [['SIGINT:inline', 'SIGTERM:inline', 'SIGUSR2:bindingWake.request'],
    'shutdown signals start the async stop, and the wake request reads nothing before its async work, which catches'],
  'src/cli/watcher-commands.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only abort'],
  'src/decision-canonical/process.ts': [['error:inline'], 'ignores the child pipe error'],
  'src/discord-interaction.ts': [['abort:relayAbort'], 'only aborts the callback'],
  'src/discord.js': [['abort:onAbort', 'abort:onAbort', 'abort:relayAbort', 'abort:relayAbort'],
    'recovery and dispatch waits only settle, relays only abort a child controller whose listeners are checked on their own'],
  'src/discord/board-refresh.ts': [['abort:relayAbort'], 'only aborts the request'],
  'src/discord/courier-pickup-deadline.js': [['abort:onAbort'], 'aborts the observer and resolves'],
  'src/discord/http-transport.js': [['abort:abort', 'abort:abort'], 'only abort the request'],
  'src/discord/intake-serialization.js': [['abort:onAbort'], 'only rejects'],
  'src/discord/owner-admission.js': [['abort:onAbort'], 'only aborts the native work'],
  'src/discord/reply-context-fetch.js': [['abort:inline', 'abort:relayAbort'], 'only abort or resolve degraded'],
  'src/liaison-process.js': [['abort:abortHandler', 'error:inline', 'exit:inline'], 'child process plumbing only settles'],
  'src/native-transcript.ts': [['abort:onAbort', 'abort:relayAbort'], 'close the file handle and reject, or abort the scan'],
  'src/native/claude-identity.ts': [['connect:onConnect', 'data:inline', 'end:inline', 'error:inline', 'error:inline', 'error:onError'], 'identity probe only settles'],
  'src/native/claude-provider.ts': [['data:inline', 'end:inline', 'error:inline', 'timeout:inline'], 'HTTP request plumbing only settles'],
  'src/native/codex-provider.ts': [['error:inline'], 'spawn failure only resolves'],
  'src/native/observation.ts': [['abort:onAbort'], 'sleep only resolves'],
  'src/peer/caller.js': [['abort:onAbort'], 'only settles the request'],
  'src/peer/server.js': [['=onclose:inline', 'SIGINT:onSignal', 'SIGTERM:onSignal'], 'peer server process: abort and async close']
};

function isGuardCall(node) {
  return Boolean(node) && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === GUARD;
}

function declaredByGuard(identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters?.some(parameter => parameter.name.getText() === identifier.text)) return false;
    for (const statement of scope.statements || []) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find(item => item.name.getText() === identifier.text);
      if (declaration) return isGuardCall(declaration.initializer);
    }
  }
  return false;
}

function registrarName(callee) {
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) return callee.argumentExpression.text;
  return null;
}

function unguardedListeners(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const guardedProperties = new Set();
  const registrations = [];
  const visit = node => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      if (isGuardCall(node.right)) guardedProperties.add(node.left.getText());
      if (/^on[a-z]+$/.test(node.left.name.text)) registrations.push({ node, event: `=${node.left.name.text}`, listener: node.right });
    } else if (ts.isCallExpression(node) && REGISTRARS.has(registrarName(node.expression))) {
      const [event, listener] = node.arguments;
      registrations.push({ node, event: event && ts.isStringLiteralLike(event) ? event.text : event?.getText(), listener });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const guarded = listener => isGuardCall(listener) ||
    (ts.isIdentifier(listener) && declaredByGuard(listener)) ||
    (ts.isPropertyAccessExpression(listener) && guardedProperties.has(listener.getText()));
  return registrations.filter(({ listener }) => listener && !guarded(listener)).map(({ node, event, listener }) => ({
    key: `${event}:${ts.isIdentifier(listener) || ts.isPropertyAccessExpression(listener) ? listener.getText() : 'inline'}`,
    site: `${path.relative(ROOT, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  }));
}

test('every event listener registered in src is built by the owner guard or has a ledger entry', () => {
  const found = {};
  const sites = [];
  for (const file of sourceFiles(SRC)) {
    const relative = path.relative(ROOT, file);
    if (relative === OWNER) continue;
    const listeners = unguardedListeners(file);
    if (!listeners.length) continue;
    found[relative] = listeners.map(listener => listener.key).sort();
    sites.push(...listeners.map(listener => `${listener.site} ${listener.key}`));
  }
  const expected = Object.fromEntries(Object.entries(UNGUARDED_LISTENERS).map(([file, [keys]]) => [file, [...keys].sort()]));
  assert.deepEqual(found, expected,
    `listeners outside ${GUARD} changed. Build the listener with ${GUARD} from ${OWNER}, or add a ledger entry naming why it cannot reach the database.\n${sites.join('\n')}`);
});

test('the listener inventory tells a guarded listener from a bare one in any spelling', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'listener-inventory-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, [
      "const guarded = guardListener('x', () => {});",
      "signal.addEventListener('abort', guarded);",
      "function shadowed() { const guarded = () => {}; signal.addEventListener('abort', guarded); }",
      "function parameter(guarded) { emitter.on('x', guarded); }",
      "emitter.on?.('y', guardListener('y', () => {}));",
      "emitter['once']('z', () => {});",
      "this.bound = guardListener('b', () => {});",
      "client.on('b', this.bound);",
      "client.on('c', this.other);",
      'signal.onabort = () => {};',
      "process.prependListener('SIGINT', () => {});"
    ].join('\n'));
    const found = unguardedListeners(probe).map(({ site, key }) => `${site.split(':').pop()} ${key}`);
    assert.deepEqual(found, ['3 abort:guarded', '4 x:guarded', '6 z:inline', '9 c:this.other', '10 =onabort:inline', '11 SIGINT:inline']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
