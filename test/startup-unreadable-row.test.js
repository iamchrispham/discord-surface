'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { operatorMessage } = require('./helpers/intake-recovery-scenarios');
const { fixture: stateFixture, CODEX_ID } = require('./surface-fixtures');
const { heldParentRequestIds } = require('../src/state/legacy-agent-request-route');

const SRC = path.resolve(__dirname, '..', 'src');
const OWNER = path.join('state', 'message-read.js');

// Rows the decoder refuses with StateCorruptError, each returning the id status names it by. No writer produces them.
const CORRUPTIONS = {
  'a blob in error': (state, id) => {
    state.db.prepare("UPDATE messages SET error=X'00' WHERE discord_id=?").run(id);
    return id;
  },
  'attachments that are not JSON': (state, id) => {
    state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run(id);
    return id;
  },
  'an integer past the safe range': (state, id) => {
    state.db.prepare('UPDATE messages SET generation=9007199254740993 WHERE discord_id=?').run(id);
    return id;
  },
  'an agent request with no target': (state, id) => {
    state.db.prepare('UPDATE messages SET content=? WHERE discord_id=?').run(`discord-tether:agent:v1:${id}`, id);
    state.receipt(id, 'agent-message', { packet: { kind: 'request' } });
    return id;
  },
  'no id': (state, id) => {
    // The store's foreign key check refuses to open over a receipt or reply part that names a missing message.
    state.db.prepare('DELETE FROM receipts WHERE discord_id=?').run(id);
    state.db.prepare('DELETE FROM reply_parts WHERE discord_id=?').run(id);
    state.db.prepare('UPDATE messages SET discord_id=NULL WHERE discord_id=?').run(id);
    return null;
  }
};

function holdReplying(state, id) {
  state.claimDispatch(id);
  state.markSubmitted(id);
  const { nativeId, generation } = state.getMessage(id);
  state.recordNativeReply({ provider: 'codex', messageId: id, nativeId, generation, text: 'fixture reply' });
  state.beginReply(id);
}

const replyUnknownReceipts = (state, id) => state.db
  .prepare("SELECT COUNT(*) AS count FROM receipts WHERE kind='reply-unknown-after-restart' AND discord_id IS ?").get(id).count;
// The state the unreadable message is in when the Gateway stops, and whether restart recovery reads that state.
const STATES = {
  accepted: [true, () => {}],
  dispatching: [true, (state, id) => state.claimDispatch(id)],
  replying: [true, holdReplying],
  // Only the drain reads it, for the failure notice it still owes.
  dispatch_failed: [false, (state, id) => {
    state.claimDispatch(id);
    state.markDispatchFailed(id, new Error('fixture dispatch failure'));
  }]
};

// The same calls in the same order as the Gateway's own start.
async function startGateway(f) {
  const restart = f.state.recoverAfterRestart();
  await f.gateway.start(f.secret);
  await f.gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await f.gateway.consumer.waitForNativeWork();
  return restart;
}

for (const [label, corrupt] of Object.entries(CORRUPTIONS)) {
  for (const [held, [restartReads, hold]] of Object.entries(STATES)) {
    test(`startup sets aside a ${held} message with ${label} and recovers every other message`, { timeout: 8000 }, async t => {
      const f = fixture(t);
      for (const id of ['201', '202', '203']) {
        assert.equal(f.state.acceptDiscordMessage(operatorMessage(f, id, '1000')).accepted, true);
      }
      hold(f.state, '202');
      const rowid = f.state.getMessageRowId('202');
      const listedId = corrupt(f.state, '202');
      const stored = () => ({
        row: f.state.db.prepare('SELECT * FROM messages WHERE rowid=?', { readBigInts: true }).get(rowid),
        parts: f.state.db.prepare('SELECT * FROM reply_parts WHERE discord_id IS ? ORDER BY part_index', { readBigInts: true }).all(listedId)
      });
      const before = stored();
      assert.equal(before.row.state, held);
      // Startup reads the channel's history, and the binding comes up ready only when every stored message is in it.
      f.history.set('1000', ['203', listedId, '201'].filter(Boolean).map(id => f.message(id, '1000')));
      await f.reopen();
      f.enableDelivery();

      const restart = await startGateway(f);

      assert.deepEqual(f.dispatched.map(message => message.id).sort(), ['201', '203']);
      assert.equal(f.state.getMessage('201').state, 'replied');
      assert.equal(f.state.getMessage('203').state, 'replied');
      assert.deepEqual(stored(), before, 'the unreadable row and its reply parts are left as they were');
      assert.equal(replyUnknownReceipts(f.state, listedId), 0);
      assert.deepEqual(restart.unreadable?.map(row => row.messageId), restartReads ? [listedId] : undefined);
      const listed = f.state.statusHistory().window.unreadable || [];
      assert.deepEqual(listed.filter(row => row.messageId === listedId).map(row => row.read), ['message']);
    });
  }
}

test('startup marks a readable replying message reply_unknown beside one with no id', async t => {
  const f = fixture(t);
  for (const id of ['201', '202']) {
    assert.equal(f.state.acceptDiscordMessage(operatorMessage(f, id, '1000')).accepted, true);
    holdReplying(f.state, id);
  }
  CORRUPTIONS['no id'](f.state, '202');
  await f.reopen();

  const restart = f.state.recoverAfterRestart();

  const message = f.state.getMessage('201');
  assert.equal(message.state, 'reply_unknown');
  assert.equal(message.error, 'process stopped during reply delivery');
  assert.deepEqual(message.replyParts.map(part => part.state), ['unknown']);
  assert.equal(replyUnknownReceipts(f.state, '201'), 1);
  assert.equal(replyUnknownReceipts(f.state, null), 0);
  assert.equal(restart.replying, 2);
  assert.deepEqual(restart.unreadable.map(row => row.messageId), [null]);
});

test('legacy parent reconciliation lists every held request beside an unreadable message', () => {
  const { dir, state } = stateFixture();
  try {
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    for (const id of ['201', '202', '203']) {
      state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
    }
    for (const id of ['201', '203']) {
      state.db.prepare('UPDATE messages SET content=? WHERE discord_id=?').run(`discord-tether:agent:v1:${id}`, id);
      state.receipt(id, 'agent-message', { packet: { kind: 'request', target: { channelId: 'channel-codex' } } });
    }
    state.db.prepare("UPDATE messages SET error=X'00' WHERE discord_id=?").run('202');
    assert.deepEqual(heldParentRequestIds(state, ['channel-codex']), ['201', '203']);
  } finally {
    state.close();
  }
});

test('legacy parent reconciliation sets aside a held request with no target and status lists it', () => {
  const { dir, state } = stateFixture();
  try {
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    for (const id of ['201', '202', '203']) {
      state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
      state.db.prepare('UPDATE messages SET content=? WHERE discord_id=?').run(`discord-tether:agent:v1:${id}`, id);
      const target = id === '202' ? {} : { target: { channelId: 'channel-codex' } };
      state.receipt(id, 'agent-message', { packet: { kind: 'request', ...target } });
    }
    assert.deepEqual(heldParentRequestIds(state, ['channel-codex']), ['201', '203']);
    assert.deepEqual(state.statusHistory().window.unreadable,
      [{ read: 'message', messageId: '202', error: 'agent request packet has no target' }]);
  } finally {
    state.close();
  }
});

test('recovery still fails on a database error, which a retry can clear', () => {
  const { dir, state } = stateFixture();
  try {
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    state.acceptDiscordMessage({ id: '201', guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: '201' });
    const prepare = state.db.prepare.bind(state.db);
    state.db.prepare = sql => {
      if (sql.startsWith('SELECT * FROM messages WHERE discord_id=?')) throw new Error('database is locked');
      return prepare(sql);
    };
    assert.throws(() => state.recoverAfterRestart(), /database is locked/);
    state.db.prepare = prepare;
    assert.deepEqual(state.recoverAfterRestart().candidates, ['201']);
  } finally {
    state.close();
  }
});

// A getMessage call in a .map or .flatMap callback turns a list of rows into messages. Outside the owner it must catch per row.
function listDecodes(relative, text) {
  const source = ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'getMessage') {
      for (let current = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
        if (ts.isTryStatement(current.parent) && current.parent.tryBlock === current && current.parent.catchClause) break;
        const callback = (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isCallExpression(current.parent) &&
          ts.isPropertyAccessExpression(current.parent.expression) && ['map', 'flatMap'].includes(current.parent.expression.name.text);
        if (callback) {
          found.push(`${relative}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
          break;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(js|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path.relative(SRC, full)] : [];
  });
}

test('every list read of message rows goes through the owner that sets an unreadable row aside', () => {
  const texts = new Map(sourceFiles(SRC).map(relative => [relative, fs.readFileSync(path.join(SRC, relative), 'utf8')]));
  const decodes = () => [...texts].filter(([relative]) => relative !== OWNER).flatMap(([relative, text]) => listDecodes(relative, text));
  assert.ok(texts.has(OWNER));
  assert.deepEqual(decodes(), []);
  const transport = path.join('state', 'transport-receipts.js');
  const mutated = texts.get(transport).replace('return this.readMessages(this.listOwedFailureNoticeIds(options), unreadable);',
    'return this.listOwedFailureNoticeIds(options).map(id => this.getMessage(id));');
  assert.notEqual(mutated, texts.get(transport));
  texts.set(transport, mutated);
  assert.deepEqual(decodes().map(site => site.split(':')[0]), [transport]);
});
