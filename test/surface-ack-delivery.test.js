const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { MESSAGE_STATES } = require('../src/state');
const { CodexProvider } = require('../src/native');
const { DiscordGateway } = require('../src/discord');
const { ACK, acknowledgmentCommand, createAcknowledgmentDelivery, isAcknowledgmentPending, recordNativeAcknowledgment, watchAcknowledgments } = require('../src/acknowledgment');
const { CODEX_ID, SUCCESSOR_ID, fixture, historyPermissions, waitForCondition } = require('./surface-fixtures');

test('simulated: native pickup ACK is explicit, idempotent, and included in the Codex prompt', async () => {
  const { dir, state } = fixture();
  const sessionRoot = path.join(dir, 'sessions');
  fs.mkdirSync(sessionRoot);
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '101', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'ack me' });
  state.claimDispatch('101');
  const message = state.getMessage('101');
  const command = acknowledgmentCommand(message, state.dbPath);
  let codexSubmission;
  const provider = new CodexProvider({ root: sessionRoot, acknowledgmentFor: item => acknowledgmentCommand(item, state.dbPath), run: async (_command, submission) => {
    codexSubmission = submission;
    return { status: 'submitted' };
  } });
  const dispatched = await provider.dispatch(message);
  assert.equal(dispatched.status, 'submitted');
  const prompt = codexSubmission.text;
  assert.match(prompt, /At pickup, acknowledge this exact message/);
  assert.match(prompt, new RegExp(command.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')));
  assert.deepEqual(recordNativeAcknowledgment(state, {
    provider: 'codex', messageId: message.id, nativeId: CODEX_ID, generation: 1
  }), { recorded: true, duplicate: false, messageId: message.id });
  assert.deepEqual(recordNativeAcknowledgment(state, {
    provider: 'codex', messageId: message.id, nativeId: CODEX_ID, generation: 1
  }), { recorded: false, duplicate: true, messageId: message.id });
  const acknowledgments = state.listReceipts().filter(row => row.discord_id === message.id && row.kind === ACK.RECEIVED);
  assert.equal(acknowledgments.length, 1);
  assert.equal(JSON.parse(acknowledgments[0].detail).source, 'explicit-native-ack');
  state.close();
});

test('simulated: acknowledgment delivery checks one message eligibility instead of rescanning history', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  for (let index = 0; index < 40; index += 1) {
    const id = String(200 + index);
    state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
    state.claimDispatch(id);
    recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1 });
    state.receipt(id, ACK.OUTCOME, { outcome: 'sent' });
  }
  const target = '102';
  state.acceptDiscordMessage({ id: target, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: target });
  state.claimDispatch(target);
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: target, nativeId: CODEX_ID, generation: 1 });

  const queries = [];
  const prepare = state.db.prepare.bind(state.db);
  state.db.prepare = sql => {
    queries.push(String(sql));
    return prepare(sql);
  };
  const reactions = [];
  const deliver = createAcknowledgmentDelivery({ state, send: async (message, reaction) => reactions.push([message.id, reaction]) });
  assert.equal(isAcknowledgmentPending(state, target), true);
  const beforeDelivery = queries.length;
  await deliver(target);
  assert.match(queries[beforeDelivery], /r\.discord_id=\?/);
  assert.doesNotMatch(queries[beforeDelivery], /SELECT done\.discord_id/);
  assert.deepEqual(reactions, [[target, '👀']]);
  assert.equal(isAcknowledgmentPending(state, target), false);
  state.close();
});

test('simulated: ACK reaction refuses a generation handoff after channel fetch', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '103', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  state.claimDispatch('103');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '103', nativeId: CODEX_ID, generation: 1 });
  state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REPLIED, '103');
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  let releaseFetch;
  const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
  let reacted = false;
  const channel = { messages: { fetch: async () => ({ react: async () => { reacted = true; } }) } };
  const client = {
    on() {},
    off() {},
    channels: { fetch: async () => { fetchStarted(); await fetchGate; return channel; } },
    async destroy() {}
  };
  const gateway = new DiscordGateway({ state, client });
  const delivery = gateway.deliverAcknowledgment('103');
  await started;
  state.rebind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: SUCCESSOR_ID, workspace: dir });
  releaseFetch();
  await delivery;
  assert.equal(reacted, false);
  const outcomes = state.listReceipts().filter(row => row.discord_id === '103' && row.kind === ACK.OUTCOME);
  assert.equal(JSON.parse(outcomes.at(-1).detail).outcome, 'stale');
  await gateway.stop();
  state.close();
});

test('simulated: ACK reaction refuses a generation handoff after message fetch', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '104', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  state.claimDispatch('104');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '104', nativeId: CODEX_ID, generation: 1 });
  state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?').run(MESSAGE_STATES.REPLIED, '104');
  let fetchStarted;
  const started = new Promise(resolve => { fetchStarted = resolve; });
  let releaseFetch;
  const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
  let reacted = false;
  const channel = {
    messages: {
      fetch: async () => {
        fetchStarted();
        await fetchGate;
        return { react: async () => { reacted = true; } };
      }
    }
  };
  const gateway = new DiscordGateway({
    state,
    client: { on() {}, off() {}, channels: { fetch: async () => channel }, async destroy() {} }
  });
  const delivery = gateway.deliverAcknowledgment('104');
  await fetchStarted;
  state.rebind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: SUCCESSOR_ID, workspace: dir });
  releaseFetch();
  await delivery;
  assert.equal(reacted, false);
  const outcomes = state.listReceipts().filter(row => row.discord_id === '104' && row.kind === ACK.OUTCOME);
  assert.equal(JSON.parse(outcomes.at(-1).detail).outcome, 'stale');
  await gateway.stop();
  state.close();
});

test('simulated: unknown ACK reaction reaches a terminal outcome after bounded retries', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '105', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  state.claimDispatch('105');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '105', nativeId: CODEX_ID, generation: 1 });
  const realNow = Date.now;
  let clock = 0;
  Date.now = () => clock;
  try {
    const deliver = createAcknowledgmentDelivery({ state, send: async () => {
      const error = new Error('persistent network');
      error.status = 503;
      throw error;
    } });
    const outcomes = [];
    for (let index = 0; index < 8; index += 1) {
      await deliver('105');
      const rows = state.listReceipts().filter(row => row.discord_id === '105' && row.kind === ACK.OUTCOME);
      outcomes.push(JSON.parse(rows.at(-1).detail));
      if (Number.isFinite(outcomes.at(-1).retryAt)) clock = outcomes.at(-1).retryAt;
    }
    assert.equal(outcomes.length, 8);
    assert.equal(outcomes.at(-1).attempt, 8);
    assert.equal(outcomes.at(-1).terminal, true);
    assert.equal('retryAt' in outcomes.at(-1), false);
    assert.equal(isAcknowledgmentPending(state, '105', clock), false);
  } finally {
    Date.now = realNow;
    state.close();
  }
});

test('simulated: ACK rate limits use Discord retry-after timing', async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.acceptDiscordMessage({ id: '106', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  state.claimDispatch('106');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '106', nativeId: CODEX_ID, generation: 1 });
  try {
    const before = Date.now();
    const deliver = createAcknowledgmentDelivery({ state, send: async () => {
      throw Object.assign(new Error('Discord rate limit'), { status: 429, retryAfterMs: 45000 });
    } });
    await deliver('106');
    const outcome = JSON.parse(state.listReceipts().filter(row => row.discord_id === '106' && row.kind === ACK.OUTCOME).at(-1).detail);
    assert.ok(outcome.retryAt >= before + 45000);
    assert.ok(outcome.retryAt <= Date.now() + 45000);
  } finally {
    state.close();
  }
});

function reactionOutcome(state, id) {
  const row = state.listReceipts().filter(item => item.discord_id === id && item.kind === ACK.OUTCOME).at(-1);
  return row ? JSON.parse(row.detail) : null;
}

function acknowledgedFixture(ids) {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  for (const id of ids) {
    state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
    state.claimDispatch(id);
    recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1 });
  }
  return state;
}

// Each retry runs at the moment its receipt allows, on a hand-driven clock that send may also move.
async function attemptsUntilFinal(state, id, send) {
  const realNow = Date.now;
  const clock = { now: 0 };
  Date.now = () => clock.now;
  try {
    const deliver = createAcknowledgmentDelivery({ state, send: () => send(clock) });
    const outcomes = [];
    while (outcomes.length < 8) {
      await deliver(id);
      outcomes.push(reactionOutcome(state, id));
      if (!Number.isFinite(outcomes.at(-1).retryAt)) break;
      clock.now = outcomes.at(-1).retryAt;
    }
    return outcomes;
  } finally {
    Date.now = realNow;
  }
}

test('simulated: a Discord retry_after of an hour ends the ACK reaction instead of scheduling it', async () => {
  const state = acknowledgedFixture(['112']);
  try {
    const deliver = createAcknowledgmentDelivery({ state, send: async () => {
      throw Object.assign(new Error('Discord rate limit'), { status: 429, retry_after: 3600 });
    } });
    await deliver('112');
    const outcome = reactionOutcome(state, '112');
    assert.equal(outcome.outcome, 'unknown');
    assert.equal(outcome.terminal, true);
    assert.equal(outcome.retryAfterMs, 3_600_000);
    assert.equal('retryAt' in outcome, false);
    assert.match(outcome.reason, /rate limit/);
    assert.equal(isAcknowledgmentPending(state, '112', Date.now() + 3_600_000), false);
  } finally {
    state.close();
  }
});

test('simulated: ACK retries end when the next attempt would fall past 60 seconds from the first one starting', async () => {
  const state = acknowledgedFixture(['113', '114']);
  try {
    const limited = await attemptsUntilFinal(state, '113', async () => {
      throw Object.assign(new Error('Discord rate limit'), { status: 429, retryAfterMs: 25000 });
    });
    assert.deepEqual(limited.map(outcome => outcome.retryAt ?? null), [25000, 50000, null]);
    assert.equal(limited.at(-1).terminal, true);
    assert.match(limited.at(-1).reason, /rate limit/);
    const slow = await attemptsUntilFinal(state, '114', async clock => {
      clock.now += 30000;
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    });
    assert.deepEqual(slow.map(outcome => outcome.retryAt ?? null), [30250, null]);
    assert.equal(slow.at(-1).terminal, true);
    assert.doesNotMatch(slow.at(-1).reason, /rate limit/);
  } finally {
    state.close();
  }
});

test('simulated: an ACK retry that starts past 60 seconds, as after a restart, ends without sending', async () => {
  const state = acknowledgedFixture(['115', '116']);
  const realNow = Date.now;
  let clock = 0;
  Date.now = () => clock;
  try {
    for (const [id, failure, reason] of [
      ['115', { status: 503 }, /^retry window expired$/],
      ['116', { status: 429, retryAfterMs: 25000 }, /rate limit/]
    ]) {
      clock = 0;
      let sends = 0;
      const deliver = createAcknowledgmentDelivery({ state, send: async () => {
        sends += 1;
        throw Object.assign(new Error('reaction failed'), failure);
      } });
      await deliver(id);
      assert.equal(Number.isFinite(reactionOutcome(state, id).retryAt), true, id);
      clock = 120000;
      await deliver(id);
      const outcome = reactionOutcome(state, id);
      assert.equal(sends, 1, id);
      assert.equal(outcome.terminal, true, id);
      assert.match(outcome.reason, reason, id);
      assert.equal(isAcknowledgmentPending(state, id, clock), false, id);
    }
  } finally {
    Date.now = realNow;
    state.close();
  }
});

function replyReadyGateway(t, react) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const state = acknowledgedFixture(['121']);
  state.markSubmitted('121');
  state.recordNativeReply({ provider: 'codex', messageId: '121', nativeId: CODEX_ID, generation: 1, text: 'answer' });
  const sends = [];
  const channel = {
    id: 'channel-codex',
    guildId: 'guild-1',
    permissionsFor: () => historyPermissions(),
    messages: { fetch: async () => ({ react }) },
    async send(payload) {
      sends.push(payload.content);
      return { id: `reply-${sends.length}` };
    }
  };
  const gateway = new DiscordGateway({ state, client: { on() {}, off() {}, channels: { fetch: async () => channel }, async destroy() {} } });
  return { state, gateway, sends };
}

// The timers are mocked and never advanced, so a reply held behind a reaction retry never settles.
async function settlesWithoutTimers(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let turn = 0; turn < 50 && !settled; turn += 1) await new Promise(resolve => setImmediate(resolve));
  return settled;
}

async function deliverReadyReply(gateway, state) {
  const stored = state.getMessage('121');
  const reply = gateway.consumer.deliverReply(stored, { status: stored.state, message: stored });
  assert.equal(await settlesWithoutTimers(reply), true, 'the reply is held behind the reaction');
  return reply;
}

test('simulated: a reply is posted at once while its ACK reaction keeps failing with a 503, and the reaction lands after it', { timeout: 5000 }, async t => {
  let reactionsAccepted = false;
  const { state, gateway, sends } = replyReadyGateway(t, async () => {
    if (!reactionsAccepted) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
  });
  try {
    await gateway.deliverAcknowledgment('121');
    assert.equal(reactionOutcome(state, '121').outcome, 'unknown');
    await deliverReadyReply(gateway, state);
    assert.equal(state.getMessage('121').state, MESSAGE_STATES.REPLIED);
    assert.deepEqual(sends, ['answer']);
    assert.equal(reactionOutcome(state, '121').terminal, undefined);
    reactionsAccepted = true;
    t.mock.timers.tick(reactionOutcome(state, '121').retryAt - Date.now());
    await gateway.deliverAcknowledgment('121');
    assert.equal(reactionOutcome(state, '121').outcome, 'sent');
  } finally {
    await gateway.stop();
    state.close();
  }
});

test('simulated: a reply is posted at once while its ACK reaction never settles', { timeout: 5000 }, async t => {
  const { state, gateway, sends } = replyReadyGateway(t, () => new Promise(() => {}));
  const reaction = gateway.deliverAcknowledgment('121');
  try {
    await deliverReadyReply(gateway, state);
    assert.equal(state.getMessage('121').state, MESSAGE_STATES.REPLIED);
    assert.deepEqual(sends, ['answer']);
    assert.equal(reactionOutcome(state, '121'), null);
  } finally {
    await gateway.stop();
    await reaction.catch(() => {});
    state.close();
  }
});

test('simulated: ACK watcher backs off repeated errors and resets after a healthy event', async () => {
  const { db, state } = fixture();
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const timers = [];
  const retryDelays = [];
  const callbacks = [];
  const watchers = [];
  let arms = 0;
  let watcher;
  global.setTimeout = (fn, delay = 0) => {
    const timer = { fn, delay, active: true };
    timers.push(timer);
    if (delay < 50) retryDelays.push(delay);
    return timer;
  };
  global.clearTimeout = timer => {
    if (timer) timer.active = false;
  };
  function fire(delay) {
    const timer = timers.find(item => item.active && item.delay === delay);
    assert.ok(timer, `missing retry timer at ${delay}ms`);
    timer.active = false;
    timer.fn();
  }
  try {
    watcher = watchAcknowledgments({
      state,
      send: async () => {},
      rearmMs: 10,
      watchFactory: (_directory, callback) => {
        const next = new EventEmitter();
        next.close = () => {};
        arms += 1;
        callbacks.push(callback);
        watchers.push(next);
        if (arms <= 3) queueMicrotask(() => next.emit('error', new Error('watch failed')));
        return next;
      }
    });
    await Promise.resolve();
    assert.deepEqual(retryDelays, [10]);
    fire(10);
    await Promise.resolve();
    assert.deepEqual(retryDelays, [10, 20]);
    fire(20);
    await Promise.resolve();
    assert.deepEqual(retryDelays, [10, 20, 40]);
    fire(40);
    await Promise.resolve();
    callbacks[3]('change', path.basename(db));
    watchers[3].emit('error', new Error('watch failed again'));
    assert.deepEqual(retryDelays, [10, 20, 40, 10]);
  } finally {
    await watcher?.stop();
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    state.close();
  }
});

test('simulated: ACK watcher cleanup survives stop and state close before deferred resume settles', () => {
  const root = path.resolve(__dirname, '..');
  const statePath = path.join(root, 'src/state.js');
  const acknowledgmentPath = path.join(root, 'src/acknowledgment.js');
  const childDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-ack-stop-'));
  const script = `
const path = require('node:path');
const { SurfaceState } = require(${JSON.stringify(statePath)});
const { recordNativeAcknowledgment, watchAcknowledgments } = require(${JSON.stringify(acknowledgmentPath)});

(async () => {
  const dir = process.env.ACK_STOP_CLOSE_DIR;
  const db = path.join(dir, 'surface.sqlite');
  let state;
  try {
    state = new SurfaceState(db);
    state.setConfig({ operatorId: 'operator-1', guildId: 'guild-1', secretFile: path.join(dir, 'discord.secret') });
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: '9caa5d21-2169-429d-918b-5f08651b5dbd', workspace: dir }, { intakeCutoff: '100' });
    state.acceptDiscordMessage({ id: '107', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
    state.claimDispatch('107');
    recordNativeAcknowledgment(state, { provider: 'codex', messageId: '107', nativeId: '9caa5d21-2169-429d-918b-5f08651b5dbd', generation: 1 });
    let startCallback;
    const callbackStarted = new Promise(resolve => { startCallback = resolve; });
    let releaseCallback;
    const callbackGate = new Promise(resolve => { releaseCallback = resolve; });
    const watcher = watchAcknowledgments({
      state,
      send: async () => {},
      deliver: async () => {},
      onAcknowledged: async () => {
        startCallback();
        await callbackGate;
      },
      watchFactory: () => ({ on() {}, close() {} })
    });
    const drain = watcher.drain();
    await callbackStarted;
    await drain;
    await watcher.stop();
    state.close();
    releaseCallback();
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.write('clean deferred cleanup\\n');
  } finally {
    state?.close();
  }
})().catch(error => {
  process.stderr.write(String(error.stack || error) + '\\n');
  process.exitCode = 1;
});
`;
  try {
    const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', script], {
      cwd: root,
      env: { ...process.env, ACK_STOP_CLOSE_DIR: childDir },
      encoding: 'utf8',
      timeout: 15000
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /clean deferred cleanup/);
  } finally {
    fs.rmSync(childDir, { recursive: true, force: true });
  }
});

test('simulated: ACK watcher uses receipt watermark after its baseline scan', async () => {
  const { dir, db, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  const reactions = [];
  const callbacks = [];
  const watcher = watchAcknowledgments({
    state,
    send: async (_message, reaction) => reactions.push(reaction),
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  await watcher.drain();
  await new Promise(resolve => setTimeout(resolve, 70));
  const queries = [];
  const prepare = state.db.prepare.bind(state.db);
  state.db.prepare = sql => {
    queries.push(String(sql));
    return prepare(sql);
  };
  state.acceptDiscordMessage({ id: '108', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  state.claimDispatch('108');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '108', nativeId: CODEX_ID, generation: 1 });
  callbacks[0]('change', path.basename(db));
  await waitForCondition(() => reactions.length === 1, 1000);
  assert.equal(queries.some(sql => sql.includes('SELECT done.discord_id')), false);
  assert.equal(queries.some(sql => sql.includes('WHERE id>?')), true);
  await watcher.stop();
  state.close();
});

test('simulated: ACK watcher quiesces past unrelated receipts and delivers a later ACK', async () => {
  const { dir, db, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  const reactions = [];
  const callbacks = [];
  const watcher = watchAcknowledgments({
    state,
    send: async (message, reaction) => reactions.push([message.id, reaction]),
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  try {
    await watcher.drain();
    await new Promise(resolve => setTimeout(resolve, 70));
    const queries = [];
    const prepare = state.db.prepare.bind(state.db);
    state.db.prepare = sql => {
      queries.push(String(sql));
      return prepare(sql);
    };
    state.receipt(null, 'unrelated-test', { value: 1 });
    await watcher.drain();
    const afterUnrelated = queries.filter(sql => sql.includes('WHERE id>?')).length;
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(queries.filter(sql => sql.includes('WHERE id>?')).length, afterUnrelated);
    state.acceptDiscordMessage({ id: '109', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
    state.claimDispatch('109');
    recordNativeAcknowledgment(state, { provider: 'codex', messageId: '109', nativeId: CODEX_ID, generation: 1 });
    callbacks[0]('change', path.basename(db));
    await waitForCondition(() => reactions.length === 1, 1000);
    assert.deepEqual(reactions, [['109', '👀']]);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: ACK watcher keeps a concurrent receipt append after its snapshot', async () => {
  const { dir, db, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  const callbacks = [];
  const reactions = [];
  let sendStarted;
  const started = new Promise(resolve => { sendStarted = resolve; });
  let releaseSend;
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  const watcher = watchAcknowledgments({
    state,
    send: async (message, reaction) => {
      reactions.push([message.id, reaction]);
      if (message.id === '110') {
        sendStarted();
        await sendGate;
      }
    },
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  try {
    await watcher.drain();
    await new Promise(resolve => setTimeout(resolve, 70));
    function recordAck(id) {
      state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
      state.claimDispatch(id);
      recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1 });
    }
    recordAck('110');
    callbacks[0]('change', path.basename(db));
    const firstDrain = watcher.drain();
    await started;
    recordAck('111');
    callbacks[0]('change', path.basename(db));
    watcher.drain();
    releaseSend();
    await firstDrain;
    await waitForCondition(() => reactions.length === 2, 1000);
    assert.deepEqual(reactions, [['110', '👀'], ['111', '👀']]);
  } finally {
    releaseSend();
    await watcher.stop();
    state.close();
  }
});

test('simulated: a started Gateway sends the 👀 through its acknowledgment watcher', { timeout: 15000 }, async () => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  state.setBindingReadiness('channel-codex', 'ready');
  state.acceptDiscordMessage({ id: '151', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: 'x' });
  state.claimDispatch('151');
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: '151', nativeId: CODEX_ID, generation: 1 });
  const secretFile = path.join(dir, 'discord.secret');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const reactions = [];
  const channel = {
    id: 'channel-codex',
    guildId: 'guild-1',
    permissionsFor: () => historyPermissions(),
    messages: { fetch: async id => ({ react: async reaction => { reactions.push([id, reaction]); } }) },
    send: async () => ({ id: 'reply-151' })
  };
  const gateway = new DiscordGateway({
    state,
    client: { user: { id: 'bot-1' }, on() {}, off() {}, async login() {}, channels: { fetch: async () => channel }, async destroy() {} },
    providers: { codex: { async dispatch() { return { status: 'submitted' }; }, async observe() { return { text: 'answer' }; } } }
  });
  gateway.recoverTransport = async () => {
    gateway.ready = true;
    return { ready: true, state: 'ready' };
  };
  try {
    await gateway.start(secretFile);
    await waitForCondition(() => reactions.length > 0, 10000);
    assert.deepEqual(reactions, [['151', '👀']]);
    await waitForCondition(() => reactionOutcome(state, '151')?.outcome === 'sent', 10000);
  } finally {
    await gateway.stop();
    state.close();
  }
});

function seedRetryRow(state, id, detail) {
  state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
  state.claimDispatch(id);
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1 });
  state.receipt(id, ACK.OUTCOME, { outcome: 'unknown', attempt: 1, ...detail });
}

test('simulated: an ACK retry row with no first attempt time is given up when its retry is over 60 seconds away', async () => {
  const state = acknowledgedFixture([]);
  const now = Date.now();
  seedRetryRow(state, '161', { status: 429, retryAfterMs: 70 * 60000, retryAt: now + 70 * 60000 });
  seedRetryRow(state, '162', { status: 503, retryAt: now + 30000 });
  const sent = [];
  const watcher = watchAcknowledgments({
    state,
    send: async message => { sent.push(message.id); },
    watchFactory: () => ({ on() {}, close() {} })
  });
  try {
    await watcher.drain();
    const far = reactionOutcome(state, '161');
    assert.equal(far.terminal, true);
    assert.match(far.reason, /rate limit/);
    assert.equal('retryAt' in far, false);
    assert.equal(isAcknowledgmentPending(state, '161', now + 70 * 60000), false);
    const near = reactionOutcome(state, '162');
    assert.equal(near.terminal, undefined);
    assert.equal(near.retryAt, now + 30000);
    assert.deepEqual(sent, []);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: the ACK watcher never arms a timer past the 2^31-1 ms setTimeout limit', async () => {
  const state = acknowledgedFixture([]);
  const now = Date.now();
  seedRetryRow(state, '171', { status: 429, firstAttemptAt: now, retryAt: now + 2 ** 32 });
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const timers = [];
  let watcher;
  global.setTimeout = (fn, delay = 0) => {
    const timer = { fn, delay, active: true };
    timers.push(timer);
    return timer;
  };
  global.clearTimeout = timer => {
    if (timer) timer.active = false;
  };
  try {
    watcher = watchAcknowledgments({ state, send: async () => {}, watchFactory: () => ({ on() {}, close() {} }) });
    const first = timers.find(timer => timer.active);
    first.active = false;
    first.fn();
    for (let turn = 0; turn < 50 && !timers.some(timer => timer.active); turn += 1) await new Promise(resolve => setImmediate(resolve));
    const armed = timers.filter(timer => timer.active).map(timer => timer.delay);
    assert.deepEqual(armed, [2 ** 31 - 1]);
  } finally {
    await watcher?.stop();
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    state.close();
  }
});
