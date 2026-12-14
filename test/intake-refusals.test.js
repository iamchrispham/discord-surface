'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const ts = require('typescript');
const { FINAL_INTAKE_REFUSAL_REASONS } = require('../src/state/intake');
const { THREAD_INTAKE_REASONS } = require('../src/state/thread-enrollment');
const { TOWN_HALL_CHILD_INTAKE_REASON } = require('../src/state/town-hall-journal');
const { WATCHER_NOTICE_RECEIPTS } = require('../src/state/watcher-notice');
const { openStore } = require('./helpers/town-hall-receiving');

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
