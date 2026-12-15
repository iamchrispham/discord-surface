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
  ['state/transport-receipts.js', ['selectRow']],
  ['state/legacy-agent-request-route.js', null],
  ['state/interaction/origin.ts', null],
  ['state/interaction.ts', ['decisionResult']],
  ['state/reply-lifecycle.js', ['listReplyParts']],
  ['state.js', ['rowReplyPart']]
];
const GET_MESSAGE_CALLEES = ['decisionResult', 'frozenRoute', 'get', 'getAgentMessage', 'getWatcherNotice',
  'hydrateReplyContext', 'listReplyParts', 'prepare', 'rowMessage', 'selectRow', 'startsWith'];

function ownerName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) return current.name.getText();
    if ((ts.isPropertyAssignment(current) || ts.isVariableDeclaration(current)) && current.initializer &&
      (ts.isFunctionExpression(current.initializer) || ts.isArrowFunction(current.initializer))) return current.name.getText();
  }
  return null;
}

// A rethrow of the error its catch clause caught adds no error of its own.
function caughtName(statement) {
  for (let node = statement.parent; node; node = node.parent) {
    if (ts.isCatchClause(node)) return node.variableDeclaration?.name.getText() ?? null;
    if (ts.isFunctionLike(node)) return null;
  }
  return null;
}

function classified(statement) {
  for (let node = statement; node.parent; node = node.parent) {
    if (ts.isTryStatement(node.parent) && node.parent.tryBlock === node && node.parent.catchClause) return true;
  }
  const thrown = statement.expression;
  if (thrown && ts.isIdentifier(thrown) && thrown.text === caughtName(statement)) return true;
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

function insideCatchingTry(node) {
  for (let current = node; current.parent; current = current.parent) {
    if (ts.isTryStatement(current.parent) && current.parent.tryBlock === current && current.parent.catchClause) return true;
  }
  return false;
}

function resolveSource(from, specifier, exists) {
  if (!specifier.startsWith('.')) return null;
  const base = path.relative(SRC, path.resolve(SRC, path.dirname(from), specifier));
  if (base.startsWith('..')) return null;
  return ['', '.ts', '.js'].map(extension => base + extension).find(exists) || null;
}

function unwrap(node) {
  while (node && (ts.isAsExpression(node) || ts.isParenthesizedExpression(node))) node = node.expression;
  return node;
}

// Maps each name a file imports from another src file to [file, exported name]. '*' is a whole-module binding.
function sourceImports(relative, source, exists) {
  const bindings = new Map();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
      const file = resolveSource(relative, statement.moduleSpecifier.text, exists);
      const named = statement.importClause?.namedBindings;
      if (!file || !named) continue;
      if (ts.isNamespaceImport(named)) bindings.set(named.name.text, [file, '*']);
      else for (const element of named.elements) bindings.set(element.name.text, [file, (element.propertyName || element.name).text]);
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const call = unwrap(declaration.initializer);
      if (!call || !ts.isCallExpression(call) || call.expression.getText() !== 'require' || !ts.isStringLiteral(call.arguments[0])) continue;
      const file = resolveSource(relative, call.arguments[0].text, exists);
      if (!file) continue;
      if (ts.isIdentifier(declaration.name)) bindings.set(declaration.name.text, [file, '*']);
      else for (const element of declaration.name.elements) bindings.set(element.name.text, [file, (element.propertyName || element.name).getText()]);
    }
  }
  return bindings;
}

// The argument a call to factory passes under key: undefined when source never calls factory with an object, null when key is absent.
function factoryArgument(source, factory, key) {
  let argument;
  const visit = node => {
    if (argument === undefined && ts.isCallExpression(node) && node.expression.getText().split('.').pop() === factory &&
      node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      const property = node.arguments[0].properties.find(candidate => candidate.name?.getText() === key);
      argument = null;
      if (property) argument = ts.isShorthandPropertyAssignment(property) ? property.name : property.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return argument;
}

// Every function a READ_PATH owner reaches through calls into its own file or another src file, scanned like an owner.
function reachedThrows(read, exists) {
  const parsed = new Map();
  const parse = relative => {
    if (!parsed.has(relative)) {
      const source = ts.createSourceFile(relative, read(relative), ts.ScriptTarget.Latest, true);
      const local = new Set();
      const visit = node => {
        if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) local.add(node.name.getText());
        if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) && node.initializer &&
          (ts.isFunctionExpression(node.initializer) || ts.isArrowFunction(node.initializer))) local.add(node.name.getText());
        ts.forEachChild(node, visit);
      };
      visit(source);
      parsed.set(relative, { source, local, imports: sourceImports(relative, source, exists) });
    }
    return parsed.get(relative);
  };
  const moduleTarget = (file, identifier) => {
    const { local, imports } = parse(file);
    if (local.has(identifier)) return [file, identifier];
    return imports.get(identifier) || null;
  };
  // A factory parameter resolves through what a READ_PATH caller passes, as state.js hands deserializeReplyContext to message-read.js.
  // Returns a target, a string naming why it cannot resolve, or null when the name is no factory parameter.
  const injectedTarget = (node, identifier) => {
    for (let current = node.parent; current; current = current.parent) {
      if (!ts.isFunctionLike(current)) continue;
      const element = current.parameters.flatMap(parameter => ts.isObjectBindingPattern(parameter.name) ? parameter.name.elements : [])
        .find(candidate => candidate.name.getText() === identifier);
      if (!element) continue;
      const factory = current.name?.getText() || 'an anonymous function';
      const key = (element.propertyName || element.name).getText();
      for (const [caller] of READ_PATH) {
        const argument = factoryArgument(parse(caller).source, factory, key);
        if (argument === undefined) continue;
        const target = argument && ts.isIdentifier(argument) ? moduleTarget(caller, argument.text) : null;
        return target || `${caller}: ${key} passed to ${factory} is not a function or import`;
      }
      return `${node.getSourceFile().fileName}: ${identifier} is a parameter of ${factory} that no READ_PATH caller passes`;
    }
    return null;
  };
  const queue = READ_PATH.flatMap(([file, owners]) => (owners || [...parse(file).local]).map(name => [file, name]));
  const seen = new Set();
  const found = [];
  while (queue.length) {
    const [file, name] = queue.shift();
    if (seen.has(`${file}#${name}`)) continue;
    seen.add(`${file}#${name}`);
    const { source, local } = parse(file);
    if (!local.has(name)) {
      found.push(`${file}: ${name} is not defined here, point READ_PATH at its owner`);
      continue;
    }
    found.push(...unclassifiedThrows(file, source.getFullText(), [name]));
    const visit = node => {
      if (ts.isCallExpression(node) && ownerName(node) === name && !insideCatchingTry(node)) {
        const callee = node.expression;
        const head = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? callee.expression : callee;
        const resolved = ts.isIdentifier(head) ? injectedTarget(node, head.text) ?? moduleTarget(file, head.text) : null;
        if (typeof resolved === 'string' && head === callee) found.push(resolved);
        else if (Array.isArray(resolved) && head === callee && resolved[1] !== '*') queue.push(resolved);
        else if (Array.isArray(resolved) && head !== callee && resolved[1] === '*') queue.push([resolved[0], callee.name.text]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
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
  if (route) state.receipt(id, 'legacy-agent-request-route', route);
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
  ['a request packet with no target and no legacy route receipt', /agent request packet has no target/,
    (state, id) => agentRequest(state, id, null, { kind: 'request' })],
  ['a decision origin with a missing field', /decision interaction origin is invalid/,
    (state, id) => state.receipt(id, 'interaction-origin', { source: 'decision-component' })],
  ['a generation past the safe integer range', /^message holds an integer outside the safe range/,
    (state, id) => state.db.prepare('UPDATE messages SET generation=9007199254740993 WHERE discord_id=?').run(id)],
  ['a reply part index below the safe integer range', /^message holds an integer outside the safe range/,
    (state, id) => state.db.prepare('UPDATE reply_parts SET part_index=-9007199254740993 WHERE discord_id=?').run(id)],
  ['an accepted receipt id past the safe integer range', /^message holds an integer outside the safe range/,
    (state, id) => state.db.prepare("UPDATE receipts SET id=9007199254740993 WHERE discord_id=? AND kind='accepted'").run(id)]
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

// SQLite keeps a blob in a TEXT column, and text, a real or a blob in an INTEGER one.
const WRONG_VALUES = { TEXT: ['CAST(discord_id AS BLOB)'], INTEGER: ["'x'", '2.5', 'CAST(discord_id AS BLOB)'] };

test('getMessage reports every column of the messages schema holding the wrong type as a corrupt row', () => {
  const { dir, state } = fixture();
  try {
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    state.db.exec('PRAGMA foreign_keys = OFF');
    const columns = state.db.prepare("SELECT name, type FROM pragma_table_info('messages')").all();
    let next = 300;
    for (const { name, type } of columns) {
      assert.ok(WRONG_VALUES[type], `messages.${name} is declared ${type}: add its wrong values to WRONG_VALUES`);
      for (const value of WRONG_VALUES[type]) {
        const id = String(next++);
        readyMessage(state, id);
        assert.equal(state.getMessage(id).id, id);
        state.db.prepare(`UPDATE messages SET ${name}=${value} WHERE discord_id=?`).run(id);
        const key = name === 'discord_id' ? Buffer.from(id) : id;
        assert.throws(() => state.getMessage(key), error => error instanceof StateCorruptError && error.message.startsWith(`message ${name} `),
          `${name}=${value}`);
      }
    }
  } finally {
    state.close();
  }
});

test('getMessage leaves a database failure unclassified so callers retry it', () => {
  const { dir, state } = fixture();
  try {
    state.bind({ channelId: 'channel-codex', guildId: 'guild-1', provider: 'codex', nativeId: CODEX_ID, workspace: dir }, { intakeCutoff: '100' });
    readyMessage(state, '201');
    const prepare = state.db.prepare.bind(state.db);
    const databaseError = new Error('database is locked');
    state.db.prepare = sql => {
      if (sql.includes('FROM receipts')) throw databaseError;
      return prepare(sql);
    };
    assert.throws(() => state.getMessage('201'), error => error === databaseError);
    assert.throws(() => state.readFailureNoticeTarget('201'), error => error === databaseError);
    state.db.prepare = prepare;
  } finally {
    state.close();
  }
});

test('every throw on the getMessage read path classifies the row as corrupt', () => {
  const texts = new Map(READ_PATH.map(([relative]) => [relative, fs.readFileSync(path.join(SRC, relative), 'utf8')]));
  const exists = relative => texts.has(relative) || fs.statSync(path.join(SRC, relative), { throwIfNoEntry: false })?.isFile() === true;
  const source = relative => texts.has(relative) ? texts.get(relative) : fs.readFileSync(path.join(SRC, relative), 'utf8');
  const all = () => [...new Set([
    ...READ_PATH.flatMap(([relative, owners]) => unclassifiedThrows(relative, texts.get(relative), owners)),
    ...reachedThrows(source, exists)
  ])].sort();
  assert.deepEqual(all(), []);
  assert.deepEqual(getMessageCallees(texts.get('state/message-read.js')), GET_MESSAGE_CALLEES,
    'getMessage reads through a new owner: add it to READ_PATH');

  const selectorFile = 'state/transport-receipts.js';
  const transportReceipts = texts.get(selectorFile);
  const selectorWithThrow = transportReceipts.replace('      if (!row) return null;',
    "      if (!row) throw new Error('notice target is missing');");
  assert.notEqual(selectorWithThrow, transportReceipts);
  texts.set(selectorFile, selectorWithThrow);
  const selectorLine = selectorWithThrow.split('\n').findIndex(text => text.includes('notice target is missing')) + 1;
  assert.deepEqual(all(), [`${selectorFile}:${selectorLine}`]);
  texts.set(selectorFile, transportReceipts);

  const route = texts.get('state/legacy-agent-request-route.js');
  const mutated = route.replace('  return detail.threadId;', "  if (!detail.threadId.trim()) throw new Error('route is blank');\n  return detail.threadId;");
  assert.notEqual(mutated, route);
  texts.set('state/legacy-agent-request-route.js', mutated);
  const line = mutated.split('\n').findIndex(text => text.includes('route is blank')) + 1;
  assert.deepEqual(all(), [`state/legacy-agent-request-route.js:${line}`]);
  texts.set('state/legacy-agent-request-route.js', route);

  texts.set('state/route-thread.js', "function checkedThread(detail) {\n  if (!detail.threadId.trim()) throw new Error('route is blank');\n  return detail.threadId;\n}\n\nmodule.exports = { checkedThread };\n");
  for (const [binding, call] of [['{ checkedThread }', 'checkedThread'], ['routeThread', 'routeThread.checkedThread']]) {
    const viaHelper = route
      .replace("require('./errors');", `require('./errors');\nconst ${binding} = require('./route-thread');`)
      .replace('  return detail.threadId;', `  return ${call}(detail);`);
    assert.notEqual(viaHelper, route);
    texts.set('state/legacy-agent-request-route.js', viaHelper);
    assert.deepEqual(all(), ['state/route-thread.js:2'], binding);
  }
  texts.set('state/legacy-agent-request-route.js', route);
  texts.delete('state/route-thread.js');

  const interaction = texts.get('state/interaction.ts');
  texts.set('state/interaction/checked-origin.ts', "export function checkedOrigin(message: { id: string }): void {\n  if (!message.id) throw new Error('origin is blank');\n}\n");
  const viaImport = interaction
    .replace("import { INTERACTION_ORIGIN, INTERACTION_TRANSPORT } from './interaction/constants';",
      "import { INTERACTION_ORIGIN, INTERACTION_TRANSPORT } from './interaction/constants';\nimport { checkedOrigin } from './interaction/checked-origin';")
    .replace('      return decisionResultForMessage(state, message);', '      checkedOrigin(message);\n      return decisionResultForMessage(state, message);');
  assert.notEqual(viaImport, interaction);
  texts.set('state/interaction.ts', viaImport);
  assert.deepEqual(all(), ['state/interaction/checked-origin.ts:2']);
  texts.set('state/interaction.ts', interaction);
  texts.delete('state/interaction/checked-origin.ts');

  const context = fs.readFileSync(path.join(SRC, 'reply-context.ts'), 'utf8');
  const signature = 'export function deserializeReplyContext(value: unknown): ReplyContext | null {\n';
  const injectedThrow = context.replace(signature, `${signature}  if (value === undefined) throw new Error('context is missing');\n`);
  assert.notEqual(injectedThrow, context);
  texts.set('reply-context.ts', injectedThrow);
  const contextLine = injectedThrow.split('\n').findIndex(text => text.includes('context is missing')) + 1;
  assert.deepEqual(all(), [`reply-context.ts:${contextLine}`]);
  texts.delete('reply-context.ts');

  const state = texts.get('state.js');
  const viaFacade = state.replace("require('./reply-context');", "require('./reply-context.js');");
  assert.notEqual(viaFacade, state);
  texts.set('state.js', viaFacade);
  assert.deepEqual(all(), ['reply-context.js: deserializeReplyContext is not defined here, point READ_PATH at its owner']);
  texts.set('state.js', state);

  const read = texts.get('state/message-read.js');
  const widened = read.replace('    return message;\n  },', '    checkRow(message);\n    return message;\n  },');
  assert.notEqual(widened, read);
  assert.notDeepEqual(getMessageCallees(widened), GET_MESSAGE_CALLEES);
});
