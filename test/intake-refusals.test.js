'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const ts = require('typescript');
const { FINAL_INTAKE_REFUSAL_REASONS } = require('../src/state/intake');
const { THREAD_INTAKE_REASONS } = require('../src/state/thread-enrollment');
const { TOWN_HALL_CHILD_INTAKE_REASON } = require('../src/state/town-hall-journal');
const { WATCHER_NOTICE_RECEIPTS } = require('../src/state/watcher-notice');
const { GUILD, openStore } = require('./helpers/town-hall-receiving');

const openReasons = [
  'handoff-intake-paused',
  'system-message',
  'unknown-binding',
  'thread-gap',
  'thread-unavailable',
  'incomparable-intake-cutoff',
  'before-intake-cutoff',
  'agent-request-withdrawn',
  'watcher-notice-identity-conflict',
  'watcher-notice-duplicate',
  'agent-child-route-required'
];

test('ordinary intake refusals keep their receipt format', t => {
  const { state, dir } = openStore(t, 'ordinary-refusals');
  state.bind({
    channelId: '1000', guildId: GUILD, provider: 'codex',
    nativeId: '9caa5d21-2169-429d-918b-5f08651b5dbd', workspace: dir
  }, { intakeCutoff: '2010' });
  const binding = state.getBinding('1000');
  state.enrollThread({ parentChannelId: '1000', threadId: '2000', guildId: GUILD, adoptionCutoff: '2010' }, binding);
  assert.equal(state.setThreadBaseline('2000', '2010', binding).active, true);
  const previousReceipt = state.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM receipts').get().id;
  const cases = [
    { id: '2301', authorId: 'bot', isBot: true },
    { id: '2302', authorId: 'other' },
    { id: '2303', content: '' },
    { id: '2009' }
  ];
  for (const channelId of ['1000', '2000']) {
    for (const fields of cases) {
      const result = state.acceptDiscordMessage({
        guildId: GUILD, channelId, authorId: '900', content: 'ordinary message', isBot: false, ...fields
      });
      assert.equal(result.accepted, false);
    }
  }

  const receipts = state.db.prepare('SELECT * FROM receipts WHERE id > ? ORDER BY id').all(previousReceipt)
    .map(row => {
      assert.ok(Number.isInteger(row.id));
      assert.ok(Number.isFinite(Date.parse(row.created_at)));
      return { ...row, id: '<id>', created_at: '<timestamp>', detail: JSON.parse(row.detail) };
    });
  const expectedDetails = [
    { discordId: '2301', channelId: '1000', reason: 'bot-source', ready: true },
    { discordId: '2302', channelId: '1000', reason: 'unauthorized-sender', ready: true },
    { discordId: '2303', channelId: '1000', reason: 'invalid-event', ready: true },
    { discordId: '2009', channelId: '1000', reason: 'before-intake-cutoff', ready: true },
    { discordId: '2301', channelId: '1000', deliveryChannelId: '2000', reason: 'bot-source', ready: true },
    { discordId: '2302', channelId: '1000', deliveryChannelId: '2000', reason: 'unauthorized-sender', ready: true },
    { discordId: '2303', channelId: '1000', deliveryChannelId: '2000', reason: 'invalid-event', ready: true },
    { discordId: '2009', channelId: '1000', deliveryChannelId: '2000', reason: 'before-intake-cutoff', ready: true }
  ];
  assert.deepEqual(receipts, expectedDetails.map(detail => ({
    id: '<id>', discord_id: null, kind: 'intake-rejected', detail, created_at: '<timestamp>'
  })));
});

test('only settled refusal receipts count as intake evidence', t => {
  const { state } = openStore(t, 'intake-refusals');
  const cases = [
    ['bot-source', true],
    ['automatic-publication', true],
    ['unauthorized-sender', true],
    ['invalid-event', true],
    ['agent-message-duplicate', true],
    ['town-hall-child-refused', true],
    ...openReasons.map(reason => [reason, false])
  ];
  for (const [index, [reason, settled]] of cases.entries()) {
    const discordId = String(7000 + index);
    state.receipt(null, 'intake-rejected', { discordId, reason });
    assert.equal(state.hasIntakeEvidence(discordId), settled, reason);
  }
});

function readJs(file) {
  const filename = require.resolve(file);
  return ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
}

function collect(root, select) {
  const matches = [];
  function visit(node) {
    const match = select(node);
    if (match !== undefined) matches.push(match);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return matches;
}

function possibleStrings(node, references = new Map()) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (node.kind === ts.SyntaxKind.NullKeyword) return [];
  if (ts.isConditionalExpression(node)) {
    return [...possibleStrings(node.whenTrue, references), ...possibleStrings(node.whenFalse, references)];
  }
  if (ts.isParenthesizedExpression(node)) return possibleStrings(node.expression, references);
  const reference = node.getText();
  assert.ok(references.has(reference), `Unresolved intake receipt expression: ${reference}`);
  return references.get(reference);
}

function assignedReasons(intake) {
  return collect(intake, node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'reason') return node.initializer;
    if (ts.isBinaryExpression(node) && node.left.getText() === 'reason' &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      assert.equal(node.operatorToken.kind, ts.SyntaxKind.EqualsToken, `Unresolved intake reason write: ${node.getText()}`);
      return node.right;
    }
  });
}

test('every intake rejection writer uses a classified reason', () => {
  const intake = readJs('../src/state/message-intake.js');
  const owner = readJs('../src/state/intake.js');
  const [cutoff] = collect(owner, node => ts.isFunctionDeclaration(node) && node.name?.text === 'intakeCutoffDecision' ? node : undefined);
  assert.ok(cutoff);
  const cutoffReturns = collect(cutoff, node => ts.isReturnStatement(node) ? node.expression : undefined);
  assert.ok(cutoffReturns.length);

  const references = new Map([
    ['TOWN_HALL_CHILD_INTAKE_REASON', [TOWN_HALL_CHILD_INTAKE_REASON]],
    ...Object.entries(THREAD_INTAKE_REASONS).map(([key, value]) => [`THREAD_INTAKE_REASONS.${key}`, [value]]),
    ...Object.entries(WATCHER_NOTICE_RECEIPTS).map(([key, value]) => [`WATCHER_NOTICE_RECEIPTS.${key}`, [value]]),
    ['cutoffReason', cutoffReturns.flatMap(value => possibleStrings(value))]
  ]);
  const assignments = assignedReasons(intake);
  assert.ok(assignments.length);
  references.set('reason', assignments.flatMap(value => possibleStrings(value, references)));

  const reasons = collect(intake, node => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'receipt') return;
    if (!possibleStrings(node.arguments[1], references).includes('intake-rejected')) return;
    const detail = node.arguments[2];
    assert.ok(detail && ts.isObjectLiteralExpression(detail), `Unresolved intake receipt: ${node.getText()}`);
    const reason = detail.properties.find(property => property.name?.getText() === 'reason' || property.name?.text === 'reason');
    assert.ok(reason, `Missing intake refusal reason: ${node.getText()}`);
    if (ts.isShorthandPropertyAssignment(reason)) return possibleStrings(reason.name, references);
    assert.ok(ts.isPropertyAssignment(reason));
    return possibleStrings(reason.initializer, references);
  }).flat();

  assert.ok(reasons.length, 'No intake refusal reasons found');
  const classified = new Set([...FINAL_INTAKE_REFUSAL_REASONS, ...openReasons]);
  assert.deepEqual([...new Set(reasons.filter(reason => !classified.has(reason)))], [], 'Unclassified intake refusal reasons');
});
