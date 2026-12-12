const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { finished } = require('node:stream');

const SPARK_COMMAND = 'codex';
const SPARK_EFFORT = 'low';
const MODEL_SETTING = 'DISCORD_SURFACE_LIAISON_MODEL';
const MODEL_UNAVAILABLE = 'model-unavailable';
const PROVIDER_OUTPUT_LIMIT_BYTES = 16 * 1024;
const REFUSAL_SUFFIX = ' model is not supported when using Codex with a ChatGPT account.';

function disabledSkillConfig() {
  const roots = [
    path.join(os.homedir(), '.claude', 'skills'),
    path.join(os.homedir(), '.codex', 'skills'),
    path.join(os.homedir(), '.agents', 'skills'),
    path.join(os.homedir(), '.codex', 'skills', '.system')
  ];
  const paths = new Set();
  for (const root of roots) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skill = path.join(root, entry.name, 'SKILL.md');
      try { if (fs.statSync(skill).isFile()) paths.add(path.resolve(path.join(root, entry.name))); } catch {}
    }
  }
  return [...paths].sort().map(item => `{path=${JSON.stringify(item)},enabled=false}`).join(',');
}

function buildSparkCommand({ cwd, schemaPath, answerPath }) {
  const model = process.env[MODEL_SETTING];
  if (model !== undefined && (!model.trim() || model.trimStart().startsWith('-'))) {
    throw new Error(`${MODEL_SETTING} must be a non-empty model name that does not start with a dash, or be unset to use the default.`);
  }
  const args = [
    'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
    ...(model === undefined ? [] : ['--model', model]),
    '--cd', cwd, '--json', '--output-schema', schemaPath,
    '--output-last-message', answerPath,
    '-c', `model_reasoning_effort="${SPARK_EFFORT}"`,
    '-c', 'forced_login_method="chatgpt"',
    '-c', 'project_doc_max_bytes=0',
    '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'multi_agent',
    '--disable', 'multi_agent_v2', '--disable', 'memories', '--disable', 'browser_use',
    '--enable', 'skip_host_skill_discovery', '--disable', 'computer_use',
    '--disable', 'image_generation', '--disable', 'sleep_tool',
    '-c', `skills.config=[${disabledSkillConfig()}]`,
    '-c', 'web_search="disabled"', '-'
  ];
  return { command: process.env.DISCORD_SURFACE_LIAISON_COMMAND || SPARK_COMMAND, args, model };
}

function scrubEnvironment(input) {
  const env = { ...input };
  for (const key of Object.keys(env)) {
    if (key === 'DISCORD_TOKEN' || key === 'CLAUDE_CODE_OAUTH_TOKEN' ||
      key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('AZURE_OPENAI_')) delete env[key];
  }
  return env;
}

function isExited(child) {
  return (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined);
}

function exitWaiter(child) {
  if (isExited(child)) return { promise: Promise.resolve({ code: child.exitCode, signal: child.signalCode }) };
  let settled = false;
  let resolveExit;
  const promise = new Promise(resolve => { resolveExit = resolve; });
  const finish = result => {
    if (settled) return;
    settled = true;
    resolveExit(result);
  };
  child.once('exit', (code, signal) => finish({ code, signal }));
  child.once('error', error => finish({ error }));
  return { promise };
}

function killGroup(child, signal) {
  if (isExited(child)) return;
  if (Number.isInteger(child.pid) && child.pid > 0) {
    try { process.kill(-child.pid, signal); return; } catch {}
  }
  try { child.kill(signal); } catch {}
}

// Cleared, not just unreferenced: a pending timer holds the process open, and an unreferenced one still outlives the wait.
async function waitForExit(waiter, ms) {
  let timer;
  try {
    return await Promise.race([waiter.promise, new Promise(resolve => { timer = setTimeout(resolve, ms, null); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function terminateChild(child, waiter, terminationGraceMs = 3000) {
  if (isExited(child)) return;
  killGroup(child, 'SIGTERM');
  const graceful = await waitForExit(waiter, terminationGraceMs);
  if (graceful) return;
  killGroup(child, 'SIGKILL');
  await waitForExit(waiter, 500);
}

function sparkSpawnFailure(reason, error) {
  const result = { ok: false, reason, error };
  if (error?.code === 'ENOENT') {
    result.guidance = 'Install the Codex CLI and ensure codex is on PATH or set DISCORD_SURFACE_LIAISON_COMMAND to its executable path.';
  }
  return result;
}

function isModelRefusal(line, model) {
  let event;
  try { event = JSON.parse(line); } catch { return false; }
  if (event?.type !== 'turn.failed') return false;
  const message = event.error?.message;
  if (model !== undefined) return message === `The '${model}'${REFUSAL_SUFFIX}`;
  const prefix = "The '";
  const suffix = `'${REFUSAL_SUFFIX}`;
  if (typeof message !== 'string' || !message.startsWith(prefix) || !message.endsWith(suffix)) return false;
  return /^[^'\r\n]+$/.test(message.slice(prefix.length, -suffix.length));
}

function observeModelRefusal(stdout, model) {
  if (!stdout) return null;
  const prefix = Buffer.alloc(PROVIDER_OUTPUT_LIMIT_BYTES);
  let length = 0;
  let truncated = false;
  const onOutput = chunk => {
    const copied = chunk.copy(prefix, length);
    length += copied;
    truncated ||= copied < chunk.length;
  };
  stdout.on('data', onOutput);
  const result = new Promise(resolve => {
    const cleanup = finished(stdout, { writable: false }, error => {
      cleanup();
      const end = truncated ? prefix.lastIndexOf(0x0a, length - 1) + 1 : length;
      resolve(!error && prefix.toString('utf8', 0, end).split('\n').some(line => isModelRefusal(line, model)));
    });
  });
  return {
    result,
    stop() {
      stdout.off('data', onOutput);
      stdout.destroy();
    }
  };
}

async function runBoundedSpark({ command, args, model, cwd, prompt, signal, timeoutMs, terminationGraceMs, spawnProcess = spawn, onSpawn }) {
  let child;
  try {
    child = spawnProcess(command, args, {
      cwd,
      env: scrubEnvironment(process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: true
    });
  } catch (error) {
    return sparkSpawnFailure('spawn-failed', error);
  }
  const waiter = exitWaiter(child);
  const output = observeModelRefusal(child.stdout, model);
  let timer;
  let abortHandler;
  try {
    try {
      onSpawn?.(child);
    } catch (error) {
      await terminateChild(child, waiter, terminationGraceMs);
      return { ok: false, reason: 'spawn-failed', error };
    }
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ reason: 'timeout' }), timeoutMs);
    });
    const aborted = signal ? new Promise(resolve => {
      abortHandler = () => resolve({ reason: 'cancelled' });
      if (signal.aborted) abortHandler();
      else signal.addEventListener('abort', abortHandler, { once: true });
    }) : new Promise(() => {});
    try { child.stdin.end(prompt); } catch (error) {
      await terminateChild(child, waiter, terminationGraceMs);
      return { ok: false, reason: 'stdin-failed', error };
    }
    const first = await Promise.race([waiter.promise, timeout, aborted]);
    if (first?.reason) {
      await terminateChild(child, waiter, terminationGraceMs);
      return { ok: false, reason: first.reason };
    }
    if (first?.error) return sparkSpawnFailure('provider-failed', first.error);
    if (first?.code === 0) return { ok: true };
    if (first?.code > 0 && output) {
      const refused = await Promise.race([output.result, timeout, aborted]);
      if (refused === true) {
        const label = model === undefined ? "the command's default model" : `model ${JSON.stringify(model)}`;
        return {
          ok: false,
          reason: MODEL_UNAVAILABLE,
          guidance: `Your account cannot use ${label}. Set ${MODEL_SETTING} to a model your account can use.`
        };
      }
      if (refused?.reason === 'cancelled') return { ok: false, reason: refused.reason };
    }
    return { ok: false, reason: 'provider-failed' };
  } finally {
    output?.stop();
    clearTimeout(timer);
    if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
  }
}

module.exports = { buildSparkCommand, runBoundedSpark };
