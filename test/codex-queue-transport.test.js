const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexProvider, DISPATCH_STATUSES, codexPrompt, runCodex } = require('../src/native');
const { CHILD_SELF_EXIT_MS, CHILD_TEST_TIMEOUT_MS } = require('./child-process-limits');

const THREAD = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const RECIPIENT = '11111111-1111-1111-1111-111111111111';
const APP_SERVER_ARGV = ['app-server', '--listen', 'stdio://'];
const FAKE = path.join(__dirname, 'helpers', 'fake-codex-app-server.cjs');

function fakeCodex(t, mode = 'ok') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-codex-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, '.codex');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'fake-codex-mode'), mode);
  const command = path.join(dir, 'codex');
  fs.writeFileSync(command, `#!${process.execPath}\nrequire(${JSON.stringify(FAKE)});\n`, { mode: 0o755 });
  const logPath = path.join(home, 'fake-codex.jsonl');
  const entries = () => fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  return {
    dir,
    root: path.join(home, 'sessions'),
    command,
    options: { cwd: dir, env: { ...process.env, CODEX_HOME: home } },
    entries,
    launches: () => entries().filter(entry => entry.argv),
    requests: () => entries().filter(entry => entry.request).map(entry => entry.request)
  };
}

function assertNoArgumentCarries(f, ...texts) {
  const launches = f.launches();
  assert.ok(launches.length > 0, 'the fake command never ran');
  for (const { argv } of launches) {
    for (const argument of argv) {
      for (const text of texts) assert.ok(!argument.includes(text), `argument carries message text: ${argument.slice(0, 80)}`);
    }
  }
}

function assertPinnedQueueRequest(f, text) {
  const [initialize, initialized, queued, ...rest] = f.requests();
  assert.deepEqual(rest, []);
  assert.equal(initialize.method, 'initialize');
  assert.equal(initialize.params.capabilities.experimentalApi, true);
  assert.deepEqual(initialized, { method: 'initialized' });
  assert.equal(queued.method, 'thread/queue/add');
  assert.deepEqual(Object.keys(queued.params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.equal(typeof queued.params.clientUserMessageId, 'string');
  assert.ok(queued.params.clientUserMessageId.length > 0);
  assert.deepEqual(queued.params.input, [{ type: 'text', text, text_elements: [] }]);
  return queued.params;
}

async function waitForExit(pid) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

test('Codex dispatch sends the prompt over stdin, never as an argument', async t => {
  const f = fakeCodex(t);
  const message = {
    id: '382001', channelId: '1000', guildId: '100', provider: 'codex', nativeId: THREAD, generation: 1,
    workspace: f.dir, sessionRoot: f.root, content: 'operator instruction 382 must stay off the process list', state: 'dispatching'
  };
  const outcome = await new CodexProvider({ command: f.command, root: f.root }).dispatch(message);
  const prompt = codexPrompt(message);
  assertNoArgumentCarries(f, message.content, prompt, '[[discord-surface:382001]]');
  assert.equal(outcome.status, DISPATCH_STATUSES.SUBMITTED);
  assert.deepEqual(f.launches().map(entry => entry.argv), [APP_SERVER_ARGV]);
  assert.equal(assertPinnedQueueRequest(f, prompt).threadId, THREAD);
});

test('Codex courier forwarding sends the prompt over stdin, never as an argument', async t => {
  const f = fakeCodex(t);
  const envelope = {
    type: 'discord-surface:courier:v1',
    attemptId: 'courier-attempt-382',
    messageId: 'parent-message-382',
    prompt: 'courier payload 382 must stay off the process list',
    route: { routeId: 'route-382', routeGeneration: 1 },
    parent: { guildId: '100', channelId: '1000', provider: 'codex', nativeId: RECIPIENT, generation: 1 },
    deliveryChannelId: '2000',
    sourceDestination: { guildId: '100', channelId: '2000' },
    source: { kind: 'agent', authorId: 'agent-bot' },
    packet: null,
    wire: 'courier payload 382 must stay off the process list',
    payloadHash: 'payload-hash-382',
    observerCursor: null,
    recipient: { threadId: RECIPIENT, hostId: 'host-local' },
    courier: { provider: 'codex', nativeId: THREAD, workspace: f.dir, sessionRoot: f.root, recipientThreadId: RECIPIENT, hostId: 'host-local' }
  };
  const outcome = await new CodexProvider({ command: f.command, root: f.root }).dispatchCourier(envelope);
  assertNoArgumentCarries(f, envelope.prompt, 'send_message_to_thread');
  assert.equal(outcome.status, DISPATCH_STATUSES.SUBMITTED);
  assert.deepEqual(f.launches().map(entry => entry.argv), [APP_SERVER_ARGV]);
  const [, , queued] = f.requests();
  assert.match(queued.params.input[0].text, /send_message_to_thread tool exactly once/);
  assert.ok(queued.params.input[0].text.includes(JSON.stringify(envelope.prompt)));
  assert.equal(assertPinnedQueueRequest(f, queued.params.input[0].text).threadId, THREAD);
});

const SUBMISSION = { threadId: THREAD, text: 'Reply OK 382' };

for (const mode of ['error-32601', 'error-32600', 'error-32603']) {
  test(`a ${mode.slice(5)} reply to the queue request is not submitted`, async t => {
    const f = fakeCodex(t, mode);
    const outcome = await runCodex(f.command, SUBMISSION, f.options);
    assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
    assert.match(outcome.error.message, new RegExp(mode.slice(5)));
    assert.equal(outcome.noAnswer, undefined);
    assert.equal(outcome.refused, true);
    assert.equal(f.requests().at(-1).method, 'thread/queue/add');
  });
}

for (const [mode, noAnswer, refused] of [['init-error', undefined, true], ['exit-before-init', true, undefined]]) {
  test(`${mode} before the queue request is not submitted and sends nothing`, async t => {
    const f = fakeCodex(t, mode);
    const outcome = await runCodex(f.command, SUBMISSION, f.options);
    assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
    assert.equal(outcome.noAnswer, noAnswer);
    assert.equal(outcome.refused, refused);
    assert.equal(f.requests().some(request => request.method === 'thread/queue/add'), false);
  });
}

test('an oversized line before the queue request is not submitted and is not a refusal', async t => {
  const f = fakeCodex(t, 'oversized-before-init');
  const outcome = await runCodex(f.command, SUBMISSION, f.options);
  assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
  assert.match(outcome.error.message, /oversized line/);
  assert.equal(outcome.noAnswer, undefined);
  assert.equal(outcome.refused, undefined);
  assert.equal(await waitForExit(f.launches()[0].pid), true);
});

// Only an error reply to the request the Gateway is waiting on refuses: other ids, and a late reply to initialize, do not.
for (const [mode, label] of [['foreign-error-replies', 'error replies with ids the Gateway did not send are not a refusal'],
  ['late-init-error', 'an error reply to initialize after the queue request is written is not a refusal']]) {
  test(`${label}, and the queued reply still decides`, async t => {
    const f = fakeCodex(t, mode);
    const outcome = await runCodex(f.command, SUBMISSION, f.options);
    assert.equal(outcome.status, DISPATCH_STATUSES.SUBMITTED);
    assert.equal(outcome.refused, undefined);
  });
}

for (const [label, message] of [['an invalid thread id', { nativeId: 'not-a-uuid' }], ['a session root outside sessions', { sessionRoot: '/tmp' }]]) {
  test(`Codex dispatch refuses ${label} before it starts the app server`, async t => {
    const f = fakeCodex(t);
    const outcome = await new CodexProvider({ command: f.command, root: f.root }).dispatch({
      id: '516001', channelId: '1000', guildId: '100', provider: 'codex', nativeId: THREAD, generation: 1,
      workspace: f.dir, sessionRoot: f.root, content: 'refused before start', state: 'dispatching', ...message
    });
    assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
    assert.equal(outcome.refused, true);
    assert.deepEqual(f.entries(), []);
  });
}

test('a missing Codex command is not submitted', async t => {
  const f = fakeCodex(t);
  const outcome = await runCodex(path.join(f.dir, 'no-such-codex'), SUBMISSION, f.options);
  assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
  assert.equal(outcome.noAnswer, true);
  assert.equal(outcome.refused, undefined);
});

test('an already aborted send is not submitted and starts no process', async t => {
  const f = fakeCodex(t);
  const outcome = await runCodex(f.command, SUBMISSION, { ...f.options, signal: AbortSignal.abort() });
  assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
  assert.equal(outcome.noAnswer, undefined);
  assert.equal(outcome.refused, undefined);
  assert.equal(outcome.stopped, true);
  assert.deepEqual(f.entries(), []);
});

test('an abort while the app server starts is not submitted, marked stopped, and kills the child', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const f = fakeCodex(t, 'hang-before-init');
  const controller = new AbortController();
  const pending = runCodex(f.command, SUBMISSION, { ...f.options, signal: controller.signal });
  const deadline = Date.now() + CHILD_SELF_EXIT_MS;
  while (!f.requests().some(request => request.method === 'initialize') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
  assert.equal(outcome.stopped, true);
  assert.equal(outcome.noAnswer, undefined);
  assert.deepEqual(f.requests().map(request => request.method), ['initialize']);
  assert.equal(await waitForExit(f.launches()[0].pid), true);
});

test('a courier dispatch stopped before it starts is not submitted and marked stopped', async t => {
  const f = fakeCodex(t);
  const outcome = await new CodexProvider({ command: f.command, root: f.root }).dispatchCourier({}, { signal: AbortSignal.abort() });
  assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
  assert.equal(outcome.stopped, true);
  assert.deepEqual(f.entries(), []);
});

for (const mode of ['close-after-request', 'stdout-close-after-request']) {
  test(`${mode} without a reply is uncertain`, async t => {
    const f = fakeCodex(t, mode);
    const outcome = await runCodex(f.command, SUBMISSION, f.options);
    assert.equal(outcome.status, DISPATCH_STATUSES.UNCERTAIN);
    assert.equal(outcome.noAnswer, undefined);
    assert.equal(await waitForExit(f.launches()[0].pid), true);
  });
}

// Mocked time reaches the deadline only once the fake logged `method`, then runs out the kill grace so no mocked timer outlives the test.
async function timeoutAfterRequest(t, f, method) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = runCodex(f.command, SUBMISSION, { ...f.options, timeoutMs: 300 });
  await new Promise((resolve, reject) => {
    const until = Date.now() + CHILD_SELF_EXIT_MS;
    const poll = setInterval(() => {
      const seen = f.requests().some(request => request.method === method);
      if (!seen && Date.now() < until) return;
      clearInterval(poll);
      if (seen) resolve();
      else reject(new Error(`the app server never received ${method}`));
    }, 10);
  });
  t.mock.timers.tick(300);
  t.mock.timers.runAll();
  t.mock.timers.reset();
  return pending;
}

test('a timeout before the queue request is not submitted and kills the child', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const f = fakeCodex(t, 'hang-before-init');
  const outcome = await timeoutAfterRequest(t, f, 'initialize');
  assert.equal(outcome.status, DISPATCH_STATUSES.NOT_SUBMITTED);
  assert.equal(outcome.noAnswer, true);
  assert.equal(outcome.refused, undefined);
  assert.match(outcome.error.message, /did not reply within 300 ms/);
  assert.equal(await waitForExit(f.launches()[0].pid), true);
});

test('a timeout after the queue request is uncertain and kills the child', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const f = fakeCodex(t, 'hang-after-request');
  const outcome = await timeoutAfterRequest(t, f, 'thread/queue/add');
  assert.equal(outcome.status, DISPATCH_STATUSES.UNCERTAIN);
  assert.match(outcome.error.message, /did not reply within 300 ms/);
  assert.equal(await waitForExit(f.launches()[0].pid), true);
});

test('an abort after the queue request is uncertain and kills the child', async t => {
  const f = fakeCodex(t, 'hang-after-request');
  const controller = new AbortController();
  const pending = runCodex(f.command, SUBMISSION, { ...f.options, signal: controller.signal });
  const deadline = Date.now() + 5000;
  while (!f.requests().some(request => request.method === 'thread/queue/add') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.status, DISPATCH_STATUSES.UNCERTAIN);
  assert.equal(outcome.stopped, undefined);
  assert.equal(await waitForExit(f.launches()[0].pid), true);
});

test('a repeated initialize reply sends the queue request once', async t => {
  const f = fakeCodex(t, 'double-init-reply');
  const outcome = await runCodex(f.command, SUBMISSION, f.options);
  assert.equal(outcome.status, DISPATCH_STATUSES.SUBMITTED);
  assert.equal(f.requests().filter(request => request.method === 'thread/queue/add').length, 1);
});

test('overlapping sends each get their own app server', async t => {
  const f = fakeCodex(t);
  const outcomes = await Promise.all([
    runCodex(f.command, { threadId: THREAD, text: 'first 382' }, f.options),
    runCodex(f.command, { threadId: THREAD, text: 'second 382' }, f.options)
  ]);
  assert.deepEqual(outcomes.map(outcome => outcome.status), [DISPATCH_STATUSES.SUBMITTED, DISPATCH_STATUSES.SUBMITTED]);
  assert.equal(new Set(f.launches().map(entry => entry.pid)).size, 2);
  const texts = f.requests().filter(request => request.method === 'thread/queue/add').map(request => request.params.input[0].text);
  assert.deepEqual(texts.sort(), ['first 382', 'second 382']);
});
