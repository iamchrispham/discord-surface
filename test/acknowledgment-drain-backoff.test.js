const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createAcknowledgmentDelivery, recordNativeAcknowledgment, watchAcknowledgments } = require('../src/acknowledgment');
const { CODEX_ID, fixture } = require('./surface-fixtures');

function startWatcher(t, state, { wrapDelivery = deliver => deliver } = {}) {
  const lines = [];
  const reactions = [];
  const events = [];
  const callbacks = [];
  const send = async (message, reaction) => {
    reactions.push([message.id, reaction]);
    events.push(`reaction ${message.id}`);
  };
  const watcher = watchAcknowledgments({
    state,
    send,
    deliver: wrapDelivery(createAcknowledgmentDelivery({ state, send })),
    logger: line => {
      lines.push(line);
      events.push(line);
    },
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  const notify = () => callbacks[0]('change', path.basename(state.dbPath));
  const write = id => {
    state.receipt(null, 'unrelated-test', { id });
    notify();
  };
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { watcher, lines, reactions, events, notify, write, advance };
}

function failingFor(messageId, attempts) {
  return deliver => id => {
    if (id !== messageId || attempts === 0) return deliver(id);
    attempts -= 1;
    return Promise.reject(new Error('database is locked'));
  };
}

function outcomes(state, id) {
  return state.db.prepare("SELECT detail FROM receipts WHERE discord_id=? AND kind='native-ack-reaction' ORDER BY id")
    .all(id).map(row => JSON.parse(row.detail).outcome);
}

function replyReady(state, id) {
  state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
  state.claimDispatch(id);
  state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1, text: `reply ${id}` });
}

function acknowledged(state, id) {
  state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
  state.claimDispatch(id);
  recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1 });
}

test('simulated: a drain that fails on every attempt logs at a backed-off rate and once on recovery', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const readMessage = state.getMessage.bind(state);
  let failing = false;
  state.getMessage = id => {
    if (failing && id === '120') throw new Error('database is locked');
    return readMessage(id);
  };
  const { watcher, lines, reactions, write, advance } = startWatcher(t, state);
  try {
    await advance(50);
    replyReady(state, '120');
    failing = true;
    acknowledged(state, '121');
    for (let index = 0; index < 1200; index += 1) {
      write(index);
      await advance(100);
    }
    const failures = lines.filter(line => line.startsWith('native acknowledgment drain failed'));
    // 120 s of failures under a 1 s backoff doubling to 60 s allows 7 attempts.
    assert.ok(failures.length >= 2 && failures.length <= 7, `${failures.length} failure lines in 120 s`);
    assert.deepEqual(reactions, []);

    failing = false;
    await advance(60000);
    for (let index = 0; index < 50; index += 1) {
      write(index);
      await advance(100);
    }
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain failed')).length, failures.length);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain recovered')).length, 1);
    assert.deepEqual(reactions.map(([id]) => id).sort(), ['120', '121']);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a corrupt reply-ready row is reported once and later acknowledgments still drain', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { watcher, lines, reactions, write, advance } = startWatcher(t, state);
  try {
    await advance(50);
    replyReady(state, '130');
    state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run('130');
    acknowledged(state, '131');
    for (let index = 0; index < 600; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, [['131', '👀']]);
    const reports = lines.filter(line => line.includes('130'));
    assert.equal(reports.length, 1, lines.join('\n'));
    assert.match(reports[0], /attachments are invalid/);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain failed')).length, 0, lines.join('\n'));
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a database failure during a drain, its last read included, leaves the watcher running and retrying', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const prepare = state.db.prepare.bind(state.db);
  let failing = false;
  state.db.prepare = sql => {
    if (failing) throw new Error('database disk image is malformed');
    return prepare(sql);
  };
  const { watcher, lines, reactions, notify, advance } = startWatcher(t, state);
  try {
    await advance(50);
    acknowledged(state, '170');
    failing = true;
    notify();
    await advance(50);
    assert.deepEqual(unhandled, []);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain failed')).length, 1, lines.join('\n'));
    failing = false;
    await advance(1000);
    assert.deepEqual(reactions, [['170', '👀']]);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain recovered')).length, 1, lines.join('\n'));
    assert.deepEqual(unhandled, []);
  } finally {
    failing = false;
    await watcher.stop();
    state.close();
  }
});

test('simulated: a database failure after a resume wake is logged instead of left as an unhandled rejection', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const prepare = state.db.prepare.bind(state.db);
  let failing = false;
  state.db.prepare = sql => {
    if (failing) throw new Error('database disk image is malformed');
    return prepare(sql);
  };
  const lines = [];
  const callbacks = [];
  const watcher = watchAcknowledgments({
    state,
    send: async () => {},
    onAcknowledged: () => { failing = true; },
    logger: line => lines.push(line),
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  try {
    t.mock.timers.tick(50);
    await new Promise(resolve => setImmediate(resolve));
    acknowledged(state, '175');
    callbacks[0]('change', path.basename(state.dbPath));
    t.mock.timers.tick(50);
    for (let turn = 0; turn < 3; turn += 1) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment resume failed')).length, 1, lines.join('\n'));
  } finally {
    failing = false;
    await watcher.stop();
    state.close();
  }
});

test('simulated: reply-ready rows that fail on every read are each reported once and later acknowledgments still drain', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { watcher, lines, reactions, write, advance } = startWatcher(t, state);
  try {
    await advance(50);
    replyReady(state, '150');
    state.db.prepare('UPDATE messages SET content=? WHERE discord_id=?').run('discord-tether:agent:v1:150', '150');
    state.receipt('150', 'agent-message', { packet: { kind: 'request', target: { channelId: 'channel-codex' } } });
    state.receipt('150', 'legacy-agent-request-route', {
      threadId: 'thread-150', parentChannelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, generation: 2
    });
    replyReady(state, '152');
    state.receipt('152', 'interaction-origin', { source: 'decision-component' });
    acknowledged(state, '151');
    for (let index = 0; index < 600; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, [['151', '👀']]);
    for (const [id, reason] of [['150', /legacy agent request route receipt is malformed/], ['152', /decision interaction origin is invalid/]]) {
      const reports = lines.filter(line => line.includes(`message ${id}:`));
      assert.equal(reports.length, 1, lines.join('\n'));
      assert.match(reports[0], reason);
    }
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain failed')).length, 0, lines.join('\n'));
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a backed-off drain arms one timer for the backoff instead of waking every 50 ms', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const readMessage = state.getMessage.bind(state);
  let failing = false;
  state.getMessage = id => {
    if (failing && id === '160') throw new Error('database is locked');
    return readMessage(id);
  };
  const mockedSetTimeout = globalThis.setTimeout;
  let armed = 0;
  globalThis.setTimeout = (...args) => {
    armed += 1;
    return mockedSetTimeout(...args);
  };
  const { watcher, lines, write, advance } = startWatcher(t, state);
  try {
    await advance(50);
    replyReady(state, '160');
    failing = true;
    write(0);
    await advance(50);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain failed')).length, 1, lines.join('\n'));
    armed = 0;
    for (let index = 1; index < 10; index += 1) {
      write(index);
      await advance(100);
    }
    assert.equal(armed, 0, `${armed} timers armed inside a 1 s backoff`);
  } finally {
    globalThis.setTimeout = mockedSetTimeout;
    await watcher.stop();
    state.close();
  }
});

test('simulated: a write during a slow failing delivery does not pull the next drain ahead of the backoff', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const lines = [];
  const callbacks = [];
  const watcher = watchAcknowledgments({
    state,
    send: async () => {},
    deliver: async () => {
      await new Promise(resolve => setTimeout(resolve, 260));
      throw new Error('database or disk is full');
    },
    logger: line => lines.push(line),
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await advance(50);
    for (let index = 0; index < 600; index += 1) {
      acknowledged(state, String(1000 + index));
      callbacks[0]('change', path.basename(state.dbPath));
      for (let step = 0; step < 10; step += 1) await advance(10);
    }
    const failures = lines.filter(line => line.startsWith('native acknowledgment drain failed'));
    // Each write lands while a 260 ms delivery is still failing. 60 s of 1 s doubling backoff allows 6 attempts.
    assert.ok(failures.length >= 2 && failures.length <= 6, `${failures.length} failure lines in 60 s`);
  } finally {
    const stopping = watcher.stop();
    await advance(1000);
    await stopping;
    state.close();
  }
});

test('simulated: a transient read failure keeps the receipt cursor so the acknowledgment is not skipped', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const readMessage = state.getMessage.bind(state);
  let failures = 0;
  state.getMessage = id => {
    if (id === '140' && failures > 0) {
      failures -= 1;
      throw new Error('database is locked');
    }
    return readMessage(id);
  };
  const resumed = [];
  const lines = [];
  const callbacks = [];
  const watcher = watchAcknowledgments({
    state,
    send: async () => {},
    onAcknowledged: id => { resumed.push(id); },
    logger: line => lines.push(line),
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await advance(50);
    acknowledged(state, '140');
    callbacks[0]('change', path.basename(state.dbPath));
    await advance(100);
    resumed.length = 0;
    state.recordNativeReply({ provider: 'codex', messageId: '140', nativeId: CODEX_ID, generation: 1, text: 'reply 140' });
    failures = 1;
    callbacks[0]('change', path.basename(state.dbPath));
    for (let index = 0; index < 30; index += 1) await advance(100);
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain failed')).length, 1, lines.join('\n'));
    assert.equal(lines.filter(line => line.startsWith('native acknowledgment drain recovered')).length, 1, lines.join('\n'));
    assert.deepEqual(resumed, ['140']);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a delivery that fails for one message leaves it and the rest of its batch to the next drain', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { watcher, reactions, write, advance } = startWatcher(t, state, { wrapDelivery: failingFor('160', 1) });
  try {
    await advance(50);
    acknowledged(state, '160');
    acknowledged(state, '161');
    for (let index = 0; index < 1200; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, [['161', '👀'], ['160', '👀']]);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: the recovered line waits until every message the failure held back is delivered', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { watcher, events, write, advance } = startWatcher(t, state, { wrapDelivery: failingFor('162', 3) });
  try {
    await advance(50);
    acknowledged(state, '162');
    acknowledged(state, '163');
    for (let index = 0; index < 300; index += 1) {
      write(index);
      await advance(100);
    }
    const drainEvents = events.filter(event => !event.startsWith('native acknowledgment drain failed'));
    assert.deepEqual(drainEvents, ['reaction 163', 'reaction 162', 'native acknowledgment drain recovered after 3 failed attempts']);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a busy database is retried until the reaction is sent and only a corrupt row or a stale owner is recorded stale', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const readMessage = state.getMessage.bind(state);
  let locked = false;
  state.getMessage = id => {
    if (locked && id === '165') throw new Error('database is locked');
    return readMessage(id);
  };
  const { watcher, reactions, write, advance } = startWatcher(t, state);
  try {
    await advance(50);
    acknowledged(state, '166');
    state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run('166');
    acknowledged(state, '167');
    state.db.prepare('UPDATE messages SET generation=2 WHERE discord_id=?').run('167');
    acknowledged(state, '165');
    locked = true;
    for (let index = 0; index < 100; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, []);
    assert.deepEqual(outcomes(state, '165'), []);

    locked = false;
    for (let index = 0; index < 700; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, [['165', '👀']]);
    assert.deepEqual(outcomes(state, '165'), ['sent']);
    assert.deepEqual(outcomes(state, '166'), ['stale']);
    assert.deepEqual(outcomes(state, '167'), ['stale']);
  } finally {
    locked = false;
    await watcher.stop();
    state.close();
  }
});

test('simulated: a receipt written during a drain with no file event is picked up by the next drain', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const acknowledgeDuring = deliver => async id => {
    await deliver(id);
    if (id === '180') acknowledged(state, '181');
  };
  const { watcher, reactions, notify, advance } = startWatcher(t, state, { wrapDelivery: acknowledgeDuring });
  try {
    await advance(50);
    acknowledged(state, '180');
    notify();
    for (let index = 0; index < 20; index += 1) await advance(100);
    assert.deepEqual(reactions, [['180', '👀'], ['181', '👀']]);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a message whose delivery always fails does not hold back later acknowledgments', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { watcher, reactions, write, advance } = startWatcher(t, state, { wrapDelivery: failingFor('190', Infinity) });
  try {
    await advance(50);
    acknowledged(state, '190');
    acknowledged(state, '191');
    for (let index = 0; index < 50; index += 1) {
      write(index);
      await advance(100);
    }
    acknowledged(state, '192');
    for (let index = 0; index < 1200; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, [['191', '👀'], ['192', '👀']]);
  } finally {
    await watcher.stop();
    state.close();
  }
});

test('simulated: a message held back by a failure is retried before one that always fails and has a retry due', async t => {
  const { dir, state } = fixture();
  state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { watcher, reactions, write, advance } = startWatcher(t, state, { wrapDelivery: failingFor('170', Infinity) });
  try {
    await advance(50);
    acknowledged(state, '170');
    state.transaction(() => state.receipt('170', 'native-ack-reaction', { outcome: 'unknown', attempt: 1, retryAt: Date.now() }));
    acknowledged(state, '171');
    for (let index = 0; index < 1200; index += 1) {
      write(index);
      await advance(100);
    }
    assert.deepEqual(reactions, [['171', '👀']]);
  } finally {
    await watcher.stop();
    state.close();
  }
});
