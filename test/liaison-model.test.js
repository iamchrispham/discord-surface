'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { runLiaisonDraft } = require('../src/liaison');
const { CLI_PATH, liaisonReceiptFixture } = require('./surface-fixtures');
const { CHILD_SELF_EXIT_MS, CHILD_KILL_MS } = require('./child-process-limits');

const SETTING = 'DISCORD_SURFACE_LIAISON_MODEL';
const REFUSED_MODEL = 'gpt-5.3-codex-spark';
const REFUSAL = `The '${REFUSED_MODEL}' model is not supported when using Codex with a ChatGPT account.`;
const REFUSAL_EVENT = JSON.stringify({ type: 'turn.failed', error: { message: REFUSAL } });
const UNRELATED_FAILURE = { status: 'unavailable', draft: null, reason: 'provider-failed', error: undefined };

function outcome({ status, draft, reason, error }) {
  return { status, draft, reason, error };
}

function previewWithProvider(t, { model, output = '', stderr = '', code = 1, chunks = 0 } = {}) {
  const { state, dir } = liaisonReceiptFixture();
  state.close();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, 'fixture-provider');
  const script = path.join(dir, 'provider.cjs');
  const cliDeadline = path.join(dir, 'cli-deadline.cjs');
  const argv = path.join(dir, 'provider-argv.json');
  fs.writeFileSync(command, '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_SCRIPT" "$@"\n', { mode: 0o700 });
  fs.writeFileSync(cliDeadline, `setTimeout(() => process.exit(124), ${CHILD_KILL_MS}).unref();\n`);
  fs.writeFileSync(script, [
    "const fs = require('node:fs');",
    "const { once } = require('node:events');",
    `const deadline = setTimeout(() => process.exit(124), ${CHILD_SELF_EXIT_MS});`,
    'const args = process.argv.slice(2);',
    `fs.writeFileSync(${JSON.stringify(argv)}, JSON.stringify(args));`,
    'process.stdin.resume();',
    "process.stdin.once('end', async () => {",
    "  const chunk = Buffer.alloc(64 * 1024, 120);",
    `  for (let i = 0; i < ${chunks}; i++) {`,
    "    if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');",
    '  }',
    `  process.stdout.end(${JSON.stringify(output)});`,
    `  process.stderr.write(${JSON.stringify(stderr)});`,
    `  process.exitCode = ${code};`,
    `  if (${code} === 0) {`,
    "    const answer = args[args.indexOf('--output-last-message') + 1];",
    "    fs.writeFileSync(answer, JSON.stringify({ updates: [{ id: '101', fact_ids: ['source-state'], category: 'context' }] }));",
    '  }',
    '  deadline.unref();',
    '});'
  ].join('\n'));
  const env = {
    ...process.env,
    DISCORD_SURFACE_LIAISON_COMMAND: command,
    FIXTURE_NODE: process.execPath,
    FIXTURE_SCRIPT: script
  };
  if (model === undefined) delete env[SETTING];
  else env[SETTING] = model;
  const args = ['--require', cliDeadline, CLI_PATH, 'liaison', 'draft', '--state-dir', dir, '--receipt-id', '101'];
  const cli = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.error?.message || cli.stderr);
  return { ...JSON.parse(cli.stdout), args: fs.existsSync(argv) ? JSON.parse(fs.readFileSync(argv, 'utf8')) : null };
}

test('liaison omits the model option when unset', t => {
  const result = previewWithProvider(t, { code: 0 });
  assert.equal(result.status, 'ready');
  assert.equal(result.args.includes('--model'), false);
});

test('liaison passes a configured model as one argument', t => {
  const model = `model name with 'single' and "double" quotes`;
  const result = previewWithProvider(t, { model, code: 0 });
  assert.equal(result.status, 'ready');
  const flag = result.args.indexOf('--model');
  assert.ok(flag >= 0);
  assert.deepEqual(result.args.slice(flag, flag + 3), ['--model', model, '--cd']);
});

test('liaison refuses blank and flag-like models before spawning', t => {
  for (const model of ['', ' \t', '-flag', ' -flag']) {
    const result = previewWithProvider(t, { model, code: 0 });
    assert.equal(result.args, null);
    assert.equal(result.status, 'unavailable');
    assert.match(result.error, /DISCORD_SURFACE_LIAISON_MODEL must be a non-empty model name/);
  }
});

test('liaison reports the captured account refusal for the requested model', t => {
  const event = JSON.stringify({ type: 'error', message: REFUSAL });
  const result = previewWithProvider(t, { model: REFUSED_MODEL, output: `${event}\n${REFUSAL_EVENT}\n` });
  assert.equal(result.reason, 'model-unavailable');
  assert.match(result.error, /Your account cannot use model "gpt-5\.3-codex-spark"/);
  assert.match(result.error, /Set DISCORD_SURFACE_LIAISON_MODEL/);
});

test('liaison identifies a refused default without exposing the provider output', t => {
  const result = previewWithProvider(t, { output: `${REFUSAL_EVENT}\n` });
  assert.equal(result.reason, 'model-unavailable');
  assert.match(result.error, /Your account cannot use the command's default model/);
  assert.ok(!result.error.includes(REFUSED_MODEL));
});

test('liaison keeps an unrelated failure generic even with incidental refusal text', t => {
  const longer = JSON.stringify({ type: 'turn.failed', error: { message: `Unexpected output: ${REFUSAL}` } });
  const item = JSON.stringify({ type: 'item.completed', item: { type: 'error', message: REFUSAL } });
  const result = previewWithProvider(t, { model: REFUSED_MODEL, output: `${item}\n${longer}\n`, stderr: REFUSAL_EVENT });
  assert.deepEqual(outcome(result), UNRELATED_FAILURE);
});

test('liaison ignores refusal output on successful exit', t => {
  const result = previewWithProvider(t, { model: REFUSED_MODEL, output: `${REFUSAL_EVENT}\n`, code: 0 });
  assert.equal(result.status, 'ready');
  assert.equal(result.error, undefined);
});

test('liaison drains output past the capture limit without classifying discarded bytes', t => {
  const chunks = process.env.LIAISON_TEST_FLOOD_50_MB === '1' ? 800 : 1;
  const result = previewWithProvider(t, { model: REFUSED_MODEL, output: `\n${REFUSAL_EVENT}\n`, chunks });
  assert.deepEqual(outcome(result), UNRELATED_FAILURE);
});

class FixtureChild extends EventEmitter {
  stdout = new PassThrough();
  stdin = { end() {} };
  exitCode = null;
  signalCode = null;

  exit(code, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  kill(signal) { this.exit(null, signal); }
}

function previewWithStream(t, child, options = {}) {
  const { state, dir } = liaisonReceiptFixture();
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return runLiaisonDraft({
    state, receiptId: '101', spawnProcess: () => child, timeoutMs: CHILD_KILL_MS,
    buildCommand: () => ({ command: 'fixture', args: [], model: REFUSED_MODEL }), ...options
  });
}

test('liaison reads a split refusal through stdout end after child exit', async t => {
  const child = new FixtureChild();
  const preview = previewWithStream(t, child);
  child.stdout.write(REFUSAL_EVENT.slice(0, 24));
  child.exit(1);
  await nextTurn();
  child.stdout.end(`${REFUSAL_EVENT.slice(24)}\n`);
  assert.equal((await preview).reason, 'model-unavailable');
});

test('liaison releases a live stdout pipe when the existing deadline expires after exit', async t => {
  const child = new FixtureChild();
  const preview = previewWithStream(t, child, { timeoutMs: 20 });
  child.exit(1);
  assert.deepEqual(outcome(await preview), UNRELATED_FAILURE);
  assert.equal(child.stdout.destroyed, true);
});

test('liaison keeps a failed stdout stream generic', async t => {
  const child = new FixtureChild();
  const preview = previewWithStream(t, child);
  child.stdout.write(`${REFUSAL_EVENT}\n`);
  child.stdout.destroy(new Error('fixture pipe failed'));
  child.exit(1);
  assert.deepEqual(outcome(await preview), UNRELATED_FAILURE);
});

test('liaison cancels while reading stdout and releases its listeners', async t => {
  const child = new FixtureChild();
  const controller = new AbortController();
  const initialEvents = child.stdout.eventNames();
  const preview = previewWithStream(t, child, { signal: controller.signal });
  child.stdout.write(REFUSAL_EVENT.slice(0, 24));
  controller.abort();
  assert.equal((await preview).reason, 'cancelled');
  await nextTurn();
  assert.equal(child.stdout.destroyed, true);
  assert.deepEqual(child.stdout.eventNames(), initialEvents);
});
