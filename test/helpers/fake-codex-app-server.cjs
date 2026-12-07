'use strict';

// Stands in for `codex`. Logs its argv and every request to $CODEX_HOME/fake-codex.jsonl and
// answers `app-server --listen stdio://` per the mode in $CODEX_HOME/fake-codex-mode.
const fs = require('node:fs');
const path = require('node:path');

const home = process.env.CODEX_HOME;
const logPath = path.join(home, 'fake-codex.jsonl');
const modePath = path.join(home, 'fake-codex-mode');
const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, 'utf8').trim() : 'ok';
const log = entry => fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
const reply = message => process.stdout.write(`${JSON.stringify(message)}\n`);
// A held mode answers its request normally once the test writes $CODEX_HOME/fake-codex-release.
const releasePath = path.join(home, 'fake-codex-release');
const heldMethod = { 'hold-before-init': 'initialize', 'hold-after-request': 'thread/queue/add' }[mode];

// Self-destruct so a mode that never answers cannot outlive the test.
setTimeout(() => process.exit(3), 15000);
log({ pid: process.pid, argv: process.argv.slice(2) });

const isAppServer = process.argv.slice(2).join(' ') === 'app-server --listen stdio://';
if (!isAppServer) process.exit(0);
if (mode === 'exit-before-init') process.exit(1);

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const request = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    log({ request });
    handle(request);
  }
});
// A hung server does not notice stdin closing either, so only the client's signal can end it before the self-destruct.
if (!mode.startsWith('hang-')) process.stdin.on('end', () => process.exit(0));

function handle(request) {
  if (request.method === heldMethod && !fs.existsSync(releasePath)) return setTimeout(handle, 10, request);
  if (request.method === 'initialize') {
    if (mode === 'hang-before-init') return;
    if (mode === 'init-error') return reply({ id: request.id, error: { code: -32600, message: 'initialize refused' } });
    if (mode === 'oversized-before-init') return process.stdout.write('x'.repeat(1024 * 1024 + 1));
    if (mode === 'foreign-error-replies') {
      for (const id of [99, '1', 2]) reply({ id, error: { code: -32600, message: `error for id ${id}` } });
    }
    reply({ method: 'configWarning', params: { summary: 'noise before the reply' } });
    reply({ id: request.id, method: 'item/tool/requestUserInput', params: {} });
    reply({ id: 2, result: { queuedSubmission: { id: 'unrequested' } } });
    if (mode === 'double-init-reply') reply({ id: request.id, result: { userAgent: 'fake' } });
    return reply({ id: request.id, result: { userAgent: 'fake' } });
  }
  if (request.method !== 'thread/queue/add') return;
  if (mode === 'close-after-request') process.exit(0);
  if (mode === 'hang-after-request') return;
  if (mode === 'stdout-close-after-request') return process.stdout.end();
  if (mode === 'foreign-error-replies') reply({ id: 99, error: { code: -32600, message: 'error for id 99' } });
  if (mode === 'late-init-error') reply({ id: 1, error: { code: -32600, message: 'late initialize error' } });
  const error = /^error(-?\d+)$/.exec(mode);
  if (error) {
    const message = Number(error[1]) === -32603
      ? `failed to read thread: invalid thread-store request: no rollout found for thread id ${request.params.threadId}`
      : 'thread/queue/add requires experimentalApi capability';
    return reply({ id: request.id, error: { code: Number(error[1]), message } });
  }
  reply({ method: 'thread/queue/changed', params: { threadId: request.params.threadId } });
  reply({ id: request.id, result: { queuedSubmission: { id: 'queued-1', input: request.params.input, clientUserMessageId: request.params.clientUserMessageId } } });
}
