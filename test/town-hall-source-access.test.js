'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const { BindingError, StateCorruptError, discordNonce } = require('../src/state');
const { readTownHallSourceInTransaction, TOWN_HALL_SOURCE_ACTION } = require('../dist/state/town-hall-journal/source-access');
const { SOURCE, bindSource, bindTarget, broadcastInput, openStore } = require('./helpers/town-hall-receiving');

test('the source owner authorizes a saved broadcast for its live or deleted enrollment', t => {
  const store = openStore(t, '744-source-access');
  const { state } = store;
  const source = bindSource(store);
  const target = bindTarget(store);
  const input = broadcastInput(source, target);
  const { broadcast } = state.createTownHallBroadcast(input);
  const deps = { BindingError, StateCorruptError, discordNonce };
  const read = action => state.transaction(() =>
    readTownHallSourceInTransaction(deps, state, source, input.broadcastId, action, SOURCE.channelId));

  assert.equal(read(TOWN_HALL_SOURCE_ACTION.SEND).journalKey, broadcast.journalKey);
  state.retireDeletedThread(source.channelId);
  assert.equal(read(TOWN_HALL_SOURCE_ACTION.READ).journalKey, broadcast.journalKey);
  assert.equal(read(TOWN_HALL_SOURCE_ACTION.WITHDRAW).journalKey, broadcast.journalKey);
  assert.throws(() => read(TOWN_HALL_SOURCE_ACTION.SEND), error => error instanceof BindingError &&
    /source thread was deleted.*status report before withdrawing the broadcast/.test(error.message));
});

test('broadcast readers use the source owner or an enumerated internal route', () => {
  const root = path.resolve(__dirname, '../src');
  const callees = new Set(['getTownHallBroadcast', 'listTownHallBroadcasts', 'readTownHallBroadcastInTransaction',
    'readTownHallProgress', 'readTownHallSourceInTransaction', 'getBroadcast', 'listBroadcasts']);
  const found = {};
  for (const file of fs.readdirSync(root, { recursive: true }).filter(file => /\.[jt]s$/.test(file)).sort()) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    if (![...callees].some(name => source.includes(name))) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const calls = [];
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const name = ts.isPropertyAccessExpression(expression) ? expression.name.text
          : ts.isIdentifier(expression) ? expression.text : null;
        if (callees.has(name)) calls.push(name);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (calls.length) found[file.split(path.sep).join('/')] = calls.sort();
  }
  assert.deepEqual(found, {
    'cli/town-hall-commands.js': ['readTownHallProgress', 'readTownHallSourceInTransaction'],
    'cli/town-hall-recovery.js': ['getTownHallBroadcast'], // Recovery uses the journal key for publication custody.
    'state.js': ['getTownHallBroadcast', 'listTownHallBroadcasts'],
    'state/town-hall-journal/authorization.ts': ['readTownHallBroadcastInTransaction'], // Recipient intake.
    'state/town-hall-journal/delivery.ts': ['readTownHallBroadcastInTransaction', 'readTownHallBroadcastInTransaction',
      'readTownHallSourceInTransaction'], // Recipient dispatch and deadline checks also read the journal.
    'state/town-hall-journal/index.ts': ['getBroadcast', 'listBroadcasts'],
    'state/town-hall-journal/progress.ts': ['getTownHallBroadcast', 'readTownHallProgress'], // Local aggregate status.
    'state/town-hall-journal/source-access.ts': ['readTownHallBroadcastInTransaction'],
    'state/town-hall-publication/context.ts': ['getTownHallBroadcast', 'getTownHallBroadcast']
  });
});
