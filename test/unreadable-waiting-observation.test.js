'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { REACTION, recordNativeAcknowledgment } = require('../src/acknowledgment');
const { DiscordGateway } = require('../src/discord');
const { CodexProvider } = require('../src/native');
const { MESSAGE_SET_ASIDE, listSetAsideMessages } = require('../src/state/unreadable-message');
const { idleGatewayOptions } = require('./helpers/idle-gateway-client');
const { EPOCH, channelId, nativeId, createIdleStore } = require('./helpers/idle-gateway-store');

const messages = Array.from({ length: 10 }, (_, index) => ({
  id: String(2000 + index), session: index % 3
}));
const damaged = messages[0];
const needsNativeAck = id => ['2007', '2008', '2009'].includes(id);
const flush = () => new Promise(resolve => setImmediate(resolve));

async function observeWaiting(t, damageAt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-760-waiting-'));
  const { state, secretFile } = createIdleStore(dir, { scale: 0, history: false });
  const now = () => Date.now() - EPOCH;
  const replies = {};
  const acknowledgments = {};
  const recordTime = (events, id) => (events[id] ??= []).push(now());
  const files = [0, 1, 2].map(session => path.join(dir, `rollout-${nativeId(session)}.jsonl`));
  for (const file of files) fs.writeFileSync(file, '');

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: EPOCH });
  let storeChanged;
  t.mock.method(fs, 'watch', (_dir, listener) => {
    const watcher = new EventEmitter();
    watcher.close = () => {};
    storeChanged = () => listener('change', path.basename(state.dbPath));
    return watcher;
  });
  const unexpected = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const id = String(url).match(/\/messages\/(\d+)\/reactions\//)?.[1];
    if (request.method === 'PUT' && id) {
      if (decodeURIComponent(url).includes(REACTION.ACKNOWLEDGED)) recordTime(acknowledgments, id);
      return new Response(null, { status: 204 });
    }
    unexpected.push(String(url));
    throw new Error('unexpected fixture request');
  });
  const { channel, options } = idleGatewayOptions({
    state, send: (_id, payload) => recordTime(replies, payload.content)
  });
  const provider = new CodexProvider({ root: dir, run: async () => assert.fail('unexpected native process') });
  const started = [];
  const observe = provider.observe.bind(provider);
  t.mock.method(provider, 'observe', (message, ...args) => {
    started.push(message.id);
    return observe(message, ...args);
  });
  options.providers = { codex: provider };
  const gateway = new DiscordGateway(options);
  try {
    await gateway.start(secretFile);
    const insert = state.db.prepare(`INSERT INTO messages
      (discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, provider, native_id,
       workspace, generation, state, created_at, updated_at, observer_cursor)
      VALUES (?, 'guild', ?, ?, 'operator', 'Waiting message', 'codex', ?, ?, 1, 'submitted', ?, ?, ?)`);
    for (const { id, session } of messages) {
      const channel = channelId(session);
      const timestamp = new Date().toISOString();
      insert.run(id, channel, channel, nativeId(session), dir, timestamp, timestamp,
        JSON.stringify({ file: files[session], offset: 0, since: EPOCH, tail: '' }));
      // Existing native acknowledgments let all ten observers wait concurrently.
      if (!needsNativeAck(id)) {
        recordNativeAcknowledgment(state, { provider: 'codex', messageId: id, nativeId: nativeId(session), generation: 1 });
      }
    }
    for (const { id, session } of messages) {
      await gateway.consumer.resumeSubmitted({ ...state.getMessage(id), channel: channel(channelId(session)) },
        undefined, { continueUntilFinal: true });
    }
    await flush();
    assert.deepEqual(started.toSorted(), messages.map(({ id }) => id));

    const batchSizes = [];
    const prepare = state.db.prepare.bind(state.db);
    t.mock.method(state.db, 'prepare', sql => {
      const statement = prepare(sql);
      if (sql.startsWith('WITH stamp AS')) {
        const all = statement.all.bind(statement);
        statement.all = (...args) => {
          batchSizes.push([now(), JSON.parse(args[2]).length]);
          return all(...args);
        };
      }
      return statement;
    });
    const advance = async at => {
      t.mock.timers.tick(at - now());
      await flush();
      await flush();
    };
    const damage = () => state.db.prepare('UPDATE messages SET attachments=? WHERE discord_id=?').run('{', damaged.id);
    await advance(249);
    if (damageAt === 'before first batch') damage();
    await advance(250);
    await advance(375);
    if (damageAt === 'between batches') damage();
    await advance(499);
    for (const { id, session } of messages) {
      fs.appendFileSync(files[session], JSON.stringify({
        timestamp: new Date().toISOString(), type: 'response_item',
        payload: { type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text: `[[discord-surface:${id}]]\n${id}` }] }
      }) + '\n');
    }
    if (damageAt === 'as its answer arrives') damage();
    await advance(500);
    const setAside = listSetAsideMessages(state);
    storeChanged();
    await advance(549);
    assert.ok(!Object.keys(acknowledgments).some(needsNativeAck));
    await advance(550);
    assert.deepEqual(unexpected, []);
    const status = state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get(damaged.id).state;
    const reoffered = damageAt && await gateway.consumer.resumeSubmitted(damaged, undefined, { continueUntilFinal: true });
    t.diagnostic(JSON.stringify({ batchSizes, replies, acknowledgments, status, setAside: setAside.map(record => record.messageId) }));
    return { replies, acknowledgments, status, setAside, reoffered, afterReoffer: listSetAsideMessages(state) };
  } finally {
    await gateway.stop();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('one unreadable waiting row leaves other replies and acknowledgments on schedule', async t => {
  let control;
  await t.test('undamaged control', async t => {
    control = await observeWaiting(t);
    assert.deepEqual(control.replies, Object.fromEntries(messages.map(({ id }) => [id, [500]])));
    assert.deepEqual(control.acknowledgments, Object.fromEntries(messages.map(({ id }) => [id, [needsNativeAck(id) ? 550 : 249]])));
    assert.deepEqual(control.setAside, []);
  });
  for (const phase of ['before first batch', 'between batches', 'as its answer arrives']) {
    await t.test(phase, async t => {
      const result = await observeWaiting(t, phase);
      assert.ok(control);
      const replies = { ...control.replies };
      delete replies[damaged.id];
      assert.deepEqual(result.replies, replies);
      assert.deepEqual(result.acknowledgments, control.acknowledgments);
      assert.equal(result.status, 'submitted');
      assert.equal(result.reoffered.status, MESSAGE_SET_ASIDE);
      assert.deepEqual(result.afterReoffer.map(record => [record.messageId, record.channelId]), [[damaged.id, channelId(damaged.session)]]);
      assert.match(result.afterReoffer[0].reason, /message attachments are invalid/);
      assert.deepEqual(result.setAside, result.afterReoffer, 'observation must record the damaged row before a reoffer does');
    });
  }
});
