const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { recordNativeAcknowledgment, watchAcknowledgments } = require('../src/acknowledgment');
const { CODEX_ID, fixture } = require('./surface-fixtures');

function startWatcher(t, state) {
  const lines = [];
  const reactions = [];
  const callbacks = [];
  const watcher = watchAcknowledgments({
    state,
    send: async (message, reaction) => reactions.push([message.id, reaction]),
    logger: line => lines.push(line),
    watchFactory: (_directory, callback) => {
      callbacks.push(callback);
      return { on() {}, close() {} };
    }
  });
  const write = id => {
    state.receipt(null, 'unrelated-test', { id });
    callbacks[0]('change', path.basename(state.dbPath));
  };
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { watcher, lines, reactions, write, advance };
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
