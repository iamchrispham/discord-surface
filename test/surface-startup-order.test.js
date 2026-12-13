const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setImmediate } = require('node:timers/promises');
const { ChannelType } = require('discord.js');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { DiscordGateway } = require('../src/discord');
const { createOwnerAdmission } = require('../src/discord/owner-admission');
const { createRecoveryHandoff, HANDOFF_INITIAL_DELAY_MS } = require('../src/discord/recovery-handoff');
const { SurfaceState } = require('../src/state');
const { staticConductorMarker } = require('../src/topic');
const { CODEX_ID, SUCCESSOR_ID, fixture, discordMessage, historyPermissions } = require('./surface-fixtures');

function startupFixture(t, threaded, loginIds = ['2001'], {
  recoveryIds = ['2001', '2002'], beforeLiveSuccessor, bindingMetadata
} = {}) {
  const { dir, state } = fixture();
  const parentId = '1000';
  const channelId = threaded ? '1100' : parentId;
  state.bind({ channelId: parentId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir, ...bindingMetadata },
    { intakeCutoff: '100' });
  state.setIntakeBaseline(parentId, '100', 'fixture');
  state.markIntakeBoundary(parentId, 'ready');
  if (threaded) {
    state.enrollThread({ threadId: channelId, parentChannelId: parentId, guildId: 'guild-1', adoptionCutoff: '1100' }, state.getBinding(parentId));
    state.markThreadBoundary(channelId, 'ready');
  }
  const secret = path.join(dir, 'discord.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const parent = {
    id: parentId, guildId: 'guild-1', type: ChannelType.GuildText, isThread: () => false,
    ...(bindingMetadata && { topic: staticConductorMarker({ provider: 'codex', ...bindingMetadata }) }),
    permissionsFor: () => historyPermissions(), messages: { async fetch() { return { async react() {} }; } },
    async send() { return { id: 'fixture-reply' }; }
  };
  const channel = threaded ? {
    ...parent, id: channelId, type: ChannelType.PublicThread, parentId, isThread: () => true
  } : parent;
  const message = id => ({ ...discordMessage({ id, channelId }), channel });
  const dispatched = [];
  const dispatchOwners = new Map();
  const firstObservation = Promise.withResolvers();
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot-1' },
    async login() { for (const id of loginIds) client.emit('messageCreate', message(id)); },
    async destroy() {},
    channels: { async fetch(id) {
      if (id === channelId && dispatched.includes('2001')) {
        await firstObservation.promise;
        await setImmediate();
      }
      return id === channelId ? channel : parent;
    } }
  });
  const history = [...new Set([...recoveryIds, ...loginIds])].map(message);
  const gateway = new DiscordGateway({
    state, client,
    async fetchHistory(target, { after }) {
      return target.id === channelId ? history.filter(item => BigInt(item.id) > BigInt(after || 0)) : [];
    },
    providers: { codex: {
      async dispatch(input) {
        dispatched.push(input.id);
        dispatchOwners.set(input.id, input.nativeId);
        if (input.id === '2001' && !loginIds.includes('2003')) {
          beforeLiveSuccessor?.(state, parentId);
          client.emit('messageCreate', message('2003'));
          await setImmediate();
        }
        recordNativeAcknowledgment(state, { provider: 'codex', messageId: input.id, nativeId: input.nativeId, generation: input.generation });
        return { status: 'submitted' };
      },
      async observe(input) {
        if (input.id === '2001') firstObservation.resolve();
        return { text: 'fixture answer' };
      }
    } }
  });
  t.after(async () => {
    try { await gateway.stop(); }
    finally { state.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  return { gateway, state, secret, dispatched, dispatchOwners, client };
}

for (const threaded of [false, true]) {
  const route = threaded ? 'thread' : 'channel';
  test(`startup dispatches ${route} history and live input once each in ID order`, { timeout: 8000 }, async t => {
    const { gateway, state, secret, dispatched } = startupFixture(t, threaded);
    await gateway.start(secret);
    assert.equal(state.getMessage('2001')?.state, 'accepted', 'login input also occurs in history');
    await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
    await gateway.consumer.waitForNativeWork();
    assert.deepEqual(dispatched, ['2001', '2002', '2003']);
  });
}

test('startup dispatches the oldest recovered message first after newer messages arrive during login', { timeout: 8000 }, async t => {
  const { gateway, secret, dispatched } = startupFixture(t, false, ['2003', '2002']);
  await gateway.start(secret);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2002', '2003']);
});

test('startup retries an owner queue read failure before dispatching the queued live message', { timeout: 8000 }, async t => {
  const { gateway, state, secret, dispatched } = startupFixture(t, false);
  const listMessages = state.listMessagesInStates.bind(state);
  const locked = new Error('fixture database is locked');
  let recheck;
  let failed = false;
  const retry = gateway.recoveryHandoff.retry;
  t.mock.method(state, 'listMessagesInStates', (states, inputId) => {
    if (!failed && inputId === '2003' && dispatched.includes('2002')) {
      failed = true;
      throw locked;
    }
    return listMessages(states, inputId);
  });
  t.mock.method(gateway.recoveryHandoff, 'retry', (key, task, ...failure) => {
    if (key !== `owner hold codex:${CODEX_ID}`) return retry(key, task, ...failure);
    assert.equal(failure[0], locked);
    recheck = task;
  });

  await gateway.start(secret);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.equal(state.getMessage('2003')?.state, 'accepted');
  assert.deepEqual(dispatched, ['2001', '2002']);
  assert.equal(typeof recheck, 'function', 'existing recovery hand-off owns the pending queue read');
  await recheck();
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2002', '2003']);
});

async function startWithHeldPredecessor(t, beforeLiveSuccessor, bindingMetadata, parentCanAdvance = false) {
  const context = startupFixture(t, false, ['2001'], { recoveryIds: ['2001'], beforeLiveSuccessor, bindingMetadata });
  const { gateway, state, secret, dispatched } = context;
  await gateway.start(secret);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, parentCanAdvance ? ['2001', '2003'] : ['2001']);
  if (!parentCanAdvance) assert.equal(state.getMessage('2003').state, 'accepted');
  return context;
}

function acceptPredecessor(state, channelId) {
  const result = state.acceptDiscordMessage({
    id: '2002', channelId, guildId: 'guild-1', authorId: 'operator-1', isBot: false, content: 'earlier input'
  });
  assert.equal(result.accepted, true, result.reason);
  return result.message;
}

for (const startsReady of [true, false]) {
  const route = startsReady ? 'ready' : 'initially unready';
  test(`deleting an enrolled thread that was ${route} retires its custody and leaves the parent running`, { timeout: 8000 }, async t => {
    const { gateway, state, dispatched, client } = await startWithHeldPredecessor(t, (store, parentId) => {
      const binding = store.getBinding(parentId);
      store.enrollThread({ threadId: '1100', parentChannelId: parentId, guildId: 'guild-1', adoptionCutoff: '1100' }, binding);
      store.setThreadBaseline('1100', null, binding);
      store.markThreadBoundary('1100', 'ready');
      acceptPredecessor(store, '1100');
      if (!startsReady) store.markThreadBoundary('1100', 'pending');
    }, undefined, !startsReady);
    if (!startsReady) {
      assert.equal(state.getMessageRoute('1100').ready, false);
      state.markThreadBoundary('1100', 'ready');
      await setImmediate();
      assert.deepEqual(dispatched, ['2001', '2003']);
    }
    client.emit('threadDelete', { id: '1100' });
    await setImmediate();
    await gateway.consumer.waitForNativeWork();
    assert.equal(state.getMessage('2002').state, 'reply_failed');
    assert.deepEqual(dispatched, ['2001', '2003']);
  });
}

test('rejecting an unattempted predecessor wakes its waiting successor at commit', { timeout: 8000 }, async t => {
  const { gateway, state, dispatched } = await startWithHeldPredecessor(t, acceptPredecessor);
  const { id: messageId, nativeId, generation } = state.getMessage('2002');
  const disposition = state.reconcileAcceptedNotExecuted({ messageId, nativeId, generation, evidenceScope: 'fixture unattempted' });
  assert.equal(disposition.message.state, 'rejected');
  await setImmediate();
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2003']);
});

test('transferred accepted work is readmitted in order under the successor generation', { timeout: 8000 }, async t => {
  const conductor = { conductorId: 'fixture-conductor', repoKey: 'repo:fixture' };
  const { gateway, state, dispatched, dispatchOwners } = await startWithHeldPredecessor(t, acceptPredecessor, conductor);
  const { provider, generation, workspace } = state.getBinding('1000');
  const successor = state.handoffConductor({
    ...conductor, channelId: '1000', provider, workspace, fromNativeId: CODEX_ID,
    fromGeneration: generation, nativeId: SUCCESSOR_ID, handoffId: 'fixture-handoff', carryAcceptedHuman: true
  });
  assert.equal(state.getMessage('2003').generation, successor.generation);
  state.markIntakeBoundary('1000', 'ready');
  await gateway.reconcilePending(undefined, { readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2002', '2003']);
  assert.equal(dispatchOwners.get('2002'), SUCCESSOR_ID);
  assert.equal(dispatchOwners.get('2003'), SUCCESSOR_ID);
});

test('a bounded owner recheck sees an uncertain predecessor resolved by another store connection', { timeout: 8000 }, async t => {
  let recheck;
  const { gateway, state, secret, dispatched } = startupFixture(t, false, ['2001'], {
    recoveryIds: ['2001'],
    beforeLiveSuccessor(store, parentId) {
      acceptPredecessor(store, parentId);
      assert.equal(store.claimDispatch('2002').claimed, true);
      store.markUncertain('2002', new Error('fixture outcome is unknown'));
    }
  });
  const retry = gateway.recoveryHandoff.retry;
  t.mock.method(gateway.recoveryHandoff, 'retry', (key, task, ...failure) => {
    if (key === `owner hold codex:${CODEX_ID}`) recheck = task;
    else retry(key, task, ...failure);
  });
  await gateway.start(secret);
  await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001']);
  assert.equal(state.getMessage('2002').state, 'uncertain');
  assert.equal(typeof recheck, 'function');
  const firstCheck = recheck;
  recheck = undefined;
  firstCheck();
  assert.deepEqual(dispatched, ['2001']);
  assert.equal(typeof recheck, 'function', 'an unfinished predecessor keeps the retry armed');
  const writer = new SurfaceState(state.dbPath, { requireCurrentSchema: true });
  try { confirmSubmitted(writer, writer.getMessage('2002')); }
  finally { writer.close(); }
  const secondCheck = recheck;
  recheck = undefined;
  secondCheck();
  await gateway.consumer.waitForNativeWork();
  assert.deepEqual(dispatched, ['2001', '2003']);
  assert.equal(recheck, undefined, 'an empty queue ends the retry');
});

for (const threaded of [false, true]) {
  const route = threaded ? 'thread' : 'channel';
  test(`an older tracked reply does not mask a startup predecessor in a ${route}`, { timeout: 8000 }, async t => {
    const { gateway, state, secret, dispatched } = startupFixture(t, threaded, ['1999', '2001']);
    const endReply = Promise.withResolvers();
    const sendReply = gateway.sendReply.bind(gateway);
    t.mock.method(gateway, 'sendReply', async (message, reply) => {
      if (message.id === '1999') await endReply.promise;
      return sendReply(message, reply);
    });
    try {
      await gateway.start(secret);
      await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
      assert.equal(state.getMessage('1999').state, 'replying');
      assert.deepEqual(dispatched, ['1999', '2001', '2002', '2003']);
    } finally {
      endReply.resolve();
    }
  });
}

test('a predecessor read failure without a retry callback starts both waiting entries', () => {
  const rows = ['2001', '2002', '2003'].map(id => ({
    id, provider: 'codex', nativeId: CODEX_ID, channelId: '1000', createdAt: 'same', state: 'accepted'
  }));
  const started = [];
  const finish = new Map();
  let fail = false;
  const state = {
    getMessage: id => rows.find(row => row.id === id),
    getMessageRowId: Number,
    listMessagesInStates() {
      if (fail) throw new Error('fixture store read failed');
      return rows;
    }
  };
  const queue = createOwnerAdmission({ state, compareDiscordIds: (left, right) => Number(left) - Number(right) });
  for (const row of rows) {
    queue.enqueueOwnerWork(row, null, done => {
      started.push(row.id);
      finish.set(row.id, () => { row.state = 'reply_ready'; done(); });
    });
  }
  assert.deepEqual(started, ['2001']);
  fail = true;
  finish.get('2001')();
  finish.get('2002')();
  assert.deepEqual(started, ['2001', '2002', '2003']);
  finish.get('2003')();
});

function failedSettlementFixture(t) {
  const { dir, state } = fixture();
  const channelId = '1000';
  state.bind({ channelId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir },
    { intakeCutoff: '100' });
  state.setIntakeBaseline(channelId, '100', 'fixture');
  state.markIntakeBoundary(channelId, 'ready');
  const started = [];
  const retries = new Map();
  const queue = createOwnerAdmission({
    state,
    compareDiscordIds: (left, right) => Number(left) - Number(right),
    onUnsettledHold: (key, recheck) => retries.set(key, recheck)
  });
  t.after(() => {
    try { queue.abortNativeWork(); }
    finally {
      state.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const earlier = acceptPredecessor(state, channelId);
  let finish;
  queue.enqueueOwnerWork(earlier, null, done => {
    assert.equal(state.claimDispatch(earlier.id).claimed, true);
    state.markUncertain(earlier.id, new Error('fixture uncertainty'));
    finish = done;
  });
  const later = state.acceptDiscordMessage({
    id: '2003', channelId, guildId: 'guild-1', authorId: 'operator-1', isBot: false, content: 'later input'
  });
  assert.equal(later.accepted, true, later.reason);
  queue.enqueueOwnerWork(later.message, null, () => started.push(later.message.id));

  const getMessage = state.getMessage.bind(state);
  let failOnce = true;
  t.mock.method(state, 'getMessage', id => {
    if (id === earlier.id && failOnce) {
      failOnce = false;
      throw new Error('fixture settlement read failed');
    }
    return getMessage(id);
  });
  finish();
  assert.equal(failOnce, false);
  const retrySettlement = retries.get(`owner hold ${earlier.provider}:${earlier.nativeId}`);
  assert.equal(typeof retrySettlement, 'function');
  return { state, earlier, started, retries, retrySettlement };
}

function confirmSubmitted(state, { id: messageId, provider, nativeId, generation }) {
  assert.equal(state.reconcileUncertain(messageId, 'submitted').state, 'submitted');
  assert.equal(recordNativeAcknowledgment(state, { messageId, provider, nativeId, generation }).recorded, true);
}

for (const release of ['uncertain resolution', 'current acknowledgment']) {
  test(`a successful settlement retry restores the commit watch for ${release}`, { timeout: 8000 }, async t => {
    const { state, earlier, started, retrySettlement } = failedSettlementFixture(t);
    retrySettlement();
    assert.equal(state.getMessage(earlier.id).state, 'uncertain');
    assert.deepEqual(started, []);

    if (release === 'current acknowledgment') {
      const { id: messageId, provider, nativeId, generation } = earlier;
      assert.equal(recordNativeAcknowledgment(state, { messageId, provider, nativeId, generation }).recorded, true);
    } else {
      confirmSubmitted(state, earlier);
    }
    await setImmediate();
    assert.deepEqual(started, ['2003'], 'the commit alone must wake the waiting successor');
  });
}

test('an outstanding settlement retry releases its waiting successor once', { timeout: 8000 }, async t => {
  const { state, earlier, started, retries, retrySettlement } = failedSettlementFixture(t);
  confirmSubmitted(state, earlier);
  await setImmediate();
  assert.deepEqual(started, [], 'the commit watch must leave settlement to its outstanding retry');

  retrySettlement();
  retries.get(`owner hold ${earlier.provider}:${earlier.nativeId}`)?.();
  retrySettlement();
  await setImmediate();
  assert.deepEqual(started, ['2003']);
});

function ownerRetryWalk(t, release) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, dir } = fixture();
  const parentId = '1000';
  const threadId = '1100';
  const transfer = release === 'binding transfer';
  const conductor = { conductorId: 'fixture-conductor', repoKey: 'repo:fixture' };
  const binding = state.bind({ channelId: parentId, guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID,
    workspace: dir, ...(transfer && conductor) }, { intakeCutoff: '100' });
  state.setIntakeBaseline(parentId, '100', 'fixture');
  state.markIntakeBoundary(parentId, 'ready');
  if (release === 'thread retirement') {
    state.enrollThread({ threadId, parentChannelId: parentId, guildId: 'guild-1', adoptionCutoff: '1100' }, binding);
    state.setThreadBaseline(threadId, null, binding);
    state.markThreadBoundary(threadId, 'ready');
  }

  const starts = [];
  const running = new Map();
  const handoff = createRecoveryHandoff();
  let stopping = false;
  const queue = createOwnerAdmission({
    state, compareDiscordIds: (left, right) => Number(left) - Number(right), stopping: () => stopping,
    onUnsettledHold: handoff.retry, cancelUnsettledHold: handoff.cancel
  });
  function stop() {
    stopping = true;
    handoff.clear();
    queue.abortNativeWork();
  }
  t.after(() => {
    try { stop(); }
    finally { state.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  let queueFault, settleFault;
  const list = state.listMessagesInStates.bind(state);
  t.mock.method(state, 'listMessagesInStates', (states, id) => {
    if (id === queueFault) {
      queueFault = undefined;
      throw new Error('fixture queue read failed');
    }
    return list(states, id);
  });
  const read = state.getMessage.bind(state);
  t.mock.method(state, 'getMessage', id => {
    if (id === settleFault) {
      settleFault = undefined;
      throw new Error('fixture settle read failed');
    }
    return read(id);
  });

  function enqueue(row) {
    return queue.enqueueOwnerWork(row, null, finish => {
      starts.push(row.id);
      running.set(row.id, finish);
      if (row.id === '2003' || row.nativeId === SUCCESSOR_ID || row.id === '2001') {
        assert.equal(state.claimDispatch(row.id).claimed, true);
        state.markDispatchFailed(row.id, new Error('fixture completed'));
      }
    });
  }
  function finish(id, fail = false) {
    const done = running.get(id);
    assert.equal(typeof done, 'function', `${id} is running before settlement`);
    running.delete(id);
    if (fail) settleFault = id;
    done();
    if (fail) assert.equal(settleFault, undefined, 'the settlement consumed the fault');
  }
  function failQueueRead(id, operation) {
    queueFault = id;
    const result = operation();
    assert.equal(queueFault, undefined, 'the queue consumed the fault');
    return result;
  }
  async function wakeSources() {
    let pending = true;
    handoff.idle().then(() => { pending = false; });
    await Promise.resolve();
    return { commitWatch: Boolean(state.commitObservers?.size), pending, running: running.size > 0 };
  }
  async function waiting(step) {
    assert.equal(starts.includes('2003'), false, `${step}: successor still waits`);
    const sources = await wakeSources();
    assert.ok(Object.values(sources).some(Boolean), `${step}: waiting successor has no wake source ${JSON.stringify(sources)}`);
    return sources;
  }
  function accept(id, channelId = parentId) {
    const accepted = state.acceptDiscordMessage({ id, channelId, guildId: 'guild-1', authorId: 'operator-1',
      isBot: false, content: 'fixture input' });
    assert.equal(accepted.accepted, true, accepted.reason);
    return accepted.message;
  }
  function retry(delay = HANDOFF_INITIAL_DELAY_MS) {
    t.mock.timers.tick(delay);
  }
  function handoffBinding() {
    state.handoffConductor({ ...conductor, channelId: parentId, provider: binding.provider, workspace: dir,
      fromNativeId: CODEX_ID, fromGeneration: binding.generation, nativeId: SUCCESSOR_ID,
      handoffId: 'fixture-retry-transfer', carryAcceptedHuman: true });
    state.markIntakeBoundary(parentId, 'ready');
  }
  return { state, starts, enqueue, finish, failQueueRead, waiting, accept, retry, stop, wakeSources,
    handoffBinding, failSettlement: id => { settleFault = id; }, parentId, threadId };
}

test('owner retry state walk keeps a wake source for each waiting successor', { timeout: 15000 }, async t => {
  for (const release of ['resolution', 'acknowledgment', 'thread retirement', 'binding transfer', 'stop']) {
    await t.test(`queue failure then settlement failure, followed by ${release}`, async t => {
      const walk = ownerRetryWalk(t, release);
      const { state } = walk;
      walk.enqueue(walk.accept('2001'));
      const earlier = walk.accept('2002', release === 'thread retirement' ? walk.threadId : walk.parentId);
      walk.enqueue(earlier);
      walk.failQueueRead('2002', () => walk.finish('2001'));
      assert.equal((await walk.wakeSources()).pending, true, 'queue read failure schedules a retry');
      const later = walk.accept('2003');
      const successor = walk.enqueue(later);
      assert.equal((await walk.waiting('middle entry running')).running, true);
      if (release !== 'binding transfer') {
        assert.equal(state.claimDispatch(earlier.id).claimed, true);
        if (release === 'acknowledgment') state.markSubmitted(earlier.id);
        else state.markUncertain(earlier.id, new Error('fixture outcome is uncertain'));
      }
      walk.finish(earlier.id, true);
      assert.equal((await walk.waiting('same-key settlement failure')).pending, true);

      if (release === 'stop') {
        walk.stop();
        walk.retry();
        assert.equal((await successor).status, 'stopped');
        assert.deepEqual(await walk.wakeSources(), { commitWatch: false, pending: false, running: false });
        assert.deepEqual(walk.starts, ['2001', '2002']);
        return;
      }

      walk.failSettlement(earlier.id);
      walk.retry();
      assert.equal((await walk.waiting('retained retry failed again')).pending, true);
      walk.retry(2 * HANDOFF_INITIAL_DELAY_MS);
      assert.equal((await walk.waiting('successful retry kept the hold')).commitWatch, true);

      if (release === 'resolution') confirmSubmitted(state, earlier);
      else if (release === 'acknowledgment') {
        const { id: messageId, provider, nativeId, generation } = earlier;
        assert.equal(recordNativeAcknowledgment(state, { messageId, provider, nativeId, generation }).recorded, true);
      } else if (release === 'thread retirement') state.retireDeletedThread(walk.threadId);
      else {
        walk.handoffBinding();
        await setImmediate();
        assert.equal((await successor).status, 'stopped', 'the old binding cancels its queued entry');
        assert.equal((await walk.wakeSources()).commitWatch, false);
        assert.equal(state.getMessage(earlier.id).nativeId, SUCCESSOR_ID);
        walk.enqueue(state.getMessage(earlier.id));
        assert.equal(state.getMessage(later.id).nativeId, SUCCESSOR_ID);
        walk.enqueue(state.getMessage(later.id));
        assert.equal((await walk.waiting('successor binding has the earlier entry running')).running, true);
        walk.finish(earlier.id);
      }
      await setImmediate();
      assert.equal(walk.starts.filter(id => id === later.id).length, 1, 'release starts the successor once');
      walk.finish(later.id);
      walk.retry();
      assert.deepEqual(await walk.wakeSources(), { commitWatch: false, pending: false, running: false });
    });
  }

  await t.test('settlement failure then queue failure for the same message', async t => {
    const walk = ownerRetryWalk(t);
    const earlier = walk.accept('2002');
    walk.enqueue(earlier);
    walk.enqueue(walk.accept('2003'));
    assert.equal((await walk.waiting('earlier entry running')).running, true);
    walk.finish(earlier.id, true);
    assert.equal((await walk.waiting('settlement failed first')).pending, true);
    walk.failQueueRead(earlier.id, () => walk.enqueue(earlier));
    assert.equal((await walk.waiting('re-admission failed in the same retry delay')).pending, true);
    walk.retry();
    assert.equal((await walk.waiting('retained settlement callback resumed the queue')).running, true);
    assert.equal(walk.state.claimDispatch(earlier.id).claimed, true);
    walk.state.markDispatchFailed(earlier.id, new Error('fixture completed'));
    walk.finish(earlier.id);
    assert.deepEqual(walk.starts, ['2002', '2002', '2003']);
    walk.finish('2003');
    assert.deepEqual(await walk.wakeSources(), { commitWatch: false, pending: false, running: false });
  });

  await t.test('a transferred message can need a retry in its new session within the old delay', async t => {
    const walk = ownerRetryWalk(t, 'binding transfer');
    const earlier = walk.accept('2002');
    walk.enqueue(earlier);
    const later = walk.accept('2003');
    const oldSuccessor = walk.enqueue(later);
    assert.equal((await walk.waiting('old entry running')).running, true);
    walk.finish(earlier.id, true);
    assert.equal((await walk.waiting('old entry settlement failed')).pending, true);

    walk.handoffBinding();
    walk.enqueue(walk.state.getMessage(earlier.id));
    walk.enqueue(walk.state.getMessage(later.id));
    assert.equal((await oldSuccessor).status, 'stopped');
    assert.equal((await walk.waiting('transferred entry running')).running, true);
    walk.finish(earlier.id, true);
    assert.equal((await walk.waiting('new entry settlement failed')).pending, true);
    walk.retry();
    const sources = await walk.wakeSources();
    assert.deepEqual(walk.starts, ['2002', '2002', '2003'], `new session must advance after retry ${JSON.stringify(sources)}`);
    walk.finish(later.id);
    assert.deepEqual(await walk.wakeSources(), { commitWatch: false, pending: false, running: false });
  });
});
