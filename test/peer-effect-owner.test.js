'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rejectionViolations, wiringViolations, realSources, ownerViolations, REFUSAL } = require('./peer-effects/owner-inventory');
const { buildHarness, directSnapshot, boardSnapshot, fetchEventIndex, assertBracketed, boardRun, boardFixtureBoardRows } = require('./peer-effects/execution-fixtures');

test('transport inventory pins every peer network effect and the channel-list lookup', async t => {
  assert.deepEqual(ownerViolations(realSources()), []);

  // The channel-list lookup is bracketed: the post-assertion still runs when
  // loadChannels itself rejects, so a caller change during the failed lookup
  // refuses instead of returning the transport error.
  const { fixture } = require('./fixtures/peer-fixture');
  const f = fixture(t);
  f.enroll('102');
  const CHANGED = '99999999-9999-9999-9999-999999999999';
  let current = '11111111-1111-1111-1111-111111111111';
  const { createPeerService } = require('../src/peer/service');
  const peer = createPeerService({
    state: f.state,
    provider: 'claude',
    token: 'fixture',
    callerDependencies: { resolveClaudeCaller: async () => ({ harness: 'claude-code', sessionId: current }) },
    loadChannels: async () => { current = CHANGED; throw new Error('simulated channel list failure'); },
    fetchImpl: async () => { throw new Error('no network expected'); }
  });
  await assert.rejects(peer.send({ peer: { channelName: 'general' }, text: 'hello', dedupe_key: 'owner-channel-list' }),
    REFUSAL, 'a caller change during a failed channel list must refuse');
  assert.equal(f.state.directPostRows('owner-channel-list').length, 0, 'no attempt after the refusal');

  // With a stable caller the post-assertion still runs and the original
  // channel-list transport error propagates unchanged.
  const stable = fixture(t);
  stable.enroll('102');
  const stableError = new Error('simulated channel list failure');
  const stablePeer = createPeerService({
    state: stable.state,
    provider: 'claude',
    token: 'fixture',
    callerDependencies: { resolveClaudeCaller: async () => ({ harness: 'claude-code', sessionId: '11111111-1111-1111-1111-111111111111' }) },
    loadChannels: async () => { throw stableError; },
    fetchImpl: async () => { throw new Error('no network expected'); }
  });
  await assert.rejects(stablePeer.send({ peer: { channelName: 'general' }, text: 'hello', dedupe_key: 'owner-channel-list-stable' }),
    error => { assert.strictEqual(error, stableError); return true; },
    'a stable caller sees the original channel-list transport error');
  assert.equal(stable.state.directPostRows('owner-channel-list-stable').length, 0);
});

test('effect inventory traverses declarations without initializers', () => {
  const sources = realSources();
  sources['src/direct-post.ts'] += '\nlet uninitializedInventoryValue: unknown;\ntry { throw new Error(); } catch (inventoryError) {}\n';
  assert.deepEqual(ownerViolations(sources), []);
  sources['src/direct-post.ts'] += '\nasync function inventoryProbe() { await sendDiscordMessage(); }\n';
  assert.notDeepEqual(ownerViolations(sources), []);
});

test('public peer roles supply the caller assertion from the peer caller owner', () => {
  const sources = realSources();
  assert.deepEqual(wiringViolations(sources), []);
});

test('the wiring inventory reads an inline createCallerAssertion call as the factory', () => {
  const rewrite = (sources, file, find, replace) => {
    assert.equal(sources[file].split(find).length, 2, `${file} has one ${JSON.stringify(find)}`);
    return { ...sources, [file]: sources[file].replace(find, replace) };
  };
  const inline = factory => {
    const sources = rewrite(realSources(), 'src/peer/service.js', '          assertCallerCurrent,\n',
      `          assertCallerCurrent: ${factory}(state, provider, callerDependencies, initial),\n`);
    return rewrite(sources, 'src/peer/post.js', '    assertCallerCurrent };',
      `    assertCallerCurrent: ${factory}(state, provider, callerDependencies, binding) };`);
  };
  assert.deepEqual(wiringViolations(inline('createCallerAssertion')), []);
  assert.deepEqual(wiringViolations(inline('wrapAssertion')), [
    'src/peer/service.js: assertCallerCurrent is not derived from createCallerAssertion',
    'src/peer/post.js: runDirectPost assertion is not derived from createCallerAssertion',
    'src/peer/post.js: runBoardRefresh assertion is not derived from createCallerAssertion'
  ]);
});

test('the caller assertion factory compares all five captured identity fields', async t => {
  const { TransportRejection } = require('../dist/direct-post/transport-rejection');
  for (const reason of [null, undefined, false, 0, '']) {
    const rejection = new TransportRejection();
    assert.equal(rejection.rejected, false);
    rejection.capture(reason);
    assert.equal(rejection.rejected, true);
    assert.strictEqual(rejection.reason, reason);
  }
  const { fixture, service, addRecipient } = require('./fixtures/peer-fixture');
  for (const reason of [null, undefined]) {
    const f = fixture(t);
    f.enroll('102');
    addRecipient(f);
    let caught = false;
    let observed;
    const peer = service(f, { loadChannels: async () => { throw reason; } });
    try {
      await peer.send({ peer: { channelName: 'recipient' }, text: 'hi', dedupe_key: 'empty-rejection' });
    } catch (error) {
      caught = true;
      observed = error;
    }
    assert.equal(caught, true);
    assert.strictEqual(observed, reason);
    assert.equal(f.state.directPostRows('empty-rejection').length, 0);
  }

  const { createCallerAssertion, resolvePeerCaller } = require('../src/peer/caller');
  const ORIGINAL = '11111111-1111-1111-1111-111111111111';
  const CHANGED = '99999999-9999-9999-9999-999999999999';
  const CODEX_ID = '22222222-2222-2222-2222-222222222222';

  function capturedId(state) {
    return state.getBinding('101').nativeId;
  }

  function claudeDeps(sessionId) {
    return { resolveClaudeCaller: async () => ({ harness: 'claude-code', sessionId }) };
  }

  const base = fixture(t);
  const captured = await resolvePeerCaller(base.state, 'claude', claudeDeps(ORIGINAL));
  const assertion = createCallerAssertion(base.state, 'claude', claudeDeps(ORIGINAL), captured);
  await assertion();
  await assertion(undefined);

  const aborted = new AbortController();
  aborted.abort();
  let resolverCalls = 0;
  const abortedAssertion = createCallerAssertion(base.state, 'claude', {
    resolveClaudeCaller: async () => { resolverCalls += 1; return { harness: 'claude-code', sessionId: ORIGINAL }; }
  }, captured);
  await assert.rejects(abortedAssertion(aborted.signal), REFUSAL);
  assert.equal(resolverCalls, 0, 'an already-aborted assertion refuses before the resolver runs');

  // Case-only UUID spelling stays equivalent.
  const caseFold = fixture(t);
  caseFold.state.db.prepare("UPDATE bindings SET native_id=upper(native_id) WHERE channel_id='101'").run();
  const foldedCaptured = { ...captured, nativeId: capturedId(caseFold.state).toLowerCase() };
  await createCallerAssertion(caseFold.state, 'claude', claudeDeps(capturedId(caseFold.state)), foldedCaptured)();

  // Mutating the original captured object cannot change the frozen expectation.
  const frozen = fixture(t);
  const mutable = { ...captured, nativeId: capturedId(frozen.state) };
  const frozenAssertion = createCallerAssertion(frozen.state, 'claude', claudeDeps(mutable.nativeId), mutable);
  mutable.channelId = '999';
  mutable.guildId = '999';
  mutable.generation = 999;
  mutable.nativeId = CHANGED;
  mutable.provider = 'codex';
  await frozenAssertion();

  // Each identity field is replaced independently and every change refuses.
  const cases = [
    {
      name: 'provider',
      setup() {
        const f = fixture(t);
        f.state.bind({ guildId: '100', channelId: '301', provider: 'codex', nativeId: CODEX_ID,
          workspace: '/tmp', conductorId: 'codex-owner', repoKey: 'github.com/test/codex' }, { intakeCutoff: '100' });
        return { state: f.state, provider: 'codex', deps: { resolveCodexCaller: async () => ({ sessionId: CODEX_ID, threadId: CODEX_ID, turnId: 't1' }) } };
      }
    },
    {
      name: 'guildId',
      setup() {
        const f = fixture(t);
        const id = capturedId(f.state);
        f.state.setConfig({ guildId: '200' });
        f.state.db.prepare("UPDATE bindings SET guild_id='200' WHERE channel_id='101'").run();
        return { state: f.state, provider: 'claude', deps: claudeDeps(id) };
      }
    },
    {
      name: 'channelId',
      setup() {
        const f = fixture(t);
        const id = capturedId(f.state);
        f.state.db.exec('PRAGMA defer_foreign_keys = ON');
        f.state.db.exec('BEGIN');
        f.state.db.prepare("UPDATE bindings SET channel_id='103' WHERE channel_id='101'").run();
        f.state.db.prepare("UPDATE thread_enrollments SET parent_channel_id='103' WHERE parent_channel_id='101'").run();
        f.state.db.exec('COMMIT');
        return { state: f.state, provider: 'claude', deps: claudeDeps(id) };
      }
    },
    {
      name: 'nativeId',
      setup() {
        const f = fixture(t);
        f.state.db.prepare("UPDATE bindings SET native_id=? WHERE channel_id='101'").run(CHANGED);
        return { state: f.state, provider: 'claude', deps: claudeDeps(CHANGED) };
      }
    },
    {
      name: 'generation',
      setup() {
        const f = fixture(t);
        const id = capturedId(f.state);
        f.state.db.prepare("UPDATE bindings SET generation=generation+1 WHERE channel_id='101'").run();
        return { state: f.state, provider: 'claude', deps: claudeDeps(id) };
      }
    }
  ];
  for (const scenario of cases) {
    const { state, provider, deps } = scenario.setup();
    await assert.rejects(createCallerAssertion(state, provider, deps, captured)(),
      REFUSAL, `${scenario.name} replacement must refuse`);
  }

  // The provider case above also changes channel and session; here only the provider differs.
  const providerOnly = fixture(t);
  providerOnly.state.db.prepare("UPDATE bindings SET provider='codex' WHERE channel_id='101'").run();
  const codexDeps = { resolveCodexCaller: async () => ({ sessionId: ORIGINAL, threadId: ORIGINAL, turnId: 't1' }) };
  const identity = ({ provider, guildId, channelId, nativeId, generation }) => ({ provider, guildId, channelId, nativeId, generation });
  assert.deepEqual(identity(await resolvePeerCaller(providerOnly.state, 'codex', codexDeps)),
    { ...identity(captured), provider: 'codex' });
  await assert.rejects(createCallerAssertion(providerOnly.state, 'codex', codexDeps, captured)(),
    /native caller must be revalidated: peer caller changed/, 'provider-only replacement must refuse');
});

test('rejected destination GET checks readiness after successful caller revalidation', async t => {
  const { agentFixture, CLAUDE } = require('./direct-post-fixture');
  const { runDirectPost } = require('../src/direct-post');
  const { READINESS } = require('../src/state');
  const target = require('../src/agent-message').issueAgentAddress({
    guildId: '100', channelId: '102', provider: 'claude', nativeId: CLAUDE, generation: 1
  }, 'fixture');
  for (const mode of ['stable', 'source', 'destination']) {
    const f = agentFixture(t);
    const requestId = `rejected-get-ready-${mode}`;
    fs.writeFileSync(f.textFile, 'readiness after rejected lookup');
    let fetched = false;
    let validatedAfterGet = false;
    let destinationCurrent = true;
    const methods = [];
    const result = await runDirectPost({
      state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      agentThreadId: f.agentThreadId, textFile: f.textFile, dedupeKey: requestId,
      agentTarget: target,
      agentDestinationCurrent: () => destinationCurrent,
      assertCallerCurrent: async () => {
        if (!fetched) return;
        validatedAfterGet = true;
        if (mode === 'source') {
          f.state.setBindingReadiness('101', READINESS.GAP, 'source changed after lookup', f.state.getBinding('101'));
        }
        if (mode === 'destination') destinationCurrent = false;
      },
      fetchImpl: async (_url, options) => {
        methods.push(options.method);
        fetched = true;
        throw new Error('destination lookup failed');
      }
    });
    assert.equal(validatedAfterGet, true);
    assert.deepEqual(methods, ['GET']);
    assert.equal(result.status, mode === 'stable' ? 'not_sent' : 'stale');
    const snapshot = directSnapshot(f.state, requestId);
    assert.equal(snapshot.attempts, 0);
    assert.equal(snapshot.outcomes.at(-1).detail.phase, 'preflight');
    assert.equal(snapshot.outcomes.at(-1).detail.outcome, mode === 'stable' ? 'not_sent' : 'stale');
  }
});

test('direct-post and board execution bracket each network effect with the assertion', async t => {
  const { agentFixture, response, CLAUDE } = require('./direct-post-fixture');
  const { runDirectPost } = require('../src/direct-post');
  const boardFixture = require('./board-refresh-fixture');
  const { runBoardRefresh, BOARD_OUTCOMES } = boardFixture;

  const destination = { guildId: '100', channelId: '102', provider: 'claude', nativeId: CLAUDE, generation: 1 };
  const channelResponse = () => ({ ok: true, status: 200, json: async () => ({ id: destination.channelId, guild_id: destination.guildId }), body: { cancel() {} } });
  const agentTarget = require('../src/agent-message').issueAgentAddress(destination, 'fixture');
  const directFetch = harness => harness.wrapFetch(async (url, options) => options.method === 'GET'
    ? channelResponse()
    : response('direct-1'));

  // Direct-post: successful send persists the sent receipt before its post-assert.
  {
    const f = agentFixture(t);
    fs.writeFileSync(f.textFile, 'sequence text');
    const harness = buildHarness({ snapshot: () => directSnapshot(f.state, 'sequence-ok') });
    const result = await runDirectPost({
      state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      agentThreadId: f.agentThreadId, textFile: f.textFile, dedupeKey: 'sequence-ok',
      agentTarget,
      assertCallerCurrent: harness.assertCallerCurrent,
      fetchImpl: directFetch(harness)
    });
    assert.equal(result.status, 'sent');
    assertBracketed(harness.events, 'GET');
    const postIndex = fetchEventIndex(harness.events, 'POST');
    assert.ok(postIndex > 0);
    assertBracketed(harness.events, 'POST');
    assert.equal(harness.events[postIndex + 1].kind === 'assert', true, 'an assertion follows the POST');
    assert.equal(harness.events.at(-1).snapshot.sent, true, 'the sent receipt is persisted before the post-assert');
  }

  // Direct-post: a successful receipt survives a post-assertion refusal.
  {
    const f = agentFixture(t);
    fs.writeFileSync(f.textFile, 'sequence refusal');
    const requestId = 'sequence-post-refusal';
    const harness = buildHarness({
      snapshot: () => directSnapshot(f.state, requestId),
      rejectWhen: ({ fetchCount }) => fetchCount >= 2
    });
    await assert.rejects(runDirectPost({
      state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      agentThreadId: f.agentThreadId, textFile: f.textFile, dedupeKey: requestId,
      agentTarget,
      assertCallerCurrent: harness.assertCallerCurrent,
      fetchImpl: directFetch(harness)
    }), REFUSAL);
    const snapshot = directSnapshot(f.state, requestId);
    assert.equal(snapshot.outcomes.length, 1, 'sent evidence saved exactly once');
    assert.equal(snapshot.outcomes[0].detail.outcome, 'sent');
    assert.equal(snapshot.outcomes[0].detail.messageId, 'direct-1');
  }

  // Direct-post: an unknown outcome survives a post-assertion refusal.
  {
    const f = agentFixture(t);
    fs.writeFileSync(f.textFile, 'sequence unknown');
    const requestId = 'sequence-unknown';
    const networkError = new Error('simulated transport failure');
    const harness = buildHarness({
      snapshot: () => directSnapshot(f.state, requestId),
      rejectWhen: ({ fetchCount }) => fetchCount >= 2
    });
    await assert.rejects(runDirectPost({
      state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      agentThreadId: f.agentThreadId, textFile: f.textFile, dedupeKey: requestId,
      agentTarget,
      assertCallerCurrent: harness.assertCallerCurrent,
      fetchImpl: harness.wrapFetch(async (url, options) => {
        if (options.method === 'GET') return channelResponse();
        throw networkError;
      })
    }), REFUSAL);
    const snapshot = directSnapshot(f.state, requestId);
    assert.equal(snapshot.unknown, true, 'the unknown classification is preserved');
    assert.equal(snapshot.outcomes.length, 1);
  }

  // Direct-post: a rejected destination GET persists its existing preflight
  // classification before the refusal escapes.
  {
    const f = agentFixture(t);
    fs.writeFileSync(f.textFile, 'sequence preflight');
    const requestId = 'sequence-preflight';
    const harness = buildHarness({
      snapshot: () => directSnapshot(f.state, requestId),
      rejectWhen: ({ fetchCount }) => fetchCount >= 1
    });
    await assert.rejects(runDirectPost({
      state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      agentThreadId: f.agentThreadId, textFile: f.textFile, dedupeKey: requestId,
      agentTarget,
      assertCallerCurrent: harness.assertCallerCurrent,
      fetchImpl: harness.wrapFetch(async () => { throw new Error('destination lookup failed'); })
    }), REFUSAL);
    const snapshot = directSnapshot(f.state, requestId);
    assert.equal(snapshot.outcomes.length, 1, 'a preflight receipt is persisted before the refusal');
    assert.equal(snapshot.outcomes[0].detail.phase, 'preflight');
    assert.equal(snapshot.outcomes[0].detail.outcome, 'not_sent', 'the existing destination-GET classification is preserved');
    assert.equal(snapshot.attempts, 0, 'no mutation attempt is recorded');
  }

  // Board: successful refresh persists applied evidence before its post-assert.
  {
    const f = boardFixture.fixture();
    t.after(() => f.state.close());
    const requestId = 'sequence-board-ok';
    const board = { content: 'old board' };
    const harness = buildHarness({ snapshot: () => boardSnapshot(f.state, requestId) });
    const result = await boardRun(f, 'new board', requestId, harness, board);
    assert.equal(result.status, BOARD_OUTCOMES.APPLIED);
    assertBracketed(harness.events, 'GET');
    const patchIndex = fetchEventIndex(harness.events, 'PATCH');
    assert.ok(patchIndex > 0, 'the refresh PATCHes once');
    assertBracketed(harness.events, 'PATCH');
    assert.equal(harness.events.at(-1).snapshot.applied, true, 'applied evidence is persisted before the post-assert');
  }

  // Board: applied evidence survives a post-assertion refusal with no resend.
  {
    const f = boardFixture.fixture();
    t.after(() => f.state.close());
    const requestId = 'sequence-board-post-refusal';
    const board = { content: 'old board' };
    const harness = buildHarness({
      snapshot: () => boardSnapshot(f.state, requestId),
      rejectWhen: ({ snapshot }) => snapshot.applied
    });
    let patches = 0;
    await assert.rejects(boardRun(f, 'new board', requestId, harness, board, {
      onPatch() { patches += 1; }
    }), REFUSAL);
    assert.equal(patches, 1, 'exactly one PATCH before the post-assertion refusal');
    const snapshot = boardSnapshot(f.state, requestId);
    assert.equal(snapshot.applied, true, 'applied evidence is retained');
    assert.equal(snapshot.outcomes.length, 1, 'applied evidence is saved exactly once');
    assert.equal(snapshot.outcomes[0].detail.outcome, 'applied');
  }

  // Board: each rejected GET refuses with no attempt or outcome and no later GET.
  for (const boundary of [1, 2, 3]) {
    const f = boardFixture.fixture();
    t.after(() => f.state.close());
    const requestId = `sequence-board-get-${boundary}`;
    const networkError = new Error(`board GET ${boundary} failed`);
    const harness = buildHarness({
      snapshot: () => boardSnapshot(f.state, requestId),
      rejectWhen: ({ fetchCount }) => fetchCount >= boundary
    });
    let gets = 0;
    await assert.rejects(boardRun(f, 'new board', requestId, harness, { content: 'old board' }, {
      onGet() { gets += 1; if (gets === boundary) throw networkError; }
    }), REFUSAL, `board GET ${boundary} refusal`);    assert.equal(gets, boundary, 'GETs stop at the rejected lookup');
    const snapshot = boardSnapshot(f.state, requestId);
    assert.equal(snapshot.attempts.length, 0, 'no admission after a rejected board GET');
    assert.equal(snapshot.outcomes.length, 0, 'no outcome after a rejected board GET');
  }

  // Board: a stable caller lets the original transport error propagate unchanged.
  {
    const f = boardFixture.fixture();
    t.after(() => f.state.close());
    const harness = buildHarness({ snapshot: () => boardSnapshot(f.state, 'sequence-board-stable') });
    const networkError = new Error('stable board transport failure');
    await assert.rejects(boardRun(f, 'new board', 'sequence-board-stable', harness, { content: 'old board' }, {
      onGet() { throw networkError; }
    }), error => { assert.strictEqual(error, networkError); return true; });
    const snapshot = boardSnapshot(f.state, 'sequence-board-stable');
    assert.equal(snapshot.attempts.length, 0);
    assert.equal(snapshot.outcomes.length, 0, 'no board preflight classification is persisted');
  }

  // Board: an admitted attempt whose caller switches before the PATCH records the
  // same attempt as stale known-unsent and issues zero PATCHes.
  {
    const f = boardFixture.fixture();
    t.after(() => f.state.close());
    const requestId = 'sequence-board-stale';
    const harness = buildHarness({
      snapshot: () => boardSnapshot(f.state, requestId),
      rejectWhen: ({ snapshot }) => snapshot.attempts.length > 0
    });
    let patches = 0;
    await assert.rejects(boardRun(f, 'new board', requestId, harness, { content: 'old board' }, {
      onPatch() { patches += 1; }
    }), REFUSAL);
    assert.equal(patches, 0, 'no PATCH after the caller changed before the mutation');
    const snapshot = boardSnapshot(f.state, requestId);
    assert.equal(snapshot.attempts.length, 1, 'the admitted attempt is retained');
    assert.equal(snapshot.outcomes.length, 1);
    assert.equal(snapshot.outcomes[0].detail.outcome, 'stale');
    assert.equal(snapshot.outcomes[0].detail.requestId, requestId, 'the request identity is retained');
    assert.equal(snapshot.outcomes[0].detail.revision, snapshot.attempts[0].detail.revision, 'the revision identity is retained');
  }

  // Board: historical and duplicate returns revalidate without network or
  // receipt change and disclose no result.
  for (const mode of ['historical', 'duplicate']) {
    const f = boardFixture.fixture();
    t.after(() => f.state.close());
    const requestId = `sequence-board-${mode}`;
    const seeded = boardFixture.seedBoardAttempt(f, requestId, 'new board');
    if (mode === 'historical') {
      f.state.recordBoardRefreshOutcome(seeded.target, seeded.attemptId, BOARD_OUTCOMES.APPLIED, {
        operationEndedAt: '2026-01-01T00:00:00.000Z'
      });
    }
    const before = JSON.stringify(boardFixtureBoardRows(f.state, requestId));
    const harness = buildHarness({
      snapshot: () => boardSnapshot(f.state, requestId),
      rejectWhen: () => true
    });
    await assert.rejects(boardRun(f, 'new board', requestId, harness, { content: 'old board' }), REFUSAL, `${mode} board return refusal`);
    assert.equal(harness.fetchCount(), 0, `no HTTP request on a ${mode} board return`);
    assert.equal(JSON.stringify(boardFixtureBoardRows(f.state, requestId)), before,
      `saved evidence is unchanged on a ${mode} board return`);
  }
});

test('the effect-owner inventory is sensitive to new or removed network calls and the suites are registered once', () => {
  const base = realSources();
  assert.deepEqual(rejectionViolations(base), []);
  const nullable = { ...base, 'src/peer/service.js': base['src/peer/service.js'] + '\nasync function privateFailure() { let failure = null; try {} catch (error) { failure = error; } }' };
  assert.ok(rejectionViolations(nullable).some(message => message.includes('nullable rejection sentinel')));
  const captures = {
    'src/peer/service.js': ['lookupRejection'],
    'src/direct-post.ts': ['destinationRejection', 'mutationRejection'],
    'src/board-refresh.ts': ['installationRejection', 'channelRejection', 'targetRejection', 'mutationRejection']
  };
  for (const [file, owners] of Object.entries(captures)) {
    for (const owner of owners) {
      const needle = `${owner}.capture(error);`;
      assert.equal(base[file].split(needle).length - 1, 1);
      for (const replacement of [`${owner}.capture(error.message);`, '']) {
        const mutant = { ...base, [file]: base[file].replace(needle, replacement) };
        assert.ok(rejectionViolations(mutant).some(message => message.includes(owner)),
          `${file} ${owner} must reject transformed or omitted capture`);
      }
    }
  }

  const sources = realSources();
  assert.deepEqual(ownerViolations(sources), [], 'the real source passes the combined inventory');

  const ordinaryAlias = { ...sources, 'src/direct-post.ts': `${sources['src/direct-post.ts']}\nconst ordinarySource = JSON.stringify; const ordinaryAlias = ordinarySource; ordinaryAlias({});\n` };
  assert.deepEqual(ownerViolations(ordinaryAlias), [], 'ordinary local aliases are not transport effects');
  const ordinaryObjectAlias = { ...sources, 'src/direct-post.ts': `${sources['src/direct-post.ts']}\nconst ordinaryTransport = { send: JSON.stringify }; const ordinaryAlias = ordinaryTransport; ordinaryAlias.send({});\n` };
  assert.deepEqual(ownerViolations(ordinaryObjectAlias), [], 'ordinary object methods are not transport effects');
  const ordinaryObjectShadow = { ...sources, 'src/direct-post.ts': `${sources['src/direct-post.ts']}\nconst transportShadow = { send: JSON.stringify }; { const transportShadow = { send: JSON.stringify }; transportShadow.send({}); } transportShadow.send({});\n` };
  assert.deepEqual(ownerViolations(ordinaryObjectShadow), [], 'same-name ordinary object shadows are not transport effects');

  const mutants = [
    ['second fetch inside channel loader', 'src/peer/server.js',
      '      loadChannels: async signal => {',
      "      loadChannels: async signal => { await fetch('https://example.invalid/extra');"],
    ['fetch outside channel loader', 'src/peer/server.js',
      "const config = state.requireConfig();",
      "await fetch('https://example.invalid/extra'); const config = state.requireConfig();"],
    ['extra destination GET', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      'await verifyAgentDestination({ token, agentTarget: deliveryTarget, fetchImpl, signal, timeoutMs });\n      const sent = await sendDiscordMessage({'],
    ['extra board GET', 'src/board-refresh.ts',
      '    remoteTarget = await fetchBoardTarget(',
      '    await fetchBoardChannel({ token, channelId, signal, timeoutMs, fetchImpl });\n    remoteTarget = await fetchBoardTarget('],
    ['extra POST', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      "await sendDiscordMessage({ token, channelId: binding.channelId, content: 'x', nonce: 'n', signal, fetchImpl });\n      const sent = await sendDiscordMessage({"],
    ['extra PATCH', 'src/board-refresh.ts',
      'const patched = await patchBoardMessage(',
      'await patchBoardMessage({ token, channelId, messageId, content, signal, timeoutMs, fetchImpl });\n    const patched = await patchBoardMessage('],
    ['deleted public role assertion input', 'src/peer/post.js',
      '    bindingCurrent,\n    resolveBinding:',
      '    bindingCurrent, assertCallerCurrent: null,\n    resolveBinding:'],
    ['extra destination GET at the delivery-identity primitive', 'src/direct-post/delivery-identity.ts',
      '  const channel = await fetchDiscordChannel({',
      '  await fetchDiscordChannel({ token, channelId: agentTarget.channelId, fetchImpl, signal, timeoutMs });\n  const channel = await fetchDiscordChannel({'],
    ['raw fetch added to peer service', 'src/peer/service.js',
      '      const initial = await caller(signal);',
      "      await fetch('https://discord.com/api/v10/users/@me');\n      const initial = await caller(signal);"],
    ['aliased extra channel fetch', 'src/peer/server.js',
      '      loadChannels: async signal => {',
      "      loadChannels: async signal => { const request = fetch; await request('https://example.invalid/extra');"],
    ['assigned alias extra channel fetch', 'src/peer/server.js',
      '      loadChannels: async signal => {',
      "      loadChannels: async signal => { let request; request = fetch; await request('https://example.invalid/extra');"],
    ['shadowed alias extra channel fetch', 'src/peer/server.js',
      '      loadChannels: async signal => {',
      "      loadChannels: async signal => { const request = fetch; { const request = JSON.stringify; await request('https://example.invalid/extra'); } await request('https://example.invalid/extra-outer');"],
    ['computed global fetch', 'src/peer/server.js',
      '      loadChannels: async signal => {',
      "      loadChannels: async signal => { await globalThis['fetch']('https://example.invalid/extra');"],
    ['indirect fetch call', 'src/peer/server.js',
      '      loadChannels: async signal => {',
      "      loadChannels: async signal => { await fetch.call(globalThis, 'https://example.invalid/extra');"],
    ['aliased extra send', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      "const send = sendDiscordMessage; await send({});\n      const sent = await sendDiscordMessage({"],
    ['object receiver alias extra send', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      'const transport = { send: sendDiscordMessage }; const t = transport; await t.send({});\n      const sent = await sendDiscordMessage({'],
    ['assigned object transport extra send', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      'const transport = {}; transport.send = sendDiscordMessage; await transport.send({});\n      const sent = await sendDiscordMessage({'],
    ['computed object transport extra send', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      'const transport = { send: sendDiscordMessage }; await transport["send"]({});\n      const sent = await sendDiscordMessage({'],
    ['nested same-name object shadow extra send', 'src/direct-post.ts',
      'const sent = await sendDiscordMessage({',
      'const transportShadow = { send: sendDiscordMessage }; { const transportShadow = { send: JSON.stringify }; transportShadow.send({}); } transportShadow.send({});\n      const sent = await sendDiscordMessage({']
  ];
  const results = [];
  for (const [name, file, needle, replacement] of mutants) {
    const mutated = { ...sources };
    const before = mutated[file];
    assert.ok(before.includes(needle), `mutant ${name} target text is present`);
    mutated[file] = before.replace(needle, replacement);
    const violations = ownerViolations(mutated);
    assert.ok(violations.length > 0, `mutant ${name} must fail the inventory`);
    results.push(`${name}: ${violations.join(' | ')}`);
  }

  const pkg = require('../package.json');
  const files = pkg.scripts.test.split(/\s+/);
  for (const suite of ['test/peer-effect-revalidation.test.js', 'test/peer-effect-owner.test.js']) {
    assert.equal(files.filter(file => file === suite).length, 1, `${suite} is registered exactly once`);
  }

  const configuredScratch = process.env.PEER_EFFECT_SCRATCH;
  const scratch = configuredScratch || fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-peer-effect-'));
  try {
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'owner-mutants.log'),
      `Issue 131 owner mutant results\n\n${results.join('\n')}\n\nregistration: both suites appear once in package.json scripts.test\n`);
  } finally {
    if (!configuredScratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('stored transport property values retain their defining lexical bindings', () => {
  const sources = realSources();
  assert.deepEqual(ownerViolations(sources), []);
  const cases = [
    ['dot initializer shadow', 'const transport = { send: sendDiscordMessage }; { const sendDiscordMessage = JSON.stringify; transport.send({}); }', true],
    ['bracket initializer shadow', 'const transport = { send: sendDiscordMessage }; { const sendDiscordMessage = JSON.stringify; transport["send"]({}); }', true],
    ['aliased initializer shadow', 'const transport = { send: sendDiscordMessage }; const alias = transport; { const sendDiscordMessage = JSON.stringify; alias.send({}); }', true],
    ['assigned initializer shadow', 'const transport = {}; transport.send = sendDiscordMessage; { const sendDiscordMessage = JSON.stringify; transport.send({}); }', true],
    ['captured transport before reassignment', 'let helper = sendDiscordMessage; const transport = { send: helper }; helper = JSON.stringify; transport.send({});', true],
    ['ordinary inner helper', '{ const sendDiscordMessage = JSON.stringify; const transport = { send: sendDiscordMessage }; transport.send({}); }', false],
    ['captured ordinary helper before reassignment', 'let helper = JSON.stringify; const transport = { send: helper }; helper = sendDiscordMessage; transport.send({});', false],
    ['var receiver remains function scoped', 'function extra() { var transport = { send: JSON.stringify }; { var transport = { send: sendDiscordMessage }; } transport.send({}); }', true],
    ['ordinary var receiver remains function scoped', 'function extra() { var transport = { send: sendDiscordMessage }; { var transport = { send: JSON.stringify }; } transport.send({}); }', false]
  ];
  for (const [name, snippet, refused] of cases) {
    const violations = ownerViolations({
      ...sources, 'src/direct-post.ts': `${sources['src/direct-post.ts']}\n${snippet}\n`
    });
    if (refused) assert.notDeepEqual(violations, [], name);
    else assert.deepEqual(violations, [], name);
  }
});

test('transport inventory visits function, arrow and binding parameter defaults', () => {
  const sources = realSources();
  assert.deepEqual(ownerViolations(sources), []);
  const cases = [
    ['function default', 'const transport = { send: sendDiscordMessage }; function extra(value = transport.send({})) {}', true],
    ['arrow default', 'const transport = { send: sendDiscordMessage }; const extra = (value = transport["send"]({})) => {};', true],
    ['binding default', 'const transport = { send: sendDiscordMessage }; function extra({ value = transport.send({}) } = {}) {}', true],
    ['nested binding default', 'const transport = { send: sendDiscordMessage }; const extra = ({ nested: { value = transport.send({}) } = {} } = {}) => {};', true],
    ['ordinary function default', 'const transport = { send: JSON.stringify }; function extra(value = transport.send({})) {}', false],
    ['ordinary parameter helper shadow', 'function extra(sendDiscordMessage = JSON.stringify, value = sendDiscordMessage({})) {}', false]
  ];
  for (const [name, snippet, refused] of cases) {
    const violations = ownerViolations({
      ...sources, 'src/direct-post.ts': `${sources['src/direct-post.ts']}\n${snippet}\n`
    });
    if (refused) assert.notDeepEqual(violations, [], name);
    else assert.deepEqual(violations, [], name);
  }
});

// Board run helper local to this suite, so mutant checks never touch the
// worktree and runtime fixtures stay disposable.

test('transport inventory resolves destructured object values at capture time', () => {
  const sources = realSources();
  assert.deepEqual(ownerViolations(sources), [], 'the real sources pass the combined inventory');
  const countViolation = 'src/direct-post.ts: sendDiscordMessage expected 1, found 2';
  const cases = [
    ['undefined property keeps the protected default', 'const transport = { send: void 0 }; const { send = sendDiscordMessage } = transport; send({});', true],
    ['shorthand extraction', 'const transport = { send: sendDiscordMessage }; const { send } = transport; send({});', true],
    ['renamed extraction', 'const transport = { send: sendDiscordMessage }; const { send: publish } = transport; publish({});', true],
    ['tracked receiver alias', 'const transport = { send: sendDiscordMessage }; const alias = transport; const { send } = alias; send({});', true],
    ['protected property captured before overwrite', 'const transport = { send: sendDiscordMessage }; const { send } = transport; transport.send = JSON.stringify; send({});', true],
    ['ordinary property captured before protected overwrite', 'const transport = { send: JSON.stringify }; const { send } = transport; transport.send = sendDiscordMessage; send({});', false],
    ['stored initializer keeps its outer lexical binding', 'const transport = { send: sendDiscordMessage }; { const sendDiscordMessage = JSON.stringify; const { send } = transport; send({}); }', true],
    ['protected initializer captured before alias reassignment', 'let helper = sendDiscordMessage; const transport = { send: helper }; helper = JSON.stringify; const { send } = transport; send({});', true],
    ['ordinary initializer captured before alias reassignment', 'let helper = JSON.stringify; const transport = { send: helper }; helper = sendDiscordMessage; const { send } = transport; send({});', false],
    ['ordinary value under a protected property spelling', 'const transport = { sendDiscordMessage: JSON.stringify }; const { sendDiscordMessage: send } = transport; send({});', false],
    ['ordinary receiver shadows a protected receiver', 'const transport = { send: sendDiscordMessage }; { const transport = { send: JSON.stringify }; const { send } = transport; send({}); }', false]
  ];
  for (const [name, snippet, refused] of cases) {
    const violations = ownerViolations({
      ...sources, 'src/direct-post.ts': `${sources['src/direct-post.ts']}\n${snippet}\n`
    });
    if (refused) {
      assert.ok(violations.includes(countViolation),
        `${name}: missing ${countViolation}. Actual: ${JSON.stringify(violations)}`);
    } else {
      assert.deepEqual(violations, [], name);
    }
  }
});


test('supported default capture counts a represented protected value and selects a known missing or void fallback', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const expected = [file + ': sendDiscordMessage expected 1, found 2'];
  for (const [slot, fallback] of [
    ['send: sendDiscordMessage', 'JSON.stringify'],
    ['send: void 0', 'sendDiscordMessage'],
    ['', 'sendDiscordMessage']
  ]) {
    const snippet = `const transport = { ${slot} }; const { send = ${fallback} } = transport; send({});`;
    assert.deepEqual(ownerViolations({ ...sources, [file]: sources[file] + '\n' + snippet }), expected);
  }
});

test('a default capture with an unrepresented free-global callable reports an unsupported use', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const text = sources[file] + '\nconst transport = { send: JSON.stringify };\n' +
    'const { send = sendDiscordMessage } = transport;\n  send({});';
  const line = text.split(/\r\n|[\r\n]/).length;
  assert.deepEqual(ownerViolations({ ...sources, [file]: text }), [
    `${file}:${line}:3: unsupported defaulted capture 'send': callable identity is not represented`
  ]);
});

test('incomplete defaulted receiver history reports the called alias but permits an ordinary read', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const prefix = sources[file] + '\nconst transport = { ...supplied };\n' +
    'const { send = JSON.stringify } = transport;\nconst alias = send;\n';
  const line = prefix.split(/\r\n|[\r\n]/).length;
  assert.deepEqual(ownerViolations({ ...sources, [file]: prefix + ' alias({});' }), [
    `${file}:${line}:2: unsupported defaulted capture 'alias': receiver history is incomplete`
  ]);
  assert.deepEqual(ownerViolations({ ...sources, [file]: prefix + ' void alias;' }), []);
});

test('represented local callables win over a protected destructuring default', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  for (const ordinary of ['function localSend() {}', 'const localSend = () => {};']) {
    const snippet = `${ordinary}
const transport = { send: localSend };
const { send = sendDiscordMessage } = transport;
send({});`;
    assert.deepEqual(ownerViolations({ ...sources, [file]: sources[file] + '\n' + snippet }), []);
  }
});


test('server fetch inventory distinguishes unsupported callees from confirmed fetches', () => {
  const sources = realSources();
  const file = 'src/peer/server.js';
  for (const name of ['publish', 'fetch']) {
    const prefix = sources[file] + '\n{\n  const transport = { ...supplied };\n' +
      `  const { send: ${name} = JSON.stringify } = transport;\n`;
    const line = prefix.split(/\r\n|[\r\n]/).length;
    const check = statement => ownerViolations({ ...sources, [file]: prefix + statement + '\n}' });
    assert.deepEqual(check(`  ${name}({});`), [
      `${file}:${line}:3: unsupported defaulted capture '${name}': receiver history is incomplete`
    ]);
    assert.deepEqual(check(`  void ${name};`), []);
  }
  const ordinary = '\n{ const publish = () => {}; const transport = { send: publish }; ' +
    'const { send = fetch } = transport; send({}); }';
  assert.deepEqual(ownerViolations({ ...sources, [file]: sources[file] + ordinary }), []);
});

test('overlapping service inventory checks report an unresolved call only once', () => {
  const sources = realSources();
  const file = 'src/peer/service.js';
  const prefix = sources[file] + '\n{ const transport = { ...supplied }; ' +
    'const { publish = fetch } = transport;\n';
  const line = prefix.split(/\r\n|[\r\n]/).length;
  const changed = { ...sources, [file]: prefix + ' publish({});\n}' };
  const expected = [`${file}:${line}:2: unsupported defaulted capture 'publish': receiver history is incomplete`];
  assert.deepEqual(ownerViolations(changed), expected);
  assert.deepEqual(wiringViolations(changed), expected);
});


test('a local helper cannot hide a stored transport behind a typed callback input', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const snippet = `
const localTransportOptions = { ready: sendDiscordMessage };
function invokeLocalOption(input: { ready?: typeof sendDiscordMessage | null }) {
  const { ready: invoke = null } = input;
  if (invoke) invoke({ token: '', channelId: '0', content: 'fixture', nonce: '0' });
}
invokeLocalOption(localTransportOptions);`;
  const changed = { ...sources, [file]: sources[file] + snippet };
  const lines = changed[file].split(/\r\n|[\r\n]/);
  const callLine = lines.findIndex(value => value.includes('if (invoke) invoke('));
  assert.notEqual(callLine, -1);
  const callColumn = lines[callLine].lastIndexOf('invoke(') + 1;
  const violations = ownerViolations(changed);
  const unsupported = `${file}:${callLine + 1}:${callColumn}: unsupported defaulted capture 'invoke': receiver history is incomplete`;
  assert.deepEqual(violations, [unsupported], 'a stored transport in a local helper must not receive the external callback exception');
});
test('a null fallback cannot conceal locally stored or uncertain transport values', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const known = '\nconst box = { run: sendDiscordMessage }; const { run: invoke = null } = box; invoke({});';
  assert.deepEqual(ownerViolations({ ...sources, [file]: sources[file] + known }), [
    file + ': sendDiscordMessage expected 1, found 2'
  ]);

  for (const source of [
    'const box = { ...supplied }; const { run: invoke = null } = box;',
    'function changed(input: any) { input.run = sendDiscordMessage; const { run: invoke = null } = input;'
  ]) {
    const prefix = sources[file] + '\n' + source + '\n';
    const line = prefix.split(/\r\n|[\r\n]/).length;
    const close = source.startsWith('function') ? '\n}' : '';
    const check = action => ownerViolations({ ...sources, [file]: prefix + action + close });
    assert.deepEqual(check('  invoke({});'), [
      `${file}:${line}:3: unsupported defaulted capture 'invoke': receiver history is incomplete`
    ]);
    assert.deepEqual(check('  void invoke;'), []);
  }
});


test('only a resolved flat callback property can use the external input exception', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  for (const [label, annotation, pattern] of [
    ['untyped input', '', '{ ready: invoke = null }'],
    ['any input', ': any', '{ ready: invoke = null }'],
    ['unknown input', ': unknown', '{ ready: invoke = null }'],
    ['unresolved input', ': MissingInput', '{ ready: invoke = null }'],
    ['any property', ': { ready?: any }', '{ ready: invoke = null }'],
    ['unknown property', ': { ready?: unknown }', '{ ready: invoke = null }'],
    ['missing property', ': { other?: () => boolean }', '{ ready: invoke = null }'],
    ['noncallable property', ': { ready?: number }', '{ ready: invoke = null }'],
    ['mixed property', ': { ready?: number | (() => boolean) }', '{ ready: invoke = null }'],
    ['nested leaf default', ': { inner: { ready?: () => boolean } }', '{ inner: { ready: invoke = null } }'],
    ['nested container default', ': { inner: { ready: () => boolean } }', '{ inner: { ready: invoke } = {} }']
  ]) {
    const prefix = sources[file] + `\nfunction probe(input${annotation}) {\n  const ${pattern} = input;\n`;
    const line = prefix.split(/\r\n|[\r\n]/).length;
    const check = action => ownerViolations({ ...sources, [file]: prefix + action + '\n}' });
    assert.deepEqual(check('  invoke();'), [
      `${file}:${line}:3: unsupported defaulted capture 'invoke': receiver history is incomplete`
    ], label);
    assert.deepEqual(check('  void invoke;'), [], label);
  }
});

test('real injected callback options depend on the imported DirectPostInput declaration', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const contract = 'src/direct-post/contracts.ts';
  assert.deepEqual(ownerViolations(sources), []);
  const before = 'bindingCurrent?: (() => boolean) | null;';
  assert.ok(sources[contract].includes(before));
  const changed = sources[contract].replace(before, 'bindingCurrent?: string | null;');
  const lines = sources[file].split(/\r\n|[\r\n]/);
  const line = lines.findIndex(value => value.includes('return bindingCurrent();'));
  assert.notEqual(line, -1);
  const column = lines[line].indexOf('bindingCurrent()') + 1;
  const absent = { ...sources };
  delete absent[contract];
  const missing = ['assertCallerCurrent(signal)', 'bindingCurrent()', 'agentDestinationCurrent(target)'].map(call => {
    const row = lines.findIndex(value => value.includes(call));
    assert.notEqual(row, -1);
    const name = call.slice(0, call.indexOf('('));
    return `${file}:${row + 1}:${lines[row].indexOf(call) + 1}: unsupported defaulted capture '${name}': receiver history is incomplete`;
  });
  assert.deepEqual(ownerViolations(absent), missing);
  assert.deepEqual(ownerViolations({ ...sources, [contract]: '' }), missing);
  assert.deepEqual(ownerViolations({ ...sources, [contract]: changed }), [
    `${file}:${line + 1}:${column}: unsupported defaulted capture 'bindingCurrent': receiver history is incomplete`
  ]);
});



test('external callback exception accepts optional or nullable callable properties', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const contract = 'src/direct-post/contracts.ts';
  const original = 'bindingCurrent?: (() => boolean) | null;';
  const lines = sources[file].split(/\r\n|[\r\n]/);
  const line = lines.findIndex(value => value.includes('return bindingCurrent();'));
  assert.notEqual(line, -1);
  const column = lines[line].indexOf('bindingCurrent()') + 1;
  const expected = [`${file}:${line + 1}:${column}: unsupported defaulted capture 'bindingCurrent': receiver history is incomplete`];
  const check = (label, changedDeclaration, expectedViolations) => {
    const changedContract = sources[contract].replace(original, changedDeclaration);
    assert.notEqual(changedContract, sources[contract], `${label} mutation target exists`);
    assert.deepEqual(ownerViolations({ ...sources, [contract]: changedContract }), expectedViolations, label);
  };
  check('required nonnullable callback', 'bindingCurrent: () => boolean;', expected);
  check('required nullable callback', 'bindingCurrent: (() => boolean) | null;', []);
  check('parenthesized nullable union', 'bindingCurrent: ((() => boolean) | null);', []);
  check('parenthesized null member', 'bindingCurrent: (() => boolean) | (null);', []);
  check('parenthesized undefined member', 'bindingCurrent: (() => boolean) | (undefined);', []);
  check('nested nullable union', 'bindingCurrent: (() => boolean) | ((null | undefined));', []);
  check('parenthesized nonnullable callback', 'bindingCurrent: (() => boolean);', expected);
  check('nullable return is not a nullable callback', 'bindingCurrent: () => (boolean | null);', expected);
  check('optional nonnullable callback', 'bindingCurrent?: () => boolean;', []);
});


test('callback exception requires runtime publication and canonical contract identity', () => {
  const sources = realSources();
  const file = 'src/direct-post.ts';
  const lines = sources[file].split(/\r\n|[\r\n]/);
  const exportLine = lines.find(line =>
    /^\s*export\s+\{[^}]*\brunDirectPost\b[^}]*\}\s*;?\s*$/.test(line));
  assert.notEqual(exportLine, undefined);
  const specifierList = exportLine.match(/\{([^}]*)\}/);
  assert.notEqual(specifierList, null);
  const namedSpecifiers = specifierList[1].split(',').map(value => value.trim()).filter(Boolean);
  assert.equal(namedSpecifiers.filter(value => value === 'runDirectPost').length, 1);
  const otherRuntimeExport = `export { ${namedSpecifiers.filter(value => value !== 'runDirectPost').join(', ')} };`;

  const replaceOnce = (source, before, after, label) => {
    assert.equal(source.split(before).length - 1, 1, label);
    return source.replace(before, after);
  };
  const missing = ['assertCallerCurrent(signal)', 'bindingCurrent()', 'agentDestinationCurrent(target)'].map(call => {
    const row = lines.findIndex(value => value.includes(call));
    assert.notEqual(row, -1, call);
    const name = call.slice(0, call.indexOf('('));
    return file + ':' + (row + 1) + ':' + (lines[row].indexOf(call) + 1) +
      ": unsupported defaulted capture '" + name + "': receiver history is incomplete";
  });

  const typeOnlyDeclaration = `${otherRuntimeExport}\nexport type { runDirectPost };`;
  const typeOnlySpecifier = exportLine.replace(/\brunDirectPost\b/, 'type runDirectPost');
  for (const [label, replacement] of [
    ['type-only export declaration', typeOnlyDeclaration],
    ['type-only export specifier', typeOnlySpecifier]
  ]) {
    assert.notEqual(replacement, exportLine, label);
    const changed = replaceOnce(sources[file], exportLine, replacement, label);
    assert.deepEqual(ownerViolations({ ...sources, [file]: changed }), missing, label);
  }

  const aliasSource = replaceOnce(
    "import type { DirectPostInput as Input } from './direct-post/contracts';\n" + sources[file],
    'input: DirectPostInput',
    'input: Input',
    'parameter type alias');
  assert.deepEqual(ownerViolations({ ...sources, [file]: aliasSource }), []);

  const functionLine = lines.find(line => /^\s*(?:async\s+)?function\s+runDirectPost\s*\(/.test(line));
  assert.notEqual(functionLine, undefined);
  const inlineFunctionLine = functionLine.replace(/^(\s*)/, '$1export ');
  const withoutNamedExport = replaceOnce(sources[file], exportLine, otherRuntimeExport, 'remove runDirectPost named export');
  const inlineSource = replaceOnce(withoutNamedExport, functionLine, inlineFunctionLine, 'inline runtime export');
  assert.deepEqual(ownerViolations({ ...sources, [file]: inlineSource }), []);
  assert.deepEqual(ownerViolations(sources), []);
});

test('checking callback contracts does not consult the TypeScript system filesystem', t => {
  const ts = require('typescript');
  const sources = realSources();
  const consulted = [];
  for (const method of ['fileExists', 'readFile', 'directoryExists', 'getDirectories', 'readDirectory', 'realpath']) {
    t.mock.method(ts.sys, method, () => {
      consulted.push(method);
      throw new Error('unexpected TypeScript system access: ' + method);
    });
  }
  try {
    assert.deepEqual(ownerViolations(sources), []);
    assert.deepEqual(consulted, []);
  } finally {
    t.mock.restoreAll();
  }
});
