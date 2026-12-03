'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { StateCorruptError } = require('../src/state');
const { CODEX_ID, fixture } = require('./surface-fixtures');

const SRC = path.resolve(__dirname, '..', 'src');
// Every owner getMessage reads a row through. null means every function in the file.
const READ_PATH = [
  ['state/message-read.js', null],
  ['state/legacy-agent-request-route.js', null],
  ['state/interaction/origin.ts', null],
  ['state/interaction.ts', ['decisionResult']],
  ['state/reply-lifecycle.js', ['listReplyParts']],
  ['state.js', ['rowReplyPart']]
];
const GET_MESSAGE_CALLEES = ['decisionResult', 'frozenRoute', 'get', 'getAgentMessage', 'getWatcherNotice',
  'hydrateReplyContext', 'listReplyParts', 'prepare', 'rowMessage', 'startsWith'];

function ownerName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) return current.name.getText();
    if ((ts.isPropertyAssignment(current) || ts.isVariableDeclaration(current)) && current.initializer &&
      (ts.isFunctionExpression(current.initializer) || ts.isArrowFunction(current.initializer))) return current.name.getText();
  }
  return null;
}

function classified(statement) {
  for (let node = statement; node.parent; node = node.parent) {
    if (ts.isTryStatement(node.parent) && node.parent.tryBlock === node && node.parent.catchClause) return true;
  }
  const thrown = statement.expression;
  if (!thrown || !ts.isNewExpression(thrown)) return false;
  const name = ts.isPropertyAccessExpression(thrown.expression) ? thrown.expression.name.text : thrown.expression.getText();
  return name === 'StateCorruptError';
}

function unclassifiedThrows(relative, text, owners) {
  const source = ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = node => {
    if (ts.isThrowStatement(node) && (!owners || owners.includes(ownerName(node))) && !classified(node)) {
      found.push(`${relative}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function getMessageCallees(text) {
  const source = ts.createSourceFile('message-read.js', text, ts.ScriptTarget.Latest, true);
  const names = new Set();
  const visit = node => {
    if (ts.isCallExpression(node) && ownerName(node) === 'getMessage') {
      const callee = node.expression;
      names.add(ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...names].sort();
}

function readyMessage(state, id) {
  state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: 'channel-codex', authorId: 'operator-1', isBot: false, content: id });
  state.claimDispatch(id);
  state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: CODEX_ID, generation: 1, text: `reply ${id}` });
}

function agentRequest(state, id, route, packet = { kind: 'request', target: { channelId: 'channel-codex' } }) {
  state.db.prepare('UPDATE messages SET content=? WHERE discord_id=?').run(`discord-tether:agent:v1:${id}`, id);
  state.receipt(id, 'agent-message', { packet });
  state.receipt(id, 'legacy-agent-request-route', route);
}

const goodRoute = { threadId: 'thread-1', parentChannelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, generation: 1 };
const UNREADABLE = [
  ['attachments that are not JSON', /message attachments are invalid/,
    (state, id) => state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run(id)],
  ['a legacy route receipt for another generation', /legacy agent request route receipt is malformed/,
    (state, id) => agentRequest(state, id, { ...goodRoute, generation: 2 })],
  ['a legacy route receipt on a message that is not a parent request', /legacy agent request route receipt is malformed/,
    (state, id) => agentRequest(state, id, goodRoute, { kind: 'result' })],
  ['a legacy route receipt on a request packet with no target', /agent request packet has no target/,
    (state, id) => agentRequest(state, id, goodRoute, { kind: 'request' })],
  ['a decision origin with a missing field', /decision interaction origin is invalid/,
    (state, id) => state.receipt(id, 'interaction-origin', { source: 'decision-component' })]
];

for (const [label, reason, corrupt] of UNREADABLE) {
  test(`getMessage reports ${label} as a corrupt row`, () => {
    const { dir, state } = fixture();
    try {
      state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
      readyMessage(state, '200');
      corrupt(state, '200');
      assert.throws(() => state.getMessage('200'), error => error instanceof StateCorruptError && reason.test(error.message));
    } finally {
      state.close();
    }
  });
}

test('getMessage leaves a database failure unclassified so callers retry it', () => {
  const { dir, state } = fixture();
  try {
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    readyMessage(state, '201');
    const prepare = state.db.prepare.bind(state.db);
    state.db.prepare = sql => {
      if (sql.includes('FROM receipts')) throw new Error('database is locked');
      return prepare(sql);
    };
    assert.throws(() => state.getMessage('201'), error => !(error instanceof StateCorruptError) && /database is locked/.test(error.message));
    state.db.prepare = prepare;
  } finally {
    state.close();
  }
});

test('every throw on the getMessage read path classifies the row as corrupt', () => {
  const texts = new Map(READ_PATH.map(([relative]) => [relative, fs.readFileSync(path.join(SRC, relative), 'utf8')]));
  const all = () => READ_PATH.flatMap(([relative, owners]) => unclassifiedThrows(relative, texts.get(relative), owners));
  assert.deepEqual(all(), []);
  assert.deepEqual(getMessageCallees(texts.get('state/message-read.js')), GET_MESSAGE_CALLEES,
    'getMessage reads through a new owner: add it to READ_PATH');

  const route = texts.get('state/legacy-agent-request-route.js');
  const mutated = route.replace('  return detail.threadId;', "  if (!detail.threadId.trim()) throw new Error('route is blank');\n  return detail.threadId;");
  assert.notEqual(mutated, route);
  texts.set('state/legacy-agent-request-route.js', mutated);
  const line = mutated.split('\n').findIndex(text => text.includes('route is blank')) + 1;
  assert.deepEqual(all(), [`state/legacy-agent-request-route.js:${line}`]);
  texts.set('state/legacy-agent-request-route.js', route);

  const read = texts.get('state/message-read.js');
  const widened = read.replace('    return message;\n  },', '    checkRow(message);\n    return message;\n  },');
  assert.notEqual(widened, read);
  assert.notDeepEqual(getMessageCallees(widened), GET_MESSAGE_CALLEES);
});
