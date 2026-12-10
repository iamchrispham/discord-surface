'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveInvocationIdentity } = require('./ordinary-codex');

const REQUIRED_FLAGS = ['db', 'courier-route-id', 'message-id', 'attempt-id', 'native-id'];
const STORE_READ_TIMEOUT_MS = 15000;
const ORPHAN_EXIT_GRACE_MS = 5000;

function required(args, key) {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`missing --${key}`);
  return value;
}

function canonicalNativeId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : value;
}

// Reads the exact persisted tool input for one admitted courier attempt and
// prints it as JSON so a native host can forward the parsed object instead of a
// model-transcribed copy. This command never claims forwarding permission and
// never writes a receipt: the public hook remains the only custody writer.
function courierInput(args, dependencies = {}) {
  const options = args || {};
  const requiredFlag = dependencies.required || required;
  const workspace = dependencies.workspace || process.cwd;
  const stdout = dependencies.stdout || process.stdout;
  const environment = dependencies.environment || process.env;
  const resolveIdentity = dependencies.resolveInvocationIdentity || resolveInvocationIdentity;

  // Validate every flag before any filesystem or database work, so a malformed
  // invocation can never create a database file.
  const db = requiredFlag(options, 'db');
  const routeId = requiredFlag(options, 'courier-route-id');
  const messageId = requiredFlag(options, 'message-id');
  const attemptId = requiredFlag(options, 'attempt-id');
  const nativeId = requiredFlag(options, 'native-id');
  const invocation = resolveIdentity(environment);
  if (canonicalNativeId(nativeId) !== canonicalNativeId(invocation.sessionId)) {
    throw new Error('courier native id does not match the invocation identity');
  }

  // A relative database path would silently depend on the caller's cwd; refuse it
  // rather than resolving it.
  if (!path.isAbsolute(db)) throw new Error('--db must be an absolute path');
  const stat = fs.statSync(db);
  if (!stat.isFile() || stat.size === 0) throw new Error('courier state database is missing');

  const result = readStoreInChild({ db, routeId, messageId, attemptId, nativeId, workspace: workspace() },
    environment, dependencies.readTimeoutMs ?? STORE_READ_TIMEOUT_MS);
  stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

// A read-only open of a FIFO swapped in after the stat blocks until a writer comes, and only killing the process ends it.
function readStoreInChild(request, environment, timeoutMs) {
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', __filename], {
    input: JSON.stringify({ ...request, exitAfterMs: timeoutMs + ORPHAN_EXIT_GRACE_MS }),
    env: environment, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL'
  });
  if (child.error?.code === 'ETIMEDOUT') throw new Error(`courier database read timed out after ${timeoutMs} ms`);
  if (child.error) throw child.error;
  let reply = null;
  try { reply = JSON.parse(child.stdout); } catch {}
  if (typeof reply?.error === 'string') throw new Error(reply.error);
  if (!reply || !Object.hasOwn(reply, 'result')) {
    throw new Error(`courier database read failed: ${child.stderr.trim() || `exit ${child.status ?? child.signal}`}`);
  }
  return reply.result;
}

function readStore({ db, routeId, messageId, attemptId, nativeId, workspace }) {
  const { SurfaceState } = require('./state');
  let state;
  try {
    state = new SurfaceState(db, { requireCurrentSchema: true, readOnly: true });
    return state.readCourierInput(routeId, messageId, attemptId, nativeId, workspace);
  } finally {
    if (state) state.close();
  }
}

// A child whose parent was killed alone has nobody left to end a blocked open, and its own timers cannot run.
function exitAfter(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('courier store read request names no exit deadline');
  const { Worker } = require('node:worker_threads');
  new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), ${ms});`, { eval: true }).unref();
}

if (require.main === module) {
  let reply;
  try {
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    exitAfter(request.exitAfterMs);
    reply = { result: readStore(request) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : String(error) };
  }
  process.stdout.write(JSON.stringify(reply));
}

module.exports = { courierInput, REQUIRED_FLAGS };
