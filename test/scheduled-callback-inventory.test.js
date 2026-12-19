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
  'src/acknowledgment/watch.ts': [4, 'timer calls the async drain, retry calls arm() which catches, the watch callback only schedules'],
  'src/agent-attachment.ts': [1, 'fetch deadline only aborts'],
  'src/claude/socket-ownership.ts': [1, 'socket probe deadline only rejects'],
  'src/claude/socket-ownership/bound-identity.ts': [1, 'qualification deadline only rejects'],
  'src/cli/runtime-custody.js': [1, 'lock wait only resolves'],
  'src/cli/ticket-thread-archive.js': [2, 'the abortable delay only settles the promise awaited by the archive command'],
  'src/decision-canonical/process.ts': [1, 'the abort grace timer only signals its own child'],
  'src/discord-interaction.ts': [1, 'callback deadline only aborts and rejects'],
  'src/discord/board-refresh.ts': [1, 'request deadline only aborts and rejects'],
  'src/discord/channel-provisioning.js': [1, 'topic migration deadline only aborts and rejects'],
  'src/discord/http-transport.js': [2, 'request deadlines only abort and reject'],
  'src/discord/operator-town-hall.js': [2, 'the abortable wait only settles the pending post promise'],
  'src/discord/reply-context-fetch.js': [1, 'fetch budget only aborts'],
  'src/liaison-process.js': [2, 'process waits only resolve, and each is cleared when its wait ends'],
  'src/native-transcript.ts': [2, 'scan deadline only rejects and aborts the scan, yield only resolves'],
  'src/native/claude-identity.ts': [2, 'probe deadlines only destroy the socket and reject'],
  'src/native/codex-queue.ts': [2, 'send deadline and kill grace only signal the child and settle'],
  'src/native/observation.ts': [1, 'sleep only resolves'],
  'src/town-hall-send.js': [2, 'the abortable wait settles the promise awaited by the sender']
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
// Seen: the REGISTRARS methods, addAbortListener and `.on<event> =`. Not seen (issue 394): a callback passed to
// http.createServer, socket.setTimeout or emitter.on.call.
const UNGUARDED_LISTENERS = {
  'src/acknowledgment/watch.ts': [['error:inline'], 'logs and re-arms the watch'],
  'src/agent-attachment.ts': [['abort:onAbort', 'abort:onAbort', 'abort:relayAbort'], 'only reject or abort the fetch'],
  'src/claude-channel.ts': [['=onclose:handleTransportClose', '=onerror:handleTransportClose', 'data:inline', 'end:inline', 'error:reject', 'error:reject'],
    'Claude channel process: request body parsing, server errors, and an async stop that catches'],
  'src/claude-monitor.js': [['close:onStdoutClose', 'error:onError', 'error:onStdoutError'], 'stdout plumbing whose handlers catch'],
  'src/claude/socket-ownership.ts': [['abort:onAbort', 'connect:inline', 'error:inline'], 'socket probe only settles'],
  'src/claude/socket-ownership/bound-identity.ts': [['abort:onAbort', 'aborted:inline', 'close:inline', 'close:onServerClose', 'end:inline',
    'error:inline', 'error:inline', 'error:onServerError', 'request:onRequest', 'response:inline'], 'socket qualification only settles'],
  'src/claude/startup-recovery.ts': [['abort:onAbort'], 'stopping the recheck delay only clears its timer'],
  'src/cli.js': [['SIGINT:abort', 'SIGINT:abort', 'SIGTERM:abort', 'SIGTERM:abort'], 'CLI process signal handlers only abort'],
  'src/cli/binding-commands.js': [['SIGINT:stop', 'SIGTERM:stop'], 'CLI process signal handlers only abort'],
  'src/cli/board-refresh-commands.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only abort'],
  'src/cli/claude-listeners.js': [['SIGINT:exit', 'SIGINT:handleSignal', 'SIGTERM:exit', 'SIGTERM:handleSignal', 'close:exit', 'close:onStdoutTransportFailure',
    'end:exit', 'error:onError', 'error:onStdoutTransportFailure'], 'Claude listener process: async stop with a catch'],
  'src/cli/direct-post-commands.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only abort'],
  'src/cli/ordinary-handoff.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only set a flag'],
  'src/cli/runtime-custody.js': [['data:inline', 'error:fail', 'exit:inline'], 'lock holder child plumbing only settles'],
  'src/cli/runtime-lifecycle.js': [['SIGINT:inline', 'SIGTERM:inline', 'SIGUSR2:bindingWake.request'],
    'shutdown signals start the async stop, and the wake request reads nothing before its async work, which catches'],
  'src/cli/ticket-thread-commands.js': [['SIGINT:stop', 'SIGINT:stop', 'SIGTERM:stop', 'SIGTERM:stop'], 'CLI process signal handlers only abort'],
  'src/cli/town-hall-commands.js': [['SIGINT:interrupt', 'SIGTERM:interrupt'], 'CLI process signal handlers only abort'],
  'src/cli/watcher-commands.js': [['SIGINT:handleSignal', 'SIGTERM:handleSignal'], 'CLI process signal handlers only abort'],
  'src/decision-canonical/process.ts': [['abort:onAbort', 'error:inline', 'exit:inline'],
    'abort and exit only manage the child kill timer, and the pipe error is ignored'],
  'src/discord-interaction.ts': [['abort:relayAbort'], 'only aborts the callback'],
  'src/discord.js': [['abort:onAbort', 'abort:onAbort', 'abort:relayAbort'],
    'recovery and dispatch waits only settle, relays only abort a child controller whose listeners are checked on their own'],
  'src/discord/board-refresh.ts': [['abort:relayAbort'], 'only aborts the request'],
  'src/discord/courier-pickup-deadline.js': [['abort:onAbort'], 'aborts the observer and resolves'],
  'src/discord/http-transport.js': [['abort:abort', 'abort:abort'], 'only abort the request'],
  'src/discord/intake-serialization.js': [['abort:onAbort'], 'only rejects'],
  'src/discord/owner-admission.js': [['abort:onAbort'], 'only aborts the native work'],
  'src/discord/refused-thread-permission-cache.js': [['Events.Raw:onPacket', 'abort:inline'], 'only records cache invalidation or removes the observer'],
  'src/discord/refused-thread-recovery.js': [['abort:stop'], 'only aborts the scoped history request'],
  'src/discord/reply-context-fetch.js': [['abort:inline', 'abort:relayAbort'], 'only abort or resolve degraded'],
  'src/discord/unrecorded-answer-notice.js': [['abort:abort'], 'only aborts the notice request'],
  'src/liaison-process.js': [['abort:abortHandler', 'data:onOutput', 'error:inline', 'exit:inline'], 'child process plumbing only settles or copies a bounded stdout prefix'],
  'src/native-transcript.ts': [['abort:abort', 'abort:onAbort', 'abort:relayAbort'], 'close the file handle and reject, or abort the scan'],
  'src/native/claude-identity.ts': [['abort:onAbort', 'close:onRequestClose', 'connect:onConnect', 'data:inline', 'end:inline', 'error:inline', 'error:inline',
    'error:onError'], 'identity probe only settles'],
  'src/native/claude-provider.ts': [['abort:onAbort', 'close:inline', 'connect:inline', 'data:inline', 'end:inline', 'error:onError', 'error:onError',
    'socket:inline', 'timeout:inline'],
    'HTTP request and response callbacks only settle, a stop only destroys the request and its close only removes that listener, ' +
    'and the socket\'s connect only marks the connection open'],
  'src/native/codex-queue.ts': [['abort:onAbort', 'close:inline', 'data:inline', 'data:inline', 'end:inline', 'error:inline', 'error:inline',
    'error:launchFailed'],
    'app server pipe plumbing only signals the child and settles'],
  'src/native/observation.ts': [['abort:onAbort'], 'sleep only resolves'],
  'src/peer/caller.js': [['abort:onAbort'], 'only settles the request'],
  'src/peer/server.js': [['=onclose:inline', 'SIGINT:onSignal', 'SIGTERM:onSignal'], 'peer server process: abort and async close'],
  'src/voice-transcript/queue.js': [['abort:stop'], 'only ends the read\'s wait'],
  'src/voice-transcript/run.js': [['abort:stop'], 'only signals its own child that has not exited']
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
  if (ts.isIdentifier(callee)) return callee.text;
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
    } else if (ts.isCallExpression(node) && registrarName(node.expression) === 'addAbortListener') {
      registrations.push({ node, event: 'abort', listener: node.arguments[1] });
    } else if (ts.isCallExpression(node) && !ts.isIdentifier(node.expression) && REGISTRARS.has(registrarName(node.expression))) {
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

test('the listener inventory tells a guarded listener from a bare one for each spelling it covers', () => {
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
      "process.prependListener('SIGINT', () => {});",
      "require('node:events').addAbortListener(signal, () => state.getMessage('1'));",
      "events.addAbortListener(signal, guardListener('a', () => {}));",
      'addAbortListener(signal, onAbort);',
      'on(emitter, onAbort);'
    ].join('\n'));
    const found = unguardedListeners(probe).map(({ site, key }) => `${site.split(':').pop()} ${key}`);
    assert.deepEqual(found, ['3 abort:guarded', '4 x:guarded', '6 z:inline', '9 c:this.other', '10 =onabort:inline', '11 SIGINT:inline',
      '12 abort:inline', '14 abort:onAbort']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const GUARDED_CALLS = new Set([GUARD, 'scheduleTimeout', 'scheduleInterval', 'scheduleImmediate', 'scheduleMicrotask']);
const HANDOFF = 'hands stranded work to src/discord/recovery-handoff.js';

// A caught failure no longer restarts the process, so the recovery a restart ran no longer comes on its own.
// Each guarded callback, by label, either hands the durable work it can strand to the recovery hand-off or says why it strands none.
const GUARDED_SITES = {
  'operator Town Hall order deadline': 'the owner queue rechecks durable messages when the copy window ends',
  'voice transcription deadline': 'saves out of time and aborts its own job, or ends its wait for a quote; a note left with no result is queued by the next check',
  'voice program kill grace': 'only signals its own child that has not exited',
  'voice result save retry': 'tries one save of a finished result again; after the last try a text waits for each check, and a stop clears it',
  'voice queue deadline check': 'runs one check, which catches its own store read and arms the next; a note it misses stays waiting for the next check',
  'Claude startup recheck': 'only resolves the startup wait, and the start that awaits it reports its own errors',
  'Discord Gateway bot user ID save': 'a failed metadata write leaves message custody intact and can retry on the next connection',
  'Discord Gateway disconnected report': 'records observation only and catches its own database write',
  'Discord Gateway connection report retry': 'retries saving the in-memory observation without changing transport state',
  'Discord fence rate limit abort': 'cancels the owned wait and rejects the command request',
  'Discord fence rate limit wait': 'only resolves the wait for a confirmed Discord refusal',
  'Discord interaction': 'reads no database before its async work, which catches its own errors',
  'Discord message': `${HANDOFF}: the channel is caught up from history`,
  'Discord Town Hall edit': `${HANDOFF}: the edit can be reserved again by message ID`,
  'Discord recovery deadline': 'only the deadline callback can throw, and the reply settle it calls hands off',
  'thread deadline retry': 'moves each due entry forward before starting independent reads',
  'thread deadline retry work': 'a failed read leaves the entry queued for its next scheduled check',
  'thread retry delivery completion': 'the waiting delivery retains its scheduled try until completion advances it',
  'Discord resume': 'the connection report catches its own write and async recovery handles its own errors',
  'Discord shard disconnect': 'the running command stops even if pausing intake throws, and its next start recovers from durable custody',
  'Discord shard ready': 'the connection report catches its own write and async recovery handles its own errors',
  'Discord shard reconnecting': 'the reconnect that follows recovers every binding',
  'Discord thread create': 'an unenrolled thread is enrolled again by its next message, whose live path hands off',
  'Discord thread delete': 'an enrollment left active is retired by the next recovery read or reply lookup that finds the thread gone',
  'Discord thread enrollment retry': 'held messages stay in the retry list or Discord history until enrollment succeeds',
  'courier pickup deadline': 'catches its own database call',
  'deferred handoff recovery': 'reads no database before its caught async work, and the pending handoff poll requeues',
  'deleted decision answer recovery': 'rearms the unanswered clicks after a failed pass or leaves them for startup on stop',
  'delivery notice retry': 'rearms after a failed read and keeps notice debt in the store',
  'answer notice retry': 'reads the next due notice from SQLite and recomputes again when each try finishes',
  'answer notice change': 'recomputes the schedule after the store commits',
  'intake boundary retry': `${HANDOFF}: the retry is scheduled again`,
  'legacy parent reconciliation': `${HANDOFF}: the queued channels stay queued until the read succeeds`,
  'live attachment gap recovery': `${HANDOFF}: the gap recovery runs again`,
  'live checkpoint retry': 'its catch schedules the retry again',
  'monitor dedupe cleanup': 'prunes an in-memory map, and the next interval retries',
  'missing transcript cleanup': 'retries only advisory deletes and leaves submitted messages in custody',
  'missing transcript report': 'writes an advisory note independently of filesystem progress and leaves message custody with the observer',
  'missing transcript status': 'reports an advisory record and leaves message custody with the observer',
  'pending transcript report': 'refreshes an advisory note during a pending search without changing message custody',
  'dispatch transcript deadline': 'ends cursor capture before native delivery can start',
  'transcript probe abort': 'settles the cursor read and leaves any other observers attached',
  'transcript search': 'checks for a transcript without changing message custody',
  'submitted observation read': 'settles every waiting observer and falls back to its live reads on failure',
  'transcript search abort': 'settles the retired search without publishing a result',
  'owner predecessor commit': `${HANDOFF}: the scheduled recheck still owns every waiting queue`,
  'owner predecessor recheck': `${HANDOFF}: a failed read keeps the predecessor and its waiting entries intact`,
  'pending handoff recovery poll': 'schedules the next poll before it reads',
  'recovery poll store version': 'a failed version probe leaves the poll using live reads',
  'pickup watch store change wake': 'a failed wake keeps the last version, so the next poll wakes the watch again',
  'pending handoff channel read': 'the next poll retries a failed read of durable handoff rows',
  'pending handoff binding list': 'the next poll retries a failed binding read, and known handoff channels can still be scheduled',
  'thread discovery wake ${binding.channelId}': 'the next poll rechecks discovery for the binding',
  'pending handoff binding check ${binding.channelId}': 'the next poll rechecks the binding and its durable readiness',
  'deferred handoff recovery scheduling ${channelId}': 'the next poll can schedule the channel again from durable state',
  'queued owner work abort': 'settles the entry, and the message stays a candidate for the next reconciliation',
  'recovery hand-off': 'catches every failed task and queues it again until stop, which leaves it to the next startup\'s recovery',
  'refused thread discovery': 'the poll re-arms before discovery, and a failed read preserves the saved refusal schedule',
  'refused thread return': 're-arms after a read or write fails and keeps the durable refusal schedule',
  'town hall hold discovery': 'a failed discovery leaves retained children available and allows the handoff read in the same poll',
  'town hall hold retry': 're-arms after a failed pass and leaves retained children available to the next pass',
  'ticket thread close deadline': 'only resolves the close wait after claim release and store cleanup have run',
  'refused thread request deadline': 'only aborts the scoped history request',
  'reply delivery abort': `${HANDOFF}: the reply is settled the way a restart settles it`,
  'reply reconciliation retry': `${HANDOFF}: the batch stays queued until its reads succeed`,
  'submitted Claude re-offer': 'requests one serialized pass, which arms the earliest owed check on exit',
  'Discord Gateway disconnected report save': 'the next hourly report still runs',
  'Discord message discovery': 'the next discovery poll can wake the parent while live intake continues',
  'Discord message handoff scheduling': 'the durable pending handoff remains visible to the poll',
  'Discord message refusal wake': 'discovery can wake the saved refusal again',
  'Discord reconnect readiness report': 'the ready epoch and reconnect recovery proceed independently',
  'Discord reconnect discovery request': 'generation discovery can still run on the poll',
  'Discord shard disconnect report': 'transport pausing and final-close handling proceed independently',
  'Discord transport pause answer notices': 'the durable schedule is recomputed on reconnect',
  'Discord thread create discovery': 'enrollment makes its own parent check and the poll can rediscover the parent',
  'Discord thread delete notice ${message.id}': 'a failed resend leaves its durable notice owed',
  'deferred handoff recovery read ${channelId}': 'the pending handoff poll can rediscover this channel',
  'deferred handoff recovery channel ${channelId}': 'the pending handoff poll and recovery hand-off retain their retry roles',
  'delivery notice retry cleanup': 'the existing retry runs cleanup again while both notice reads still run',
  'delivery notice retry failure read': 'the failed read already armed its retry',
  'delivery notice retry uncertain read': 'the failed read already armed its retry',
  'delivery notice retry failure ${message.id}': 'the retry re-reads the failed notice debt',
  'delivery notice retry uncertain ${message.id}': 'the retry re-reads the uncertain notice debt',
  'live checkpoint retry channel ${channelId}': 'a failed read retains that channel count for the existing retry',
  'transport recovery deadline': 'settles unavailable in finally, the same result as any expired deadline'
};

function guardedLabels(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const labels = [];
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && GUARDED_CALLS.has(node.expression.text)) {
      const [label] = node.arguments;
      if (label && ts.isStringLiteralLike(label)) labels.push(label.text);
      else if (label && ts.isTemplateExpression(label)) labels.push(label.getText().slice(1, -1));
      else labels.push(`<label at ${path.relative(ROOT, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}>`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return labels;
}

test('every guarded callback in src hands off the work it can strand or says why it strands none', () => {
  const labels = new Set();
  for (const file of sourceFiles(SRC)) {
    if (path.relative(ROOT, file) === OWNER) continue;
    for (const label of guardedLabels(file)) labels.add(label);
  }
  assert.deepEqual([...labels].sort(), Object.keys(GUARDED_SITES).sort(),
    'guarded callbacks changed. Give each a literal or template label and a GUARDED_SITES entry: the hand-off it uses, or why its failure strands no durable work.');
});

// A call must name answer notice work in its text. A named callback and generic label can hide it.
function answerNoticeTimerCalls(source) {
  const calls = [];
  const notice = /answer[ -]?notice|unrecordedAnswer|endedAnswer/i;
  const timer = /^(?:scheduleTimeout|setTimeout|clearTimeout|scheduleInterval|setInterval|clearInterval)$/;
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.getText() : node.expression.getText();
      if (timer.test(name) && notice.test(node.getText())) calls.push(name);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}

test('one owner arms and clears the answer notice timer', () => {
  const owner = 'src/discord/answer-notice-scheduler.js';
  const found = {};
  for (const file of sourceFiles(SRC)) {
    const relative = path.relative(ROOT, file);
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const calls = answerNoticeTimerCalls(source);
    if (relative === owner) {
      assert.equal((source.text.match(/\bclearTimeout\(/g) ?? []).length, 1);
      calls.push('clearTimeout');
    }
    if (calls.length) found[relative] = calls;
  }
  assert.deepEqual(found, { [owner]: ['scheduleTimeout', 'clearTimeout'] });
  const probe = ts.createSourceFile('probe.js',
    'answerNoticeTimer = setTimeout(kickAnswerNotice, 0); clearTimeout(answerNoticeTimer);',
    ts.ScriptTarget.Latest, true);
  assert.deepEqual(answerNoticeTimerCalls(probe), ['setTimeout', 'clearTimeout']);
});

const HANDS_OFF = 'hands off';

// Every catch in the Gateway that logs a failure and carries on, keyed by file and the start of its log line. A guard
// around the callback does not see what such a catch swallows, so each one hands the work it ends to the recovery
// hand-off or says why that work is not stranded.
const LOGGED_CATCHES = {
  'src/discord/connection-report.js': {
    'Discord Gateway connection report write failed': 'failed saves retry the current observation and failed deletes leave a stale report'
  },
  'src/discord/decision.ts': {
    'Decision click': 'the failed diagnostic write leaves the click on its own retry schedule',
    'Could not clear retired decision answer failures': 'the next recovery retries cleanup and status omits obsolete records'
  },
  'src/discord/unrecorded-answer-notice.js': {
    'Decision click': 'the schedule retries a failed claim and refunds a first notice that did not post'
  },
  'src/discord/answer-notice-scheduler.js': {
    'Decision click': 'a failed settlement stays owned by the scheduler',
    'Answer notice schedule could not be read': 'the same timer retries the failed store read',
    'Answer notice try failed': 'the try recomputes the schedule before reporting its error'
  },
  'src/discord.js': {
    'message handling failed': HANDS_OFF,
    'live attachment gap recovery failed': 'the live message catch around it then hands the channel off',
    'interaction handling failed': HANDS_OFF,
    'Discord interaction rejection callback failed': 'the rejection reply is ephemeral and holds no custody',
    'Discord Gateway bot user ID write failed': 'the failed metadata write leaves message custody intact and the next ready event can save the ID',
    'Discord disconnect readiness update failed': 'the reconnect that follows marks every binding recovering itself',
    'Could not read pending decision notices for deleted thread': 'the deletion is recorded and the notice scheduler retries the read',
    'Deferred ordinary handoff recovery failed': 'the pending handoff poll requeues its channels from the database',
    'Claude endpoint recovery failed': HANDS_OFF,
    'thread enrollment for': 'a later attempt can recover from the saved hold or eligible Discord history',
    'thread enrollment for #2': 'a failed stop-time rejection leaves the saved hold for startup to decide again'
  },
  'src/discord/held-thread-enrollment.js': {
    'thread enrollment for': 'a failed discard leaves the record for a subsequent scan or live event to revalidate',
    'held thread cleanup for': 'a failed cleanup leaves that record for the next scan and continues checking the other threads',
    'thread enrollment for #2': 'a failed save leaves the message for eligible Discord history'
  },
  'src/discord/lifecycle.js': {
    'Discord application command registration failed': 'registers the slash command and holds no custody'
  },
  'src/discord/live-attachment-recovery.js': {
    'live attachment retry failed': 'records the gap again, which schedules its own recovery',
    'live attachment gap baseline failed': 'a cursor set before the gap is recorded, and the gap recovery sets it again',
    'live attachment gap baseline refused': 'only a coverage refusal, which a retry would repeat, is logged here; any other failure goes to the hand-off',
    'live attachment recovery failed': HANDS_OFF
  },
  'src/discord/live-checkpoint.js': {
    'Discord live intake checkpoint failed': 'the counts go back to the checkpoint retry',
    'Discord live intake checkpoint failed #2': 'the counts go back to the checkpoint retry'
  },
  'src/discord/pending-reconciliation.js': {
    'Discord reply reconciliation retry failed': HANDS_OFF,
    'Discord accepted custody recovery retry failed': HANDS_OFF
  },
  'src/discord/pickup-overdue-reply.js': {
    'Pickup overdue reply outcome for': 'the attempt stays unsettled, which counts as an unknown outcome: never posted again, and status still shows the hold',
    'Pickup overdue check failed': 'the check asks the acknowledgment watch to run it again one retry gap later',
    'Pickup overdue check for': 'the check asks the acknowledgment watch to run it again one retry gap later'
  },
  'src/discord/voice-message-reply.js': {
    'Voice message reply outcome for': 'the attempt stays unsettled, which counts as an unknown outcome: never posted again',
    'Voice message reply check failed': 'the check asks the acknowledgment watch to run it again one retry gap later, and keeps its cursor',
    'Voice message reply for': 'the check asks the acknowledgment watch to run it again one retry gap later'
  },
  'src/discord/startup-thread-enrollment.js': {
    'startup held thread cleanup failed': 'the records remain guarded by the current route and are checked again at the next startup',
    'Discord thread discovery enrollment for': 'the shared scan returns retryable failures to its caller',
    'Discord thread discovery for': 'generation and reconnect discovery retry failures, and startup scans again after restart'
  },
  'src/discord/thread-enrollment.ts': {
    'Return failed for refused thread': 'the stored refusal still owns the copies and schedules the next return'
  },
  'src/discord/town-hall-hold-recovery.js': {
    'Town hall hold retry failed for': 'rolls back intake and moves the saved child to its next try',
    'Could not reschedule town hall hold': 'leaves the saved child due for the next scheduled pass',
    'Town hall reconciliation failed for': HANDS_OFF
  }
};

function isRejectionHandler(node) {
  const call = node.parent;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
  const method = call.expression.name.text;
  return (method === 'catch' && call.arguments[0] === node) || (method === 'then' && call.arguments[1] === node);
}

const LOGGER_NAMES = ['logger', 'log'];

function isLogger(expression, loggers) {
  if (ts.isIdentifier(expression)) return loggers.has(expression.text);
  if (!ts.isPropertyAccessExpression(expression)) return false;
  const owner = expression.expression.getText();
  return owner === 'console' || (loggers.has(expression.name.text) && owner !== 'Math');
}

function isLogCall(node, loggers) {
  return ts.isCallExpression(node) && isLogger(node.expression, loggers);
}

function containsNode(root, predicate) {
  let found = false;
  const visit = node => {
    if (found) return;
    if (predicate(node)) found = true;
    else ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function forwardsToLogger(fn, loggers) {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
  const [only, ...rest] = ts.isBlock(fn.body) ? fn.body.statements : [fn.body];
  const expression = only && ts.isExpressionStatement(only) ? only.expression : only;
  return !rest.length && Boolean(expression) && isLogCall(expression, loggers);
}

// Logger names plus every local that is one or only forwards to one, such as `const log = line => this.logger(line)`.
function loggerNames(source) {
  const loggers = new Set(LOGGER_NAMES);
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      (isLogger(node.initializer, loggers) || forwardsToLogger(node.initializer, loggers))) loggers.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return loggers;
}

// Gateway methods that pass their work to the recovery hand-off.
const HANDOFF_HELPERS = ['handOffFailedRecovery', 'handOffDecisionRecovery'];

function isRecoveryHandoffCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
    !['retry', 'attempt'].includes(node.expression.name.text)) return false;
  const owner = node.expression.expression;
  return (ts.isIdentifier(owner) && owner.text === 'recoveryHandoff') ||
    (ts.isPropertyAccessExpression(owner) && owner.name.text === 'recoveryHandoff');
}

const HANDOFF_METHODS = ['retry', 'attempt'];
const bindingsBySource = new WeakMap();

function isHandoffObject(expression, bindings) {
  return (ts.isIdentifier(expression) && bindings.objects.has(expression.text)) ||
    (ts.isPropertyAccessExpression(expression) && expression.name.text === 'recoveryHandoff');
}

function propertyHandoffMethod(expression, bindings) {
  if (!ts.isPropertyAccessExpression(expression)) return null;
  const name = expression.name.text;
  if (HANDOFF_METHODS.includes(name)) return isHandoffObject(expression.expression, bindings) ? name : null;
  return HANDOFF_HELPERS.includes(name) ? name : null;
}

// Names a file declares for the hand-off, one of its methods or helpers (`.bind` included), and its local functions. Not
// resolved: a name bound by assignment, scopes (the last local function of a name wins), and a method or another module's
// function that hands off unless HANDOFF_HELPERS names it.
function handoffBindings(source) {
  if (bindingsBySource.has(source)) return bindingsBySource.get(source);
  const bindings = { objects: new Set(['recoveryHandoff']), methods: new Map(), helpers: new Map() };
  bindingsBySource.set(source, bindings);
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      let value = node.initializer;
      while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) value = value.expression;
      if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'bind') {
        value = value.expression.expression;
      }
      const method = propertyHandoffMethod(value, bindings);
      if (ts.isObjectBindingPattern(node.name) && isHandoffObject(value, bindings)) {
        for (const element of node.name.elements) {
          const name = (element.propertyName ?? element.name).getText();
          if (HANDOFF_METHODS.includes(name) && ts.isIdentifier(element.name)) bindings.methods.set(element.name.text, name);
        }
      } else if (!ts.isIdentifier(node.name)) {
        // A destructured name binds nothing this inventory follows.
      } else if (isHandoffObject(value, bindings)) bindings.objects.add(node.name.text);
      else if (method) bindings.methods.set(node.name.text, method);
      else if (ts.isFunctionLike(value)) bindings.helpers.set(node.name.text, value);
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) bindings.helpers.set(node.name.text, node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return bindings;
}

// The hand-off method a call queues on, named directly or through an alias, or null.
function handoffMethod(node) {
  if (!ts.isCallExpression(node)) return null;
  const bindings = handoffBindings(node.getSourceFile());
  if (ts.isIdentifier(node.expression)) return bindings.methods.get(node.expression.text) ?? null;
  return propertyHandoffMethod(node.expression, bindings);
}

function isHandoffCall(node) {
  return Boolean(handoffMethod(node));
}

// The hand-off calls a local helper makes when a call runs it or it is passed by name as a rejection handler, through the
// helpers it calls. A function nested in its body runs later, so a hand-off there belongs to that function's own catch.
function helperHandoffCalls(node, seen = new Set()) {
  let name = null;
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) name = node.expression.text;
  else if (ts.isIdentifier(node) && isRejectionHandler(node) && !seen.size) name = node.text;
  const helper = name && !seen.has(name) ? handoffBindings(node.getSourceFile()).helpers.get(name) : null;
  if (!helper?.body) return [];
  seen.add(name);
  const calls = [];
  const visit = inner => {
    if (inner !== helper.body && ts.isFunctionLike(inner)) return;
    if (isHandoffCall(inner)) calls.push(inner);
    else calls.push(...helperHandoffCalls(inner, seen));
    ts.forEachChild(inner, visit);
  };
  visit(helper.body);
  return calls;
}

test('each hand-off helper the inventories trust passes its work to the recovery hand-off', () => {
  const reaching = new Set();
  for (const file of sourceFiles(SRC)) {
    const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
    const visit = node => {
      if (ts.isMethodDeclaration(node) && node.body && HANDOFF_HELPERS.includes(node.name.getText()) &&
        containsNode(node.body, isRecoveryHandoffCall)) reaching.add(node.name.getText());
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual([...reaching].sort(), [...HANDOFF_HELPERS].sort());
});

function logKey(call) {
  const [first] = call.arguments;
  let text = '';
  if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) text = first.text;
  else if (first && ts.isTemplateExpression(first)) text = first.head.text;
  return text.replace(/[:\s]+$/, '') || `<dynamic log line at ${call.getStart()}>`;
}

// One row per catch clause, `.catch(` callback or `.then(` rejection handler that logs itself, keyed by its first log
// line and, from the second catch with the same line in a file, ` #<n>`. Not seen: a handler passed by name.
function loggedCatches(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const loggers = loggerNames(source);
  const handlers = new Map();
  const visit = node => {
    if (isLogCall(node, loggers)) {
      let handler = null;
      for (let scope = node.parent; scope && !handler; scope = scope.parent) {
        if (ts.isCatchClause(scope) || isRejectionHandler(scope)) handler = scope;
      }
      if (handler && !handlers.has(handler)) handlers.set(handler, logKey(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const seen = new Map();
  return [...handlers].map(([handler, line]) => {
    seen.set(line, (seen.get(line) || 0) + 1);
    return [handler, seen.get(line) === 1 ? line : `${line} #${seen.get(line)}`];
  }).map(([handler, key]) => ({
    key,
    handsOff: containsNode(handler, isHandoffCall),
    site: `${path.relative(ROOT, file)}:${source.getLineAndCharacterOfPosition(handler.getStart()).line + 1}`
  }));
}

test('every logging catch in the Gateway hands off the work it ends or says why that work is not stranded', () => {
  const found = {};
  const sites = [];
  const unbacked = [];
  for (const file of sourceFiles(SRC)) {
    const relative = path.relative(ROOT, file);
    if (relative !== 'src/discord.js' && !relative.startsWith('src/discord/')) continue;
    for (const entry of loggedCatches(file)) {
      (found[relative] ||= new Set()).add(entry.key);
      sites.push(`${entry.site} ${entry.key}`);
      if (LOGGED_CATCHES[relative]?.[entry.key] === HANDS_OFF && !entry.handsOff) unbacked.push(entry.site);
    }
  }
  const keys = map => Object.fromEntries(Object.entries(map).map(([file, entries]) => [file, [...(entries instanceof Set ? entries : Object.keys(entries))].sort()]));
  assert.deepEqual(keys(found), keys(LOGGED_CATCHES),
    `logging catches changed. Hand the work the catch ends to src/discord/recovery-handoff.js, or add a LOGGED_CATCHES row naming why it is not stranded.\n${sites.join('\n')}`);
  assert.deepEqual(unbacked, [], 'a catch listed as handing off does not call the recovery hand-off');
});

const HANDOFF_OWNER = 'src/discord/recovery-handoff.js';

// A catch that queues work on the hand-off passes it the failure it caught, so the hand-off alone decides how often that
// failure is logged and counts it. One whose rerun is the bare work, which fails with its own error for the hand-off to
// log and count, may queue without it, and says so here, keyed by file and the start of the hand-off key or reason.
const QUEUES_WITHOUT_FAILURE = {
  'src/discord.js': {
    'live intake': 'logs `message handling failed` once, and the catch-up rerun rejects with its own failure',
    interaction: 'logs `interaction handling failed` once, and the reconciliation rerun rejects with its own failure',
    'Claude endpoint unavailable': 'logs `Claude endpoint recovery failed` once, and the follow-up rerun throws its pass error'
  },
  'src/discord/live-attachment-recovery.js': {
    key: 'logs `live attachment recovery failed` once, and the gap recovery rerun rejects with its own failure'
  },
  'src/discord/pending-reconciliation.js': {
    'reply reconciliation': 'logs the failed retry once, and the reconciliation rerun rejects with its own failure',
    'accepted custody recovery': 'logs the failed retry once, and the recovery rerun throws its pass error'
  },
  'src/discord/town-hall-hold-recovery.js': {
    key: 'logs the accepted IDs once, and the reconciliation rerun rejects with its own failure'
  }
};

function handOffKey(call) {
  const [first] = call.arguments;
  if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) return first.text;
  if (first && ts.isTemplateExpression(first)) return first.head.text.trim();
  return first ? first.getText() : '<no key>';
}

function passesFailure(call) {
  const method = handoffMethod(call);
  return (method === 'retry' && call.arguments.length >= 3) || (method === 'handOffDecisionRecovery' && call.arguments.length >= 2) ||
    (method === 'handOffFailedRecovery' && call.arguments.length >= 5);
}

// Each hand-off call that queues work without the failure from a catch clause or rejection handler, made there directly,
// through an alias, through a local helper the catch calls, or through a helper passed by name as the handler.
function queuesWithoutFailure(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const rows = [];
  const visit = node => {
    const calls = (isHandoffCall(node) ? [node] : helperHandoffCalls(node)).filter(call => !passesFailure(call));
    let scope = calls.length ? node : null;
    while (scope && !ts.isCatchClause(scope) && !isRejectionHandler(scope)) scope = scope.parent;
    if (scope) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      for (const call of calls) rows.push({ key: handOffKey(call), line });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return rows;
}

test('every catch that queues work on the recovery hand-off passes it the failure, or says why its rerun reports it', () => {
  const found = {};
  const sites = [];
  for (const file of sourceFiles(SRC)) {
    const relative = path.relative(ROOT, file);
    if (relative === HANDOFF_OWNER) continue;
    for (const { key, line } of queuesWithoutFailure(file)) {
      (found[relative] ||= new Set()).add(key);
      sites.push(`${relative}:${line} ${key}`);
    }
  }
  const sorted = map => Object.fromEntries(Object.entries(map).map(([file, entries]) =>
    [file, [...(entries instanceof Set ? entries : Object.keys(entries))].sort()]));
  assert.deepEqual(sorted(found), sorted(QUEUES_WITHOUT_FAILURE),
    `a catch queues hand-off work without the failure it caught. Pass the failure to the hand-off and drop the catch's own line, or add a QUEUES_WITHOUT_FAILURE row naming how its rerun reports the failure.\n${sites.join('\n')}`);
});

test('the hand-off queue inventory sees a catch that reaches the hand-off through a helper, an alias or a named handler', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'handoff-queue-inventory-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, [
      'const handOff = () => this.recoveryHandoff.retry("helper", task);',
      'try { run(); } catch { handOff(); }',
      'const queue = this.recoveryHandoff;',
      'try { run(); } catch { queue.retry("object alias", task); }',
      'const { retry: requeue } = this.recoveryHandoff;',
      'try { run(); } catch { requeue("method alias", task); }',
      'const later = this.recoveryHandoff.attempt.bind(this.recoveryHandoff);',
      'work.catch(() => later("bound alias", task));',
      'function handler() { this.handOffFailedRecovery("named handler", epoch, ids); }',
      'work.then(done, handler);',
      'const passes = error => this.handOffFailedRecovery("passes", epoch, ids, undefined, error);',
      'work.catch(passes);',
      'handOff();',
      'work.then(handler);'
    ].join('\n'));
    const found = queuesWithoutFailure(probe).map(({ key, line }) => `${line} ${key}`);
    assert.deepEqual(found, ['2 helper', '4 object alias', '6 method alias', '8 bound alias', '10 named handler']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const RETRIES = 'hands a failed pass to src/discord/recovery-handoff.js';

// Transport recovery reports a failed pass as a result with an error instead of rejecting. Each call, by file and reason
// (` #<n>` from the second call with the same reason), hands such a result to the recovery hand-off or says why not.
const TRANSPORT_RECOVERY_CALLS = {
  'src/cli/runtime-lifecycle.js': { 'ordinary-bind': RETRIES },
  'src/discord.js': {
    'live intake catch-up': RETRIES,
    reconnect: RETRIES,
    'ordinary-handoff': RETRIES,
    'Claude endpoint unavailable': RETRIES,
    'Claude endpoint unavailable follow-up': RETRIES,
    '<dynamic reason>': RETRIES
  },
  'src/discord/lifecycle.js': { startup: RETRIES },
  'src/discord/live-attachment-recovery.js': { 'live-attachment-gap': RETRIES },
  'src/discord/pending-reconciliation.js': { 'accepted custody recovery retry': RETRIES },
  'src/discord/pending-thread-retry.js': { 'pending thread retry': RETRIES },
  'src/discord/reconnect-thread-discovery.js': { '<dynamic reason>': RETRIES },
  'src/discord/thread-enrollment.ts': { 'thread history recovery deadline retry': RETRIES, 'thread boundary retry': RETRIES },
  'src/discord/transport-recovery.js': { '<dynamic reason>': RETRIES }
};

function enclosingFunction(node) {
  let scope = node.parent;
  while (scope && !ts.isFunctionLike(scope)) scope = scope.parent;
  return scope;
}

// The function throws a result's error into a hand-off, or passes the failure to the helper.
function retriesFailedPass(fn) {
  return Boolean(fn) && containsNode(fn, node =>
    (ts.isThrowStatement(node) && node.expression && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'error') ||
    (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'handOffFailedRecovery'));
}

function isErrorOf(node, name) {
  return ts.isPropertyAccessExpression(node) && node.name.text === 'error' && ts.isIdentifier(node.expression) && node.expression.text === name;
}

// `<name>.error` is thrown, or guards a hand-off, somewhere in the scope.
function consumesError(scope, name) {
  return containsNode(scope, node =>
    (ts.isThrowStatement(node) && Boolean(node.expression) && isErrorOf(node.expression, name)) ||
    (ts.isIfStatement(node) && containsNode(node.expression, child => isErrorOf(child, name)) && containsNode(node.thenStatement, isHandoffCall)));
}

function declaredFunction(source, name) {
  let found = null;
  const visit = node => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer &&
      ts.isFunctionLike(node.initializer)) found = node.initializer;
    else if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// Follows this call's own result, since a hand-off elsewhere in the same function says nothing about it: into a local
// helper that hands off, into a `.then` callback that throws or hands off its error, or into a variable whose error the
// enclosing function throws or hands off.
function handsOffResult(call, source) {
  let result = call;
  while (ts.isAwaitExpression(result.parent) || ts.isParenthesizedExpression(result.parent)) result = result.parent;
  const parent = result.parent;
  if (ts.isCallExpression(parent) && parent.arguments.includes(result) && ts.isIdentifier(parent.expression)) {
    return retriesFailedPass(declaredFunction(source, parent.expression.text));
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'then' && ts.isCallExpression(parent.parent)) {
    const [onResult] = parent.parent.arguments;
    const [param] = onResult && ts.isFunctionLike(onResult) ? onResult.parameters : [];
    return Boolean(param && ts.isIdentifier(param.name) && consumesError(onResult, param.name.text));
  }
  let name = null;
  if (ts.isVariableDeclaration(parent) && parent.initializer === result && ts.isIdentifier(parent.name)) name = parent.name.text;
  if (ts.isBinaryExpression(parent) && parent.right === result && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(parent.left)) name = parent.left.text;
  const scope = enclosingFunction(call);
  return Boolean(name && scope) && consumesError(scope, name);
}

function transportRecoveryCalls(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const calls = [];
  const seen = new Map();
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'recoverTransport') {
      const [reason] = node.arguments;
      const text = reason && ts.isStringLiteralLike(reason) ? reason.text : '<dynamic reason>';
      seen.set(text, (seen.get(text) || 0) + 1);
      calls.push({
        key: seen.get(text) === 1 ? text : `${text} #${seen.get(text)}`,
        retries: handsOffResult(node, source),
        site: `${path.relative(ROOT, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

test('every transport recovery call in src hands a failed pass to the hand-off or says why not', () => {
  const found = {};
  const sites = [];
  const unbacked = [];
  for (const file of sourceFiles(SRC)) {
    const relative = path.relative(ROOT, file);
    for (const call of transportRecoveryCalls(file)) {
      (found[relative] ||= []).push(call.key);
      sites.push(`${call.site} ${call.key}`);
      if (TRANSPORT_RECOVERY_CALLS[relative]?.[call.key] === RETRIES && !call.retries) unbacked.push(call.site);
    }
  }
  const expected = Object.fromEntries(Object.entries(TRANSPORT_RECOVERY_CALLS).map(([file, calls]) => [file, Object.keys(calls).sort()]));
  assert.deepEqual(Object.fromEntries(Object.entries(found).map(([file, keys]) => [file, keys.sort()])), expected,
    `transport recovery calls changed. Hand a result with an error to src/discord/recovery-handoff.js, or add a TRANSPORT_RECOVERY_CALLS row naming why its failure strands nothing.\n${sites.join('\n')}`);
  assert.deepEqual(unbacked, [], 'a call listed as handing off neither throws the result error nor calls handOffFailedRecovery');
});

test('the transport recovery inventory judges each call by where its own result goes', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'transport-recovery-inventory-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, [
      'async function recover() {',
      '  const handOffFailure = retry => retry.then(recovery => { if (recovery?.error) this.handOffFailedRecovery("x", epoch); });',
      '  handOffFailure(this.recoverTransport("helper"));',
      '  void this.recoverTransport("bare").catch(() => {});',
      '  const kept = await this.recoverTransport("kept");',
      '  if (kept.error) throw kept.error;',
      '  let reassigned = null;',
      '  reassigned = await this.recoverTransport("reassigned");',
      '  if (reassigned?.error) { this.handOffFailedRecovery("y", epoch); }',
      '  const dropped = await this.recoverTransport("dropped");',
      '  if (dropped.ready) this.handOffFailedRecovery("z", epoch);',
      '  this.recoverTransport("then").then(recovery => { if (recovery.error) throw recovery.error; });',
      '  this.recoverTransport("then dropped").then(recovery => recovery.ready);',
      '}'
    ].join('\n'));
    const found = transportRecoveryCalls(probe).map(({ key, retries }) => `${key} ${retries}`);
    assert.deepEqual(found, ['helper true', 'bare false', 'kept true', 'reassigned true', 'dropped false', 'then true', 'then dropped false']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the logging catch inventory tells each catch apart and sees a hand-off only in its own body', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'logged-catch-inventory-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, [
      'work.catch(error => this.logger(`first failed: ${error.message}`));',
      'work.catch(async error => {',
      '  try { await record(); } catch (inner) { logger(`inner failed: ${inner.message}`); }',
      "  this.logger('outer failed');",
      '  this.recoveryHandoff.retry(key, task);',
      '});',
      'try { run(); } catch { this.logger(`${label}: failed`); }',
      'try { run(); } catch { quiet(); }',
      'work.then(() => this.logger("not a catch"));',
      'again.catch(error => this.logger(`first failed: ${error.message}`));'
    ].join('\n'));
    const found = loggedCatches(probe).map(({ site, key, handsOff }) => `${site.split(':').pop()} ${key} ${handsOff}`);
    assert.deepEqual(found, ['1 first failed false', '3 inner failed false', '2 outer failed true', `7 <dynamic log line at ${
      fs.readFileSync(probe, 'utf8').indexOf('this.logger(`${label}')}> false`, '10 first failed #2 false']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the logging catch inventory sees every logging spelling, and a hand-off only where the catch calls it', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'logged-catch-spellings-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, [
      'work.then(undefined, error => this.logger(`then failed: ${error.message}`));',
      'try { run(); } catch (error) { report(`alias failed: ${error.message}`); }',
      'const report = line => this.logger(line);',
      'try { run(); } catch { log("log failed"); }',
      'work.catch(error => console.error("console failed", error));',
      'work.catch(error => {',
      '  this.logger("comment failed");',
      '  // this.recoveryHandoff.retry(key, task);',
      '});',
      'work.catch(() => { this.logger("text failed"); return "this.recoveryHandoff.retry(key, task)"; });',
      'work.then(done, () => { this.logger("then handed off"); this.recoveryHandoff.retry(key, task); });',
      'try { run(); } catch { Math.log(2); }',
      'const recover = () => { this.logger("not an alias"); return work(); };',
      'try { run(); } catch { recover(); }',
      'work.catch(() => { this.logger("pass handed off"); this.handOffFailedRecovery(reason, epoch); });'
    ].join('\n'));
    const found = loggedCatches(probe).map(({ site, key, handsOff }) => `${site.split(':').pop()} ${key} ${handsOff}`);
    assert.deepEqual(found, ['1 then failed false', '2 alias failed false', '4 log failed false', '5 console failed false',
      '6 comment failed false', '10 text failed false', '11 then handed off true', '15 pass handed off true']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
