'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: yieldIO } = require('node:timers/promises');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createPeerMcp } = require('../src/peer/server');
const { createPeerService } = require('../src/peer/service');
const { openState } = require('../src/cli');
const { createSurfaceConsumer } = require('../src/discord');
const { CodexProvider, codexPrompt, dispatchAndObserve } = require('../src/native');
const { watchAcknowledgments, recordNativeAcknowledgment, acknowledgmentCommand } = require('../src/acknowledgment');
const { COURIER_OUTCOMES, READINESS } = require('../src/state');
const { COURIER_OUTCOME_REASONS } = require('../src/state/courier-route');
const { createWatcherFixture } = require('./helpers/watcher-retired-recovery.cjs');

const START = Date.parse('2026-10-09T12:57:44Z');
const SOURCE = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const KEY = 'wait-reason-request';
const REQUEST_ID = '30301';
const EARLIER_ID = '30300';
const EARLIER_TEXT = 'Earlier request from the operator, private wording';
const REQUEST_TEXT = 'Which release contains the change?';
const TOKEN = 'scratch-signing-key';
const MINUTES = [1, 10, 30];

// The ways a request sits without pickup, and two controls that were picked up.
const MODES = Object.freeze({
  BUSY: 'busy', LOST: 'lost', HELD: 'held', UNWRITTEN: 'unwritten', WRITE_UNKNOWN: 'write-unknown',
  WRITE_UNKNOWN_RELEASED: 'write-unknown-released', ROUTE_NOT_READY: 'route-not-ready',
  PICKED_UP: 'picked-up', COMPLETED: 'completed'
});
const BEHIND_EARLIER_WORK = [MODES.HELD, MODES.ROUTE_NOT_READY];
const UNKNOWN_WRITE = [MODES.WRITE_UNKNOWN, MODES.WRITE_UNKNOWN_RELEASED];

function bind(state, dir, provider, nativeId, channelId, threadId) {
  state.bind({ guildId: '100', channelId, provider, nativeId, workspace: dir,
    ...(provider === 'claude' ? { endpoint: path.join(dir, 'unused.sock') } : { sessionRoot: path.join(dir, 'sessions') }),
    conductorId: `${provider}-conductor`, repoKey: `github.com/example/${provider}` }, { intakeCutoff: '100' });
  state.markIntakeBoundary(channelId, 'ready', 'history covered');
  const binding = state.setBindingReadiness(channelId, 'ready', 'ready', state.getBinding(channelId));
  state.enrollThread({ threadId, parentChannelId: channelId, guildId: '100', adoptionCutoff: '100' }, binding);
  state.setThreadBaseline(threadId, '100', binding);
  state.markThreadBoundary(threadId, 'ready', 'ready', null, null, binding);
  return binding;
}

function heldStatus(state) {
  const { heldSessions } = state.statusHistory();
  const own = heldSessions.find(hold => hold.messageId === REQUEST_ID);
  const ahead = heldSessions.filter(hold => hold.messageId !== REQUEST_ID);
  return { reason: own?.reason ?? null, waitingBehind: ahead.reduce((count, hold) => count + hold.waiting, 0) };
}

async function scenario(mode, clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-wait-reason-'));
  const db = path.join(dir, 'state.sqlite');
  const { state } = openState({ 'state-dir': dir, db }, { machineIdReader: () => 'wait-reason-machine' });
  const sessionRoot = path.join(dir, 'sessions');
  const transcript = path.join(sessionRoot, `rollout-${TARGET}.jsonl`);
  const trace = (type, payload) => fs.appendFileSync(transcript,
    `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`);
  const pending = [];
  const work = [];
  const life = new AbortController();
  const inTurn = ![MODES.PICKED_UP, MODES.COMPLETED].includes(mode);
  const observations = {};
  let api, client, consumer, watcher, failure;
  try {
    fs.mkdirSync(sessionRoot);
    trace('session_meta', { id: TARGET, cwd: dir });
    if (inTurn) trace('event_msg', { type: 'task_started', turn_id: 'other' });
    state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'unused') });
    bind(state, dir, 'claude', SOURCE, '101', '102');
    const binding = bind(state, dir, 'codex', TARGET, '201', '202');
    let event, packet;
    const fetchImpl = async (url, init) => {
      if (init.method === 'GET') return Response.json({ id: '202', guild_id: '100' });
      const payload = JSON.parse(init.body.get('payload_json'));
      const file = init.body.get('files[0]');
      packet = Buffer.from(await file.arrayBuffer());
      event = { id: REQUEST_ID, guildId: '100', channelId: '202', type: 0,
        author: { id: '901', bot: true }, channel: { parentId: '201', isThread: () => true },
        content: payload.content, nonce: payload.nonce, attachments: [{ name: file.name, size: packet.length,
          contentType: file.type, url: `https://cdn.discordapp.com/attachments/202/${REQUEST_ID}/agent-message.tether` }] };
      return Response.json({ id: REQUEST_ID });
    };
    api = createPeerMcp(createPeerService({ state, stateDir: dir, provider: 'claude', token: TOKEN, fetchImpl,
      callerDependencies: { resolveClaudeCaller: async () => ({ sessionId: SOURCE, harness: 'claude-code' }) } }));
    client = new Client({ name: 'wait-reason', version: '1' });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await api.connect(serverSide);
    await client.connect(clientSide);
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const provider = new CodexProvider({ root: sessionRoot,
      acknowledgmentFor: message => acknowledgmentCommand(message, db),
      run: async (_command, submission) => {
        const id = submission.text.match(/Message ID: (\d+)\./)[1];
        if (mode === MODES.UNWRITTEN && id === REQUEST_ID) {
          return { status: 'not_submitted', beforeWrite: true, error: new Error('queue unavailable before write') };
        }
        if (UNKNOWN_WRITE.includes(mode) && id === REQUEST_ID) {
          return { status: 'uncertain', error: new Error('queue add gave no answer') };
        }
        if (mode !== MODES.LOST || id !== REQUEST_ID) pending.push(id);
        return { status: 'submitted' };
      }
    });
    consumer = createSurfaceConsumer({ state, stateDir: dir, providers: { codex: provider },
      agentCredential: () => TOKEN, agentBotId: () => '901',
      agentAttachmentFetch: async () => new Response(packet),
      sendTransportReceipt: async message => ({ messageId: message.id }), sendReply: async () => assert.fail('unexpected reply'),
      observeOptions: { logger: () => {} } });
    watcher = watchAcknowledgments({ state, send: async message => ({ targetMessageId: message.id }),
      onAcknowledged: id => consumer.releaseAcknowledged(id), logger: () => {} });
    await watcher.drain();
    const waitFor = async (check, label) => {
      const end = performance.now() + 5000;
      while (!check()) {
        if (failure) throw failure;
        if (performance.now() > end) throw new Error(`${label}: ${JSON.stringify(state.statusHistory().messages)}`);
        await yieldIO();
      }
    };
    const intake = async message => {
      let received;
      const job = consumer.handleMessage(message, life.signal, binding, (_event, result) => { received = result; });
      work.push(job);
      job.catch(error => { failure = error; });
      await waitFor(() => received, 'no intake');
      assert.equal(received.accepted, true, JSON.stringify(received));
      await consumer.waitForReceipts();
      await yieldIO();
    };
    const submitted = id => state.getMessage(id)?.state === 'submitted';
    if (BEHIND_EARLIER_WORK.includes(mode)) {
      await intake({ id: EARLIER_ID, channelId: '201', guildId: '100', author: { id: '900', bot: false }, type: 0,
        content: EARLIER_TEXT });
      await waitFor(() => submitted(EARLIER_ID), 'earlier work submitted');
    }
    const textFile = path.join(dir, 'request.txt');
    fs.writeFileSync(textFile, REQUEST_TEXT);
    const send = await call('peer_send', { peer: { conductorId: 'codex-conductor' }, text_file: textFile, dedupe_key: KEY });
    assert.equal(send.status, 'sent');
    await intake(event);
    if (mode === MODES.UNWRITTEN) await work.at(-1);
    else if (UNKNOWN_WRITE.includes(mode)) await waitFor(() => state.getMessage(REQUEST_ID).state === 'uncertain', 'request uncertain');
    else if (!BEHIND_EARLIER_WORK.includes(mode)) await waitFor(() => submitted(REQUEST_ID), 'request submitted');
    if (mode === MODES.WRITE_UNKNOWN_RELEASED) state.reconcileUncertain(REQUEST_ID, 'hold_released');
    if (mode === MODES.ROUTE_NOT_READY) state.markThreadBoundary('202', 'gap', 'route lost its history');
    if (!inTurn) {
      assert.deepEqual(pending, [REQUEST_ID]);
      const ack = recordNativeAcknowledgment(state, { provider: 'codex', messageId: REQUEST_ID,
        nativeId: TARGET, generation: binding.generation });
      assert.equal(ack.recorded, true);
      await watcher.drain();
      await yieldIO();
    }
    if (mode === MODES.COMPLETED) {
      const recipient = createPeerService({ state, stateDir: dir, provider: 'codex', token: TOKEN,
        callerDependencies: { environment: { CODEX_THREAD_ID: TARGET } },
        fetchImpl: async (url, init) => Response.json(init.method === 'GET'
          ? { id: url.split('/').at(-1), guild_id: '100' } : { id: '30302' }) });
      const reply = await recipient.send({ reply_to: KEY, text: 'The next release.', dedupe_key: 'wait-reason-result' });
      assert.equal(reply.status, 'sent');
      state.completeAgentHandledWithoutPost({ provider: 'codex', nativeId: TARGET, generation: binding.generation,
        messageId: REQUEST_ID });
    }
    for (let minute = 1; minute <= MINUTES.at(-1); minute++) {
      clock.tick(60000);
      await yieldIO();
      await yieldIO();
      if (!MINUTES.includes(minute)) continue;
      if (failure) throw failure;
      await watcher.drain();
      await consumer.waitForReceipts();
      await yieldIO();
      const result = await call('peer_result', { correlation_id: KEY });
      assert.equal(result.deliveries.length, 1);
      observations[minute] = { result, status: heldStatus(state) };
    }
    return observations;
  } finally {
    life.abort();
    consumer?.abortNativeWork();
    await watcher?.stop();
    await Promise.allSettled(work);
    await consumer?.waitForNativeWork();
    await consumer?.waitForReceipts();
    consumer?.stopTranscriptSearch();
    await client?.close();
    await api?.close();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function run(t, mode) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  try { return await scenario(mode, t.mock.timers); }
  finally { t.mock.timers.reset(); }
}

// The adapter cannot see a queued request get lost, so a dropped one reads like a waiting one: only its age grows.
const CASES = [
  { mode: MODES.BUSY, state: 'submitted', picked: false, waitReason: 'waiting_for_pickup',
    status: { reason: 'sent_not_acknowledged', waitingBehind: 0 } },
  { mode: MODES.LOST, state: 'submitted', picked: false, waitReason: 'waiting_for_pickup',
    status: { reason: 'sent_not_acknowledged', waitingBehind: 0 } },
  { mode: MODES.HELD, state: 'accepted', picked: false, waitReason: 'held_behind_earlier_work',
    status: { reason: null, waitingBehind: 1 } },
  { mode: MODES.UNWRITTEN, state: 'accepted', picked: false, waitReason: 'not_written',
    status: { reason: 'not_submitted', waitingBehind: 0 } },
  { mode: MODES.WRITE_UNKNOWN, state: 'uncertain', picked: false, waitReason: 'write_unknown',
    status: { reason: 'uncertain_delivery', waitingBehind: 0 } },
  { mode: MODES.WRITE_UNKNOWN_RELEASED, state: 'uncertain', picked: false, waitReason: 'write_unknown',
    status: { reason: null, waitingBehind: 0 } },
  { mode: MODES.ROUTE_NOT_READY, state: 'accepted', picked: false, waitReason: 'route_not_ready',
    status: { reason: 'thread_not_ready', waitingBehind: 1 } },
  { mode: MODES.PICKED_UP, state: 'submitted', picked: true, waitReason: null,
    status: { reason: null, waitingBehind: 0 } },
  { mode: MODES.COMPLETED, state: 'agent_handled_without_post', picked: true, completed: true, waitReason: null,
    status: { reason: null, waitingBehind: 0 } }
];

for (const expected of CASES) {
  test(`peer_result gives a ${expected.mode} request its age and the wait status gives it`, async t => {
    const observations = await run(t, expected.mode);
    for (const minute of MINUTES) {
      const { result, status } = observations[minute];
      const [delivery] = result.deliveries;
      assert.equal(delivery.messageId, REQUEST_ID);
      assert.deepEqual({
        state: delivery.state, nativeAcknowledged: delivery.nativeAcknowledged, completed: delivery.completed,
        ageSeconds: delivery.ageSeconds, waitReason: delivery.waitReason
      }, {
        state: expected.state, nativeAcknowledged: expected.picked, completed: expected.completed === true,
        ageSeconds: minute * 60, waitReason: expected.waitReason
      }, `${expected.mode} at ${minute} minutes`);
      assert.deepEqual(status, expected.status, `${expected.mode} status at ${minute} minutes`);
    }
  });
}

test('a held request tells the sender nothing about the earlier work it waits behind', async t => {
  const observations = await run(t, MODES.HELD);
  for (const minute of MINUTES) {
    const { result } = observations[minute];
    const text = JSON.stringify(result);
    assert.equal(result.deliveries[0].waitReason, 'held_behind_earlier_work');
    assert.deepEqual(Object.keys(result.deliveries[0]).sort(), [
      'ageSeconds', 'completed', 'completionReceiptId', 'messageId', 'nativeAcknowledged', 'state', 'waitReason'
    ]);
    assert.equal(text.includes(EARLIER_ID), false, text);
    assert.equal(text.includes(EARLIER_TEXT), false, text);
    assert.equal(text.includes('"waiting"'), false, text);
  }
});

// A store with the request accepted on the target's ready thread and no native work running, for states the
// consumer does not stop in on its own.
async function acceptedRequest(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-wait-reason-'));
  const db = path.join(dir, 'state.sqlite');
  const opened = [];
  t.after(() => {
    for (const store of opened) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = options => {
    const { state } = openState({ 'state-dir': dir, db }, { machineIdReader: () => 'wait-reason-machine', ...options });
    opened.push(state);
    return state;
  };
  const state = open();
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(dir, 'unused') });
  bind(state, dir, 'claude', SOURCE, '101', '102');
  const binding = bind(state, dir, 'codex', TARGET, '201', '202');
  let wire;
  const fetchImpl = async (_url, init) => {
    if (init.method === 'GET') return Response.json({ id: '202', guild_id: '100' });
    wire = await init.body.get('files[0]').text();
    return Response.json({ id: REQUEST_ID });
  };
  const context = { stateDir: dir, provider: 'claude', token: TOKEN, fetchImpl,
    callerDependencies: { resolveClaudeCaller: async () => ({ sessionId: SOURCE, harness: 'claude-code' }) } };
  const send = await createPeerService({ ...context, state }).send({ peer: { conductorId: 'codex-conductor' },
    dedupe_key: KEY, text: REQUEST_TEXT });
  assert.equal(send.status, 'sent');
  const accepted = state.acceptDiscordMessage({ id: REQUEST_ID, guildId: '100', channelId: '202', authorId: '901',
    isBot: true, content: wire }, { agentToken: TOKEN });
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  const delivery = async (store = state) => (await createPeerService({ ...context, state: store }).result(KEY)).deliveries[0];
  const owner = { provider: 'codex', nativeId: TARGET, generation: binding.generation, messageId: REQUEST_ID };
  return { state, dir, open, delivery, owner };
}

test('a request whose write is still under way reads write_unknown, never waiting_for_pickup', async t => {
  const { state, dir, open, delivery } = await acceptedRequest(t);
  const reader = open({ readOnly: true, requireCurrentSchema: true });
  const searching = Promise.withResolvers();
  const release = Promise.withResolvers();
  const provider = new CodexProvider({ root: path.join(dir, 'sessions'),
    run: async () => assert.fail('the queue write must not start without a cursor') });
  const work = dispatchAndObserve(state, REQUEST_ID, { codex: provider }, {
    stopSignal: new AbortController().signal,
    transcriptSearch: { async probe() { searching.resolve(); await release.promise; return undefined; } }
  });
  let during;
  try {
    await searching.promise;
    during = await delivery(reader);
  } finally {
    release.resolve();
    await work;
  }
  assert.equal(during.state, 'dispatching');
  assert.equal(during.waitReason, 'write_unknown');
  const after = await delivery(reader);
  assert.deepEqual([after.state, after.waitReason], ['accepted', 'not_written']);
});

test('a courier attempt reads not_written until a forward is claimed, then write_unknown', async t => {
  const { state, dir, delivery } = await acceptedRequest(t);
  const courier = '33333333-3333-4333-8333-333333333333';
  const sessionRoot = path.join(dir, 'sessions');
  fs.mkdirSync(sessionRoot);
  state.registerCourierRoute({ routeId: 'wait-route', routeGeneration: 1, guildId: '100', parentChannelId: '201',
    deliveryChannelId: '202', target: state.getAgentMessage(REQUEST_ID).packet.target,
    courier: { provider: 'codex', nativeId: courier, workspace: dir, sessionRoot, recipientThreadId: TARGET } });
  assert.equal(state.claimDispatch(REQUEST_ID).claimed, true);
  const prompt = codexPrompt(state.getMessage(REQUEST_ID));
  const claim = state.beginCourierAttempt(REQUEST_ID, { routeId: 'wait-route', prompt });
  assert.equal(claim.accepted, true, claim.status);
  state.recordCourierOutcome(REQUEST_ID, claim.attempt.attemptId, COURIER_OUTCOMES.SUBMITTED);
  state.markSubmitted(REQUEST_ID);
  const queued = await delivery();
  assert.deepEqual([queued.state, queued.waitReason], ['submitted', 'not_written']);
  state.claimCourierForward('wait-route', { session_id: courier, cwd: dir, transcript_path: path.join(sessionRoot, `${courier}.jsonl`),
    hook_event_name: 'PreToolUse', tool_name: 'mcp__codex_app__send_message_to_thread', tool_input: { threadId: TARGET, prompt } });
  const forwarding = await delivery();
  assert.deepEqual([forwarding.state, forwarding.waitReason], ['submitted', 'write_unknown']);
});

// The request with a courier route to the target, and a consumer whose courier answers with `courierOutcome` and whose
// direct dispatch answers with `directOutcome`, so the courier attempt retires at its pickup deadline, when told to, or
// when the courier did not queue it.
async function courierFallback(t, directOutcome, courierOutcome = () => ({ status: 'submitted' })) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const fixture = await acceptedRequest(t);
  const { state, dir, delivery } = fixture;
  const courier = '33333333-3333-4333-8333-333333333333';
  const sessionRoot = path.join(dir, 'sessions');
  fs.mkdirSync(sessionRoot, { recursive: true });
  fs.writeFileSync(path.join(sessionRoot, `${TARGET}.jsonl`), [
    { type: 'session_meta', payload: { id: TARGET, session_id: TARGET, cwd: dir } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'busy' } }
  ].map(line => `${JSON.stringify(line)}\n`).join(''));
  state.registerCourierRoute({ routeId: 'wait-route', routeGeneration: 1, guildId: '100', parentChannelId: '201',
    deliveryChannelId: '202', target: state.getAgentMessage(REQUEST_ID).packet.target,
    courier: { provider: 'codex', nativeId: courier, workspace: dir, sessionRoot, recipientThreadId: TARGET } });
  const writes = [];
  const observeUntilStopped = async (_message, _outcome, { signal }) => new Promise(resolve => {
    if (signal.aborted) resolve({ stopped: true });
    else signal.addEventListener('abort', () => resolve({ stopped: true }), { once: true });
  });
  const consumerFor = () => createSurfaceConsumer({ state, stateDir: dir, courierRoute: { routeId: 'wait-route' },
    providers: { codex: {
      async dispatchCourier() { writes.push('courier'); return courierOutcome(); },
      async dispatch() { writes.push('direct'); return directOutcome(); },
      observe: observeUntilStopped } },
    sendReply: async () => assert.fail('unexpected reply'), sendTransportReceipt: async () => ({ id: 'local' }),
    observeOptions: { logger: () => {} } });
  const jobs = [];
  let consumer = consumerFor();
  const stop = async () => {
    consumer.abortNativeWork();
    await consumer.waitForNativeWork();
    consumer.stopTranscriptSearch();
  };
  return {
    ...fixture, writes, jobs, stop,
    start: () => jobs.push(consumer.processAccepted(state.getMessage(REQUEST_ID))),
    async retireExplicitly() {
      await stop();
      consumer = consumerFor();
      state.recoverCourierAttempt(REQUEST_ID, state.getCourierAttempt(REQUEST_ID).attempt.attemptId);
      jobs.push(consumer.processAccepted(state.getMessage(REQUEST_ID)));
    },
    async reached(count, messageState) {
      const end = performance.now() + 5000;
      while (writes.length < count || state.getMessage(REQUEST_ID).state !== messageState) {
        if (performance.now() > end) throw new Error(JSON.stringify([writes, state.getMessage(REQUEST_ID).state]));
        await yieldIO();
      }
    },
    async read() {
      const result = await delivery();
      const hold = state.statusHistory().heldSessions.find(row => row.messageId === REQUEST_ID);
      return [result.ageSeconds, result.waitReason, hold?.reason ?? null];
    }
  };
}

for (const retirement of ['the courier pickup deadline', 'an explicit retirement']) {
  test(`a direct write after ${retirement} reads waiting_for_pickup at 120 s and 1,800 s`, async t => {
    const f = await courierFallback(t, () => ({ status: 'submitted' }));
    try {
      f.start();
      await f.reached(1, 'submitted');
      assert.deepEqual(await f.read(), [0, 'not_written', 'sent_not_acknowledged']);
      if (retirement === 'an explicit retirement') {
        await f.retireExplicitly();
        await f.reached(2, 'submitted');
      }
      t.mock.timers.tick(120000);
      await f.reached(2, 'submitted');
      assert.deepEqual(f.writes, ['courier', 'direct']);
      assert.equal(f.state.getCourierDeliveryStatus(REQUEST_ID).at(-1).status, 'retired');
      assert.deepEqual(await f.read(), [120, 'waiting_for_pickup', 'sent_not_acknowledged']);
      t.mock.timers.tick(28 * 60000);
      assert.deepEqual(await f.read(), [1800, 'waiting_for_pickup', 'sent_not_acknowledged']);
      recordNativeAcknowledgment(f.state, f.owner);
      assert.equal((await f.delivery()).waitReason, null);
    } finally {
      await f.stop();
      await Promise.allSettled(f.jobs);
    }
  });
}

test('a direct write with no answer after the courier pickup deadline reads write_unknown at 120 s and 1,800 s', async t => {
  const f = await courierFallback(t, () => ({ status: 'uncertain', error: new Error('queue add gave no answer') }));
  try {
    f.start();
    await f.reached(1, 'submitted');
    t.mock.timers.tick(120000);
    await f.reached(2, 'uncertain');
    assert.deepEqual(f.writes, ['courier', 'direct']);
    assert.equal(f.state.getCourierDeliveryStatus(REQUEST_ID).at(-1).status, 'retired');
    assert.deepEqual(await f.read(), [120, 'write_unknown', 'uncertain_delivery']);
    t.mock.timers.tick(28 * 60000);
    assert.deepEqual(await f.read(), [1800, 'write_unknown', 'uncertain_delivery']);
  } finally {
    await f.stop();
    await Promise.allSettled(f.jobs);
  }
});

test('a refused retry after a reconciled unknown write, following a retired courier attempt, reads write_unknown', async t => {
  const { state, dir, delivery } = await acceptedRequest(t);
  const courier = '33333333-3333-4333-8333-333333333333';
  const sessionRoot = path.join(dir, 'sessions');
  fs.mkdirSync(sessionRoot, { recursive: true });
  fs.writeFileSync(path.join(sessionRoot, `${TARGET}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: TARGET, session_id: TARGET, cwd: dir } })}\n`);
  state.registerCourierRoute({ routeId: 'wait-route', routeGeneration: 1, guildId: '100', parentChannelId: '201',
    deliveryChannelId: '202', target: state.getAgentMessage(REQUEST_ID).packet.target,
    courier: { provider: 'codex', nativeId: courier, workspace: dir, sessionRoot, recipientThreadId: TARGET } });
  assert.equal(state.claimDispatch(REQUEST_ID).claimed, true);
  const attempt = state.beginCourierAttempt(REQUEST_ID, { routeId: 'wait-route', prompt: codexPrompt(state.getMessage(REQUEST_ID)) });
  state.recordCourierOutcome(REQUEST_ID, attempt.attempt.attemptId, COURIER_OUTCOMES.SUBMITTED);
  state.markSubmitted(REQUEST_ID);
  state.recoverCourierAttempt(REQUEST_ID, attempt.attempt.attemptId);
  const answers = [{ status: 'uncertain', error: new Error('queue add gave no answer') },
    { status: 'not_submitted', error: new Error('queue add refused'), refused: true }];
  const provider = new CodexProvider({ root: sessionRoot, run: async () => answers.shift() ?? assert.fail('a third queue write') });
  const read = async () => {
    const result = await delivery();
    const hold = state.statusHistory().heldSessions.find(row => row.messageId === REQUEST_ID);
    return [result.state, result.waitReason, hold?.reason ?? null];
  };
  assert.equal((await dispatchAndObserve(state, REQUEST_ID, { codex: provider })).status, 'uncertain');
  assert.deepEqual(await read(), ['uncertain', 'write_unknown', 'uncertain_delivery']);
  state.reconcileUncertain(REQUEST_ID, 'not_submitted');
  assert.equal((await dispatchAndObserve(state, REQUEST_ID, { codex: provider })).status, 'not_submitted');
  assert.equal(state.getCourierDeliveryStatus(REQUEST_ID).at(-1).status, 'retired');
  assert.deepEqual(await read(), ['uncertain', 'write_unknown', 'uncertain_delivery']);
});

const INITIALIZE_REFUSED = () => ({ status: 'not_submitted', refused: true, beforeWrite: true,
  error: new Error('Codex initialize failed (-32600): initialize refused') });

// A courier attempt that ended at the queue boundary, settled through the store's own transitions.
function boundaryAttempt(state, dir, outcomeDetail) {
  const courier = '33333333-3333-4333-8333-333333333333';
  const sessionRoot = path.join(dir, 'sessions');
  fs.mkdirSync(sessionRoot, { recursive: true });
  state.registerCourierRoute({ routeId: 'wait-route', routeGeneration: 1, guildId: '100', parentChannelId: '201',
    deliveryChannelId: '202', target: state.getAgentMessage(REQUEST_ID).packet.target,
    courier: { provider: 'codex', nativeId: courier, workspace: dir, sessionRoot, recipientThreadId: TARGET } });
  assert.equal(state.claimDispatch(REQUEST_ID).claimed, true);
  const claim = state.beginCourierAttempt(REQUEST_ID, { routeId: 'wait-route', prompt: codexPrompt(state.getMessage(REQUEST_ID)) });
  assert.equal(claim.accepted, true, claim.status);
  state.recordCourierOutcome(REQUEST_ID, claim.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED, outcomeDetail);
  state.markNotSubmitted(REQUEST_ID, new Error('courier dispatch not_submitted'));
  return claim.attempt.attemptId;
}

async function stepRead(state, delivery) {
  const result = await delivery();
  const hold = state.statusHistory().heldSessions.find(row => row.messageId === REQUEST_ID);
  return [result.state, result.waitReason, hold?.reason ?? null, state.getCourierDeliveryStatus(REQUEST_ID).at(-1).status];
}

test('a courier attempt retired at the queue boundary reads not_written until the parent writes', async t => {
  const { state, dir, delivery } = await acceptedRequest(t);
  boundaryAttempt(state, dir, { reason: COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION });
  assert.deepEqual(await stepRead(state, delivery), ['accepted', 'not_written', 'not_submitted', 'retired']);
  assert.equal(state.claimDispatch(REQUEST_ID).claimed, true);
  assert.deepEqual(await stepRead(state, delivery), ['dispatching', 'write_unknown', 'sent_not_acknowledged', 'retired']);
  state.markSubmitted(REQUEST_ID);
  assert.deepEqual(await stepRead(state, delivery), ['submitted', 'waiting_for_pickup', 'sent_not_acknowledged', 'retired']);
});

test('the parent write after a courier attempt not submitted reads write_unknown under way, then waiting_for_pickup at 120 s and 1,800 s',
  async t => {
    const written = Promise.withResolvers();
    const f = await courierFallback(t, () => written.promise.then(() => ({ status: 'submitted' })), INITIALIZE_REFUSED);
    try {
      f.start();
      await f.reached(2, 'dispatching');
      assert.equal(f.state.getCourierDeliveryStatus(REQUEST_ID).at(-1).status, 'retired');
      assert.deepEqual(await f.read(), [0, 'write_unknown', 'sent_not_acknowledged']);
      written.resolve();
      await f.reached(2, 'submitted');
      t.mock.timers.tick(120000);
      assert.deepEqual(await f.read(), [120, 'waiting_for_pickup', 'sent_not_acknowledged']);
      t.mock.timers.tick(28 * 60000);
      assert.deepEqual(await f.read(), [1800, 'waiting_for_pickup', 'sent_not_acknowledged']);
      assert.deepEqual(f.writes, ['courier', 'direct']);
      recordNativeAcknowledgment(f.state, f.owner);
      assert.equal((await f.delivery()).waitReason, null);
    } finally {
      written.resolve();
      await f.stop();
      await Promise.allSettled(f.jobs);
    }
  });

test('the parent write with no answer after a courier attempt not submitted reads write_unknown at 120 s and 1,800 s', async t => {
  const f = await courierFallback(t, () => ({ status: 'uncertain', error: new Error('queue add gave no answer') }), INITIALIZE_REFUSED);
  try {
    f.start();
    await f.reached(2, 'uncertain');
    assert.equal(f.state.getCourierDeliveryStatus(REQUEST_ID).at(-1).status, 'retired');
    t.mock.timers.tick(120000);
    assert.deepEqual(await f.read(), [120, 'write_unknown', 'uncertain_delivery']);
    t.mock.timers.tick(28 * 60000);
    assert.deepEqual(await f.read(), [1800, 'write_unknown', 'uncertain_delivery']);
    assert.deepEqual(f.writes, ['courier', 'direct']);
  } finally {
    await f.stop();
    await Promise.allSettled(f.jobs);
  }
});

test('a watcher notice retired at the queue boundary and held for explicit recovery reads not_written', async t => {
  const { f, message } = createWatcherFixture(t);
  const consumer = createSurfaceConsumer({ state: f.state, stateDir: f.dir, courierRoute: { routeId: f.route.routeId },
    providers: { codex: {
      dispatchCourier: async () => INITIALIZE_REFUSED(),
      dispatch: async () => ({ status: 'submitted' }),
      observe: async () => ({ stopped: true }) } },
    sendReply: async () => assert.fail('unexpected reply'), sendTransportReceipt: async () => ({ id: 'local' }),
    observeOptions: { logger: () => {} } });
  t.after(async () => {
    consumer.abortNativeWork();
    await consumer.waitForNativeWork();
    consumer.stopTranscriptSearch();
  });
  await consumer.processAccepted(f.state.getMessage(message.id), null, { continueUntilFinal: false, awaitDispatchOutcome: true });
  const read = () => {
    const stored = f.state.getMessage(message.id);
    const hold = f.state.statusHistory().heldSessions.find(row => row.messageId === message.id);
    return [stored.state, f.state.deliveryWait(stored), hold?.reason ?? null, f.state.getCourierDeliveryStatus(message.id).at(-1).status];
  };
  assert.deepEqual(read(), ['accepted', 'not_written', 'not_submitted', 'retired']);
  f.state.recoverCourierAttempt(message.id, f.state.getCourierAttempt(message.id).attempt.attemptId);
  assert.deepEqual(read(), ['accepted', 'not_written', 'not_submitted', 'retired']);
});

test('an older courier record with no reason reads not_written before and after explicit recovery, then follows the parent write',
  async t => {
    const { state, dir, delivery } = await acceptedRequest(t);
    const attemptId = boundaryAttempt(state, dir, {});
    assert.deepEqual(await stepRead(state, delivery), ['accepted', 'not_written', 'not_submitted', 'not_applicable']);
    state.recoverCourierAttempt(REQUEST_ID, attemptId);
    assert.deepEqual(await stepRead(state, delivery), ['accepted', 'not_written', 'not_submitted', 'retired']);
    assert.equal(state.claimDispatch(REQUEST_ID).claimed, true);
    assert.deepEqual(await stepRead(state, delivery), ['dispatching', 'write_unknown', 'sent_not_acknowledged', 'retired']);
    state.markSubmitted(REQUEST_ID);
    assert.deepEqual(await stepRead(state, delivery), ['submitted', 'waiting_for_pickup', 'sent_not_acknowledged', 'retired']);
  });

test('a request with a failed write of its own reads not_written while it also waits behind earlier work', async t => {
  const { state, delivery } = await acceptedRequest(t);
  const failed = await dispatchAndObserve(state, REQUEST_ID, { codex: { async dispatch() {
    return { status: 'not_submitted', beforeWrite: true, error: new Error('transcript search is busy') };
  } } });
  assert.equal(failed.status, 'not_submitted');
  assert.equal(state.acceptDiscordMessage({ id: EARLIER_ID, guildId: '100', channelId: '201', authorId: '900', isBot: false,
    content: EARLIER_TEXT }, { ready: true }).accepted, true);
  assert.equal(state.claimDispatch(EARLIER_ID).claimed, true);
  state.markSubmitted(EARLIER_ID);
  const holds = state.statusHistory().heldSessions;
  assert.equal(holds.find(hold => hold.messageId === REQUEST_ID).reason, 'not_submitted');
  assert.equal(holds.find(hold => hold.messageId === EARLIER_ID).waiting, 1);
  assert.equal((await delivery()).waitReason, 'not_written');
});

test('the age counts whole seconds after a partial second', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const { delivery } = await acceptedRequest(t);
  t.mock.timers.tick(1950);
  assert.equal((await delivery()).ageSeconds, 1);
});

test('a request refused because the parent route is recovering reads route_not_ready', async t => {
  const { state, delivery } = await acceptedRequest(t);
  state.setBindingReadiness('201', READINESS.RECOVERING, 'intake recovery in progress', state.getBinding('201'));
  assert.equal(state.getMessageRoute('202').enrollment.state, 'ready');
  assert.equal(state.claimDispatch(REQUEST_ID).reason, 'binding-not-ready');
  const refused = await delivery();
  assert.deepEqual([refused.state, refused.waitReason], ['accepted', 'route_not_ready']);
});

test('a request the session acknowledged does not read not_written after a refused retry and a resend approval', async t => {
  const { state, delivery, owner } = await acceptedRequest(t);
  assert.equal(state.claimDispatch(REQUEST_ID).claimed, true);
  state.markUncertain(REQUEST_ID, new Error('queue add gave no answer'));
  state.reconcileUncertain(REQUEST_ID, 'not_submitted');
  const retry = state.claimDispatch(REQUEST_ID);
  assert.equal(retry.claimed, true);
  recordNativeAcknowledgment(state, owner);
  state.markDispatchFailed(REQUEST_ID, new Error('queue refused'), { claimReceiptId: retry.claimReceiptId });
  state.approveRefusedDispatchResend(REQUEST_ID, 2);
  const resend = await delivery();
  assert.deepEqual([resend.state, resend.nativeAcknowledged, resend.waitReason], ['accepted', true, null]);
});

test('the age is never negative, and a date the store cannot read gives no age', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const { state, delivery } = await acceptedRequest(t);
  const setAcceptedAt = value => state.db.prepare('UPDATE messages SET created_at=? WHERE discord_id=?').run(value, REQUEST_ID);
  setAcceptedAt(new Date(START + 1500).toISOString());
  assert.equal((await delivery()).ageSeconds, 0);
  setAcceptedAt('not a date');
  assert.equal((await delivery()).ageSeconds, null);
});

test('the wait vocabulary is the five words the reference page defines', () => {
  const { DELIVERY_WAIT } = require('../src/state/delivery-wait');
  assert.deepEqual(Object.values(DELIVERY_WAIT).sort(), [
    'held_behind_earlier_work', 'not_written', 'route_not_ready', 'waiting_for_pickup', 'write_unknown'
  ]);
});
