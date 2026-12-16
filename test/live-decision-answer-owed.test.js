'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const canonical = require('../src/decision-canonical');
const { DiscordGateway } = require('../src/discord');
const { encodeDecisionCustomId } = require('../src/discord-interaction');
const { SurfaceState } = require('../src/state');
const { questionAnswerIsRecorded } = require('../dist/state/decision/journal-reads');
const { ongoingDecisionAnswerIds } = require('../dist/state/decision/deleted-answer-failures');
const { fixture, closeFixture, canonicalRoute, presentation, click, materializedWinner } = require('./decision-state-fixture');

const START = 1_765_000_000_000;
const HOUR = 3_600_000;
const THREAD = '76901';
const PARENT = 'channel';
const ID = '76902';
const OTHER_ID = '76903';
const SUCCESSOR = '4b33471e-79f2-481c-8c1c-eb233f7193bf';
const FAILURE_KEY = 'deleted-decision-answer-failure:' + ID;
const NOTICE_KEY = 'unrecorded-decision-answer-notice:' + ID;
const { CANONICAL_OPERATIONS: OPS, CANONICAL_RUN_STATUSES: RUN } = canonical;
const good = payload => ({ status: RUN.COMPLETE, payload: { ok: true, ...payload } });
const refused = { status: RUN.COMPLETE, payload: { ok: false } };

function setup(t, { channel = THREAD, initialFailure = null, binding } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture({ binding });
  const events = { attempts: [], callbacks: [], posts: [], logs: [], projected: [], writes: [], dispatches: [] };
  let failure = initialFailure;
  let winner;
  let heldLookup;
  const gateways = [];
  t.after(async () => {
    heldLookup?.resolve();
    for (const gateway of gateways) await gateway.stop();
    closeFixture(f);
  });

  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ executable, stateRoot, environment }) => {
    events.attempts.push(Date.now() - START);
    if (failure === 'throw') throw new Error('simulated answer store error');
    const telegramRoot = environment.TELEGRAM_ROOT;
    return { replay: { executable, stateRoot, telegramRoot: failure === 'route' ? telegramRoot + '/moved' : telegramRoot, environment } };
  });
  t.mock.method(canonical, 'runCanonicalOperation', async (_route, op, input) => {
    if (op === OPS.SETTLE) {
      if (failure === 'settle') return refused;
      if (failure === 'claim') return good({ winner: { source: 'claim', materialized: false },
        canonical_reference: { qid: input.qid, question_generation: input.generation, evidence_name: 'claim.json' } });
      if (winner === undefined) {
        winner = input.selected;
        events.writes.push(winner);
      }
      return good({});
    }
    if (failure === 'read') return refused;
    const record = { qid: input.qid, question_generation: input.generation, target: 'run:769', answer: winner };
    return good({ ...record, answer: failure === 'invalid' ? {} : record, operation: OPS.READ,
      evidence_name: 'answer.json', source: 'current' });
  });

  function start() {
    const state = f.state;
    const imported = state.importDecisionWinner.bind(state);
    t.mock.method(state, 'importDecisionWinner', (id, result) => {
      if (failure === 'claim' && !result.materialized || failure === 'import' && result.materialized) {
        return { accepted: false, reason: 'simulated write refusal', click: state.getDecisionClick(id) };
      }
      return imported(id, result);
    });
    const client = Object.assign(new EventEmitter(), {
      user: { id: 'bot' }, application: { id: 'application' }, async destroy() {},
      channels: { async fetch(id) {
        if (id === THREAD && heldLookup) {
          heldLookup.started.resolve();
          await heldLookup.promise;
        }
        const isThread = id === THREAD;
        if (isThread && events.threadLookupError) throw events.threadLookupError;
        if (!isThread && id !== PARENT) throw new Error('unexpected fixture channel');
        return {
          id, guildId: 'guild', parentId: isThread ? PARENT : null,
          type: isThread ? ChannelType.PublicThread : ChannelType.GuildText,
          isThread: () => isThread, permissionsFor: () => ({ has: () => true }),
          async send(payload) {
            events.posts.push({ id, at: Date.now() - START, content: payload.content });
            return { id: 'notice-769' };
          }
        };
      } }
    });
    const gateway = new DiscordGateway({ state, client, providers: { codex: { async dispatch(message) {
      events.dispatches.push([message.id, Date.now() - START]);
      return { status: 'submitted' };
    } } }, logger: line => events.logs.push(line),
      interactionFetch: async (_url, { body }) => {
        events.callbacks.push(JSON.parse(body));
        return { ok: true, status: 204, body: { async cancel() {} } };
      }
    });
    t.mock.method(gateway, 'projectDecisionMessage', async ({ click }) => { events.projected.push(click.interactionId); });
    gateway.started = gateway.ready = gateway.transportReady = true;
    gateways.push(gateway);
    return gateway;
  }

  function register() {
    if (channel !== PARENT) {
      f.state.enrollThread({ threadId: channel, parentChannelId: PARENT, guildId: 'guild', adoptionCutoff: '100' },
        f.state.getBinding(PARENT));
      f.state.markThreadBoundary(channel, 'ready');
    }
    const p = presentation(f.state, { channelId: channel, qid: 'question-769', target: 'run:769',
      canonicalRoute: canonicalRoute(f.dir, '769'), content: 'Synthetic question' });
    assert.equal(f.state.registerDecisionPresentation(p).created, true);
    f.state.recordDecisionPresentationOutcome(p.presentationId, 'sent', 'message-769');
    return { type: 3, id: ID, applicationId: 'application', guildId: 'guild', channelId: channel,
      token: 'simulated-token', user: { id: 'operator' }, message: { id: 'message-769' }, componentType: 2,
      customId: encodeDecisionCustomId(p.presentationId, 0), createdTimestamp: START };
  }

  return { f, events, start, register, repair() { failure = null; }, holdThreadLookup() {
    heldLookup = { ...Promise.withResolvers(), started: Promise.withResolvers() };
    return heldLookup;
  } };
}

const turn = () => new Promise(resolve => setImmediate(resolve));
async function drain(gateway) {
  await turn();
  await gateway.decisionRecoveryPromise;
  await Promise.all([...gateway.inFlight]);
  await turn();
}
async function tick(t, gateway, ms) {
  t.mock.timers.tick(ms);
  await drain(gateway);
}

const row = (state, key = FAILURE_KEY) => JSON.parse(state.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? 'null');
const entered = events => events.logs.filter(line => line.includes('answer not recorded:'));
const notice = 'Your answer has not been recorded yet. The Gateway will keep trying. The question stays open until your answer is recorded.';

function secondClick(event, button) {
  return { ...event, id: OTHER_ID, customId: encodeDecisionCustomId('presentation-1', button) };
}

async function status(t, f, ...args) {
  const saved = process.argv;
  const output = [];
  const stdout = t.mock.method(process.stdout, 'write', chunk => { output.push(String(chunk)); return true; });
  try {
    process.argv = [...saved.slice(0, 2), 'status', '--state-dir', f.dir, '--db', f.dbPath, ...args];
    await require('../src/cli').main();
    return JSON.parse(output.join('')).failedDeletedDecisionAnswers;
  } finally {
    process.argv = saved;
    stdout.mock.restore();
  }
}

for (const [name, error] of [
  ['route', 'route does not match'],
  ['settle', 'refused settlement'],
  ['claim', 'Could not save the answer claim'],
  ['read', 'did not return a valid answer'],
  ['invalid', 'returned an invalid answer'],
  ['import', 'Could not save the answer ('],
  ['throw', 'simulated answer store error']
]) {
  test('live thread keeps and repairs ' + name, async t => {
    const s = setup(t, { initialFailure: name });
    const event = s.register();
    const gateway = s.start();
    await gateway.startDecisionRecovery();
    gateway.client.emit('interactionCreate', event);
    await drain(gateway);
    assert.equal(row(s.f.state)?.failedTries, 1, 'admitted click is kept as owed');
    assert.equal(entered(s.events).length, 1);
    assert.ok(entered(s.events)[0].includes(error), entered(s.events)[0]);
    assert.deepEqual(s.events.callbacks, [{ type: 6 }]);
    assert.deepEqual(gateway.recoveryHandoff.keys(), []);
    for (const args of [[], ['--all']]) {
      const [failure] = (await status(t, s.f, ...args)) ?? [];
      assert.equal(failure?.interactionId, ID);
      assert.deepEqual([failure.threadId, failure.threadDeletedAt, failure.failedTries], [THREAD, null, 1]);
    }
    await tick(t, gateway, 999);
    assert.deepEqual(s.events.attempts, [0]);
    s.repair();
    await tick(t, gateway, 1);
    assert.deepEqual(s.events.attempts, [0, 1000]);
    assert.equal(s.f.state.getDecisionClick(ID).canonical?.answer, 'approve');
    assert.equal(row(s.f.state), null);
    assert.equal(await status(t, s.f), undefined);
    assert.equal(entered(s.events).length, 1);
    assert.deepEqual(s.events.projected, [ID]);
    await tick(t, gateway, 60_000);
    assert.deepEqual(s.events.attempts, [0, 1000]);
    assert.deepEqual(s.events.posts, []);
    assert.equal(row(s.f.state, NOTICE_KEY), null);
  });
}

for (const channel of [THREAD, PARENT]) {
  test('one notice after a minute in ' + channel, async t => {
    const s = setup(t, { channel, initialFailure: 'route' });
    const event = s.register();
    const gateway = s.start();
    await gateway.startDecisionRecovery();
    await gateway.handleInteraction(event);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 29000 - 1]) await tick(t, gateway, delay);
    assert.deepEqual(s.events.posts, []);
    await tick(t, gateway, 1);
    assert.deepEqual(s.events.posts, [{ id: channel, at: 60_000, content: notice }]);
    await tick(t, gateway, 3000);
    await tick(t, gateway, HOUR);
    assert.equal(s.events.posts.length, 1);
    assert.equal(row(s.f.state, NOTICE_KEY)?.state, 'posted');
  });
}

test('a deletion during notice lookup keeps the same debt and sends only to the original parent', async t => {
  const s = setup(t, { initialFailure: 'route' });
  const event = s.register();
  const gateway = s.start();
  await gateway.startDecisionRecovery();
  await gateway.handleInteraction(event);
  assert.equal(row(s.f.state)?.firstFailedAt, START);
  const lookup = s.holdThreadLookup();
  t.mock.timers.tick(60_000);
  await lookup.started.promise;
  gateway.retireDeletedThread(THREAD);
  assert.equal(row(s.f.state).firstFailedAt, START);
  assert.notEqual(row(s.f.state).threadDeletedAt, null);
  lookup.resolve();
  await drain(gateway);
  await tick(t, gateway, 1000);
  assert.deepEqual(s.events.posts.map(({ id, content }) => [id, content]),
    [[PARENT, 'Discord thread ' + THREAD + ' was deleted. ' + notice]]);
});

test('restart keeps the first failure time and the same minute notice', async t => {
  const s = setup(t, { initialFailure: 'route' });
  const event = s.register();
  const gateway = s.start();
  await gateway.startDecisionRecovery();
  await gateway.handleInteraction(event);
  assert.equal(row(s.f.state)?.firstFailedAt, START);
  await tick(t, gateway, 30_000);
  await gateway.stop();
  s.f.state.close();
  s.f.state = new SurfaceState(s.f.dbPath);
  const replacement = s.start();
  await replacement.startDecisionRecovery();
  await drain(replacement);
  assert.equal(row(s.f.state).firstFailedAt, START);
  await tick(t, replacement, 29_999);
  assert.deepEqual(s.events.posts, []);
  await tick(t, replacement, 1);
  assert.deepEqual(s.events.posts, [{ id: THREAD, at: 60_000, content: notice }]);
});

test('an immediate answer needs no failed row, failure log, retry, or notice', async t => {
  const s = setup(t);
  const event = s.register();
  const gateway = s.start();
  await gateway.startDecisionRecovery();
  await gateway.handleInteraction(event);
  assert.equal(s.f.state.getDecisionClick(ID).canonical?.answer, 'approve');
  assert.deepEqual(s.events.callbacks, [{ type: 6 }]);
  assert.deepEqual(s.events.projected, [ID]);
  assert.equal(row(s.f.state), null);
  assert.deepEqual(entered(s.events), []);
  await tick(t, gateway, HOUR);
  assert.deepEqual(s.events.attempts, [0]);
  assert.deepEqual(s.events.posts, []);
});

test('idle hour counts SQL and timer firings with no owed answers', async t => {
  const s = setup(t);
  let sql = 0;
  let timers = 0;
  const { db } = s.f.state;
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  t.mock.method(db, 'prepare', query => new Proxy(prepare(query), {
    get(statement, method) {
      if (!['all', 'get', 'run'].includes(method)) return Reflect.get(statement, method);
      return (...args) => { sql++; return statement[method](...args); };
    }
  }));
  t.mock.method(db, 'exec', query => { sql++; return exec(query); });
  const set = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, delay, ...args) =>
    set((...input) => { timers++; return run(...input); }, delay, ...args));
  const gateway = s.start();
  await gateway.startDecisionRecovery();
  await drain(gateway);
  sql = 0;
  timers = 0;
  await tick(t, gateway, HOUR);
  t.diagnostic(JSON.stringify({ idleHour: { sql, timers } }));
  assert.deepEqual({ sql, timers }, { sql: 0, timers: 0 });
});

function decisionReadWork(t, state, operation) {
  const { db } = state;
  const prepare = db.prepare.bind(db);
  const reads = [];
  const spy = t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql);
    return {
      all(...args) {
        const result = statement.all(...args);
        reads.push({ sql, args, steps: statement.stat('vmStep') });
        return result;
      }
    };
  });
  let result;
  try { result = operation(); } finally { spy.mock.restore(); }
  assert.equal(reads.length, 1);
  const [{ sql, args, steps }] = reads;
  return { result, sql, args, steps };
}

test('a point check and a sweep each visit decision history once', t => {
  const counts = [];
  for (const history of [10, 500, 5000]) {
    const f = fixture();
    t.after(() => closeFixture(f));
    const { state } = f;
    const { db } = state;
    const kinds = ['decision-presentation', 'decision-click', 'decision-canonical-import'];
    const insert = db.prepare('INSERT INTO receipts(kind, detail, created_at) VALUES(?, ?, ?)');
    const receipt = (kind, detail) => insert.run(kind, JSON.stringify(detail), new Date(START).toISOString());
    state.transaction(() => {
      for (let i = 0; i <= history; i++) {
        const presentationId = `presentation-${i}`;
        const interactionId = `interaction-${i}`;
        const identity = { qid: `question-${i}`, questionGeneration: 'generation', target: 'same-target' };
        receipt(kinds[0], { presentationId, ...identity });
        receipt(kinds[1], { presentationId, interactionId });
        if (i !== 0) receipt(kinds[2], { interactionId, ...identity, materialized: true });
      }
    });
    const failure = db.prepare('INSERT INTO meta(key, value) VALUES(?, ?)');
    const ids = ['interaction-0', 'interaction-1', 'interaction-2', 'interaction-3', 'interaction-4'];
    for (const id of ids) failure.run('deleted-decision-answer-failure:' + id, '{}');

    const point = decisionReadWork(t, state, () => questionAnswerIsRecorded(state, ids[0]));
    const sweep = decisionReadWork(t, state, () => ongoingDecisionAnswerIds(state, ids));
    assert.equal(point.result, false);
    assert.deepEqual(sweep.result, new Set([ids[0]]));
    counts.push({ history, point: point.steps, sweep: sweep.steps });

    const visited = [];
    db.function('count_receipt', kind => { visited.push(kind); return 1; });
    for (const [name, query] of Object.entries({ point, sweep })) {
      visited.length = 0;
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.args).map(row => row.detail);
      const counted = query.sql.replace(/FROM receipts WHERE kind='[^']+'/g, match => match + ' AND count_receipt(kind)');
      db.prepare(counted).all(...query.args);
      const rows = Object.fromEntries(kinds.map(kind => [kind, visited.filter(value => value === kind).length]));
      t.diagnostic(JSON.stringify({ history, name, steps: query.steps, rows, plan: plan.filter(line => line.includes('receipts')) }));
      query.rows = rows;
    }
    assert.equal(questionAnswerIsRecorded(state, ids[1]), true);
    const sibling = { interactionId: 'another-click', qid: 'question-0', questionGeneration: 'generation',
      target: 'same-target', materialized: true };
    receipt(kinds[2], { ...sibling, questionGeneration: 'old-generation' });
    receipt(kinds[2], { ...sibling, target: 'other-target' });
    receipt(kinds[2], { ...sibling, materialized: false });
    assert.equal(questionAnswerIsRecorded(state, ids[0]), false);
    state.receipt(null, kinds[2], sibling);
    assert.equal(questionAnswerIsRecorded(state, ids[0]), true);
    assert.deepEqual(ongoingDecisionAnswerIds(state, ids), new Set());
    counts.at(-1).visits = [point.rows, sweep.rows];
  }
  const [small, mid, large] = counts;
  for (const name of ['point', 'sweep']) {
    const baseline = (mid[name] - small[name]) / (mid.history - small.history);
    const growth = (large[name] - mid[name]) / (large.history - mid.history);
    assert.ok(growth <= baseline * 1.1, `${name} VM instructions per record grew from ${baseline} to ${growth}`);
  }
  for (const { history, visits } of counts) {
    for (const rows of visits) {
      assert.deepEqual(Object.values(rows), [history + 1, history + 1, history]);
      assert.ok(Object.values(rows).reduce((sum, count) => sum + count, 0) < 60_000);
    }
  }
});

for (const at of [1, 30, 59]) {
  for (const button of [0, 1]) {
    test(`a second click at ${at}s on button ${button} ends the owed click silently`, async t => {
      const s = setup(t, { initialFailure: 'route' });
      const event = s.register();
      let gateway = s.start();
      await gateway.handleInteraction(event);
      for (let second = 1; second <= at; second++) await tick(t, gateway, 1000);
      assert.equal(row(s.f.state).interactionId, ID);
      s.repair();
      await gateway.handleInteraction(secondClick(event, button));
      const attemptsAtRecording = [...s.events.attempts];
      const failed = await status(t, s.f);
      const failedAll = await status(t, s.f, '--all');
      for (let second = at + 1; second <= 125; second++) await tick(t, gateway, 1000);
      await gateway.stop();
      s.f.state.close();
      s.f.state = new SurfaceState(s.f.dbPath);
      gateway = s.start();
      await gateway.startDecisionRecovery();
      await drain(gateway);
      await gateway.handleInteraction(event);
      assert.deepEqual({ posts: s.events.posts, failed, failedAll, attempts: s.events.attempts },
        { posts: [], failed: undefined, failedAll: undefined, attempts: attemptsAtRecording });
      assert.deepEqual(s.events.writes, [button === 0 ? 'approve' : 'decline']);
      assert.deepEqual(s.events.dispatches, [[OTHER_ID, at * 1000]]);
      assert.equal(s.f.state.getDecisionClick(ID).canonical, null);
      assert.equal(s.f.state.listDecisionPendingWork().length, 0);
    });
  }
}

test('a second recorded click also ends owed work in a deleted thread', async t => {
  const s = setup(t, { initialFailure: 'route' });
  s.register();
  const { state } = s.f;
  for (const id of [ID, OTHER_ID]) {
    assert.equal(state.admitDecisionClickAndBeginCallback(click(state, {
      interactionId: id, channelId: THREAD, messageId: 'message-769'
    })).accepted, true);
    state.recordDecisionCallbackOutcome(id, 'sent');
  }
  state.retireDeletedThread(THREAD);
  const gateway = s.start();
  await gateway.startDecisionRecovery();
  await drain(gateway);
  for (let second = 1; second <= 59; second++) await tick(t, gateway, 1000);
  assert.equal(row(state).interactionId, ID);
  assert.equal(state.importDecisionWinner(OTHER_ID, materializedWinner({
    qid: 'question-769', target: 'run:769', answer: 'approve'
  })).accepted, true);
  const attemptsAtRecording = [...s.events.attempts];
  const failed = await status(t, s.f);
  for (let second = 60; second <= 65; second++) await tick(t, gateway, 1000);
  t.diagnostic(JSON.stringify({ failed, posts: s.events.posts, attemptsAfterRecording: s.events.attempts.slice(attemptsAtRecording.length) }));
  assert.deepEqual({ failed, posts: s.events.posts, attempts: s.events.attempts },
    { failed: undefined, posts: [], attempts: attemptsAtRecording });
  assert.deepEqual(state.listDecisionAnswersFromRetiredThreads(), []);
});

const bindingChanges = {
  'rebind to the same session': (state, binding) => state.rebind(binding, { intakeCutoff: '200' }),
  'rebind to a different session': (state, binding) => state.rebind({ ...binding, nativeId: SUCCESSOR }, { intakeCutoff: '200' }),
  unbind: state => state.unbind(PARENT, { intakeCutoff: '200' }),
  handoff: (state, binding) => state.handoffConductor({
    ...binding, fromNativeId: binding.nativeId, fromGeneration: binding.generation,
    nativeId: SUCCESSOR, handoffId: 'handoff-769', intakeCutoff: '200'
  })
};

for (const [name, change] of Object.entries(bindingChanges)) {
  for (const firstNotice of [false, true]) {
    test(`${name} ends an owed click ${firstNotice ? 'after' : 'before'} its first notice`, async t => {
      const s = setup(t, { initialFailure: 'route',
        ...(name === 'handoff' ? { binding: { conductorId: 'conductor-769', repoKey: 'repo-769' } } : {}) });
      const event = s.register();
      let gateway = s.start();
      await gateway.handleInteraction(event);
      if (firstNotice) await tick(t, gateway, 60_000);
      assert.deepEqual(s.events.posts.map(post => post.content), firstNotice ? [notice] : []);
      assert.equal(row(s.f.state).interactionId, ID);
      const attempts = [...s.events.attempts];
      const binding = s.f.state.getBinding(PARENT);
      assert.doesNotThrow(() => change(s.f.state, binding));
      if (name === 'unbind') assert.equal(s.f.state.getBinding(PARENT).active, false);
      else {
        assert.equal(s.f.state.getBinding(PARENT).generation, binding.generation + 1);
        s.f.state.setBindingReadiness(PARENT, 'ready');
      }

      if (firstNotice) {
        await gateway.startDecisionRecovery();
        await drain(gateway);
      }
      await gateway.stop();
      s.f.state.close();
      s.f.state = new SurfaceState(s.f.dbPath);
      gateway = s.start();
      await gateway.startDecisionRecovery();
      await drain(gateway);
      await tick(t, gateway, 120_000);
      await gateway.startDecisionRecovery();
      await drain(gateway);

      const history = s.f.state.statusHistory({ all: true });
      assert.deepEqual(history.endedDeletedDecisionAnswers?.map(entry => [entry.interactionId, entry.noticeStatus]), [[ID, 'posted']]);
      assert.equal(history.failedDeletedDecisionAnswers, undefined);
      assert.deepEqual(s.f.state.listDecisionPendingWork(), []);
      assert.deepEqual(s.events.attempts, attempts);
      assert.deepEqual(s.events.writes, []);
      assert.deepEqual(s.events.dispatches, []);
      const ending = 'Your answer could not be recorded and was dropped because the session that asked no longer holds this channel.';
      assert.deepEqual(s.events.posts.map(post => [post.id, post.content]),
        firstNotice ? [[THREAD, notice], [THREAD, ending]] : [[THREAD, ending]]);
    });
  }
}

for (const timing of ['before posting', 'after one failed try', 'across restart', 'still live']) {
  test(`ending notice when the thread is ${timing === 'still live' ? timing : 'deleted ' + timing}`, async t => {
    const s = setup(t, { initialFailure: 'route' });
    let gateway = s.start();
    const event = s.register();
    await gateway.handleInteraction(event);
    const afterFailedTry = timing === 'after one failed try';
    const live = timing === 'still live';
    const lookupError = (status, code) => Object.assign(new Error('thread lookup refused'), { status, code });
    const ended = () => s.f.state.statusHistory({ all: true }).endedDeletedDecisionAnswers?.[0];
    if (afterFailedTry) s.events.threadLookupError = lookupError(403, 50001);
    s.f.state.unbind(PARENT);
    if (afterFailedTry) {
      await gateway.startDecisionRecovery();
      await drain(gateway);
      assert.deepEqual([ended()?.noticeStatus, ended()?.noticeTries], ['retrying', 1]);
      assert.deepEqual(s.events.posts, []);
    }
    if (timing === 'across restart') {
      await gateway.stop();
      assert.deepEqual([ended()?.noticeStatus, ended()?.noticeTries], ['pending', 0]);
      s.f.state.close();
      s.f.state = new SurfaceState(s.f.dbPath);
      gateway = s.start();
    }
    if (!live) s.events.threadLookupError = lookupError(404, 10003);
    await gateway.startDecisionRecovery();
    await drain(gateway);
    if (afterFailedTry) await tick(t, gateway, 60_000);
    await tick(t, gateway, 120_000);
    await gateway.startDecisionRecovery();
    await drain(gateway);
    const ending = 'Your answer could not be recorded and was dropped because the session that asked no longer holds this channel.';
    assert.deepEqual(s.events.posts.map(({ id, content }) => [id, content]), [live
      ? [THREAD, ending] : [PARENT, `Discord thread ${THREAD} was deleted. ${ending}`]]);
    assert.deepEqual([ended()?.noticeStatus, ended()?.noticeTries], ['posted', afterFailedTry ? 2 : 1]);
  });
}

for (const failure of ['projection bookkeeping', 'native hand-off']) {
  test(`a throw in ${failure} after recording returns to delivery recovery`, async t => {
    const s = setup(t, { initialFailure: 'throw' });
    const event = s.register();
    const gateway = s.start();
    const { state } = s.f;
    const failedAttempts = t.mock.method(state, 'recordDeletedAnswerFailure');
    const failedAt = [];
    const lock = failure === 'projection bookkeeping' ? new DatabaseSync(s.f.dbPath) : null;
    if (lock) {
      state.db.exec('PRAGMA busy_timeout=0');
      t.mock.method(gateway, 'projectDecisionMessage', async () => {
        if (failedAt.length) return;
        lock.exec('BEGIN IMMEDIATE');
        failedAt.push(Date.now() - START);
      });
    } else {
      const processAccepted = gateway.consumer.processAccepted.bind(gateway.consumer);
      t.mock.method(gateway.consumer, 'processAccepted', async (...args) => {
        if (failedAt.length) return processAccepted(...args);
        failedAt.push(Date.now() - START);
        throw new Error('simulated native hand-off error');
      });
    }

    try {
      gateway.boundInteraction(event);
      await drain(gateway);
      s.repair();
      await tick(t, gateway, 1000);
      assert.deepEqual(failedAt, [1000]);
      assert.equal(state.getDecisionClick(ID).canonical?.answer, 'approve');
      assert.equal(state.getMessage(ID).state, 'accepted');
      assert.deepEqual(s.events.dispatches, []);
    } finally {
      if (lock?.isTransaction) lock.exec('ROLLBACK');
      lock?.close();
    }

    for (let second = 2; second <= 121; second++) await tick(t, gateway, 1000);
    const postRecordingFailures = failedAttempts.mock.calls.filter(call => call.arguments[2] > START).length;
    t.diagnostic(JSON.stringify({ failedAt, deliveryAt: s.events.dispatches.map(([, ms]) => ms), postRecordingFailures }));
    assert.deepEqual({ delivery: s.events.dispatches, postRecordingFailures },
      { delivery: [[ID, 2000]], postRecordingFailures: 0 });
    assert.deepEqual(s.events.writes, ['approve']);
    assert.equal(state.getDecisionClick(ID).nativeReturn?.outcome, 'submitted');
    assert.equal(row(state), null);
    assert.deepEqual(s.events.posts, []);
  });
}
