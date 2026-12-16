'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { resolveCanonicalRoute, runCanonicalOperation } = require('../src/decision-canonical');

const bundled = path.resolve(__dirname, '../src/decision-canonical/packaged-question.mjs');
const candidate = process.env.DISCORD_SURFACE_TEST_QUESTION_MODULE || bundled;
const request = {
  namespace: 'contract', requestId: 'question-1', target: 'run:bound',
  question: 'Keep this change?', menu: [{ key: 'Keep', consequence: 'Use it' }, 'drop']
};

async function setup(t, executable = bundled) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-705-contract-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateRoot = path.join(home, 'override');
  const route = await resolveCanonicalRoute({
    executable, stateRoot, environment: { HOME: home, TELEGRAM_ROOT: undefined, TG_CANONICAL_STATE_ROOT: undefined }
  });
  assert.equal(route.replay.stateRoot, stateRoot);
  assert.equal(Object.values(route.paths).every(file => path.isAbsolute(file)), true);
  assert.deepEqual(fs.readdirSync(home), []);
  return { route, stateRoot };
}

function completed(result, operation) {
  assert.equal(result.status, 'complete');
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.payload?.ok, true, JSON.stringify(result.payload));
  assert.equal(result.payload.operation, operation);
  return result.payload;
}

function refused(result) {
  assert.equal(result.status, 'complete');
  assert.equal(result.payload?.ok, false, JSON.stringify(result.payload));
}

async function register(route, input = request) {
  return completed(await runCanonicalOperation(route, 'register', input), 'register');
}

function answerFor(question, selected = 'keep', provenance = 'discord:click-1') {
  return { qid: question.qid, generation: question.question_generation, target: question.target, selected, provenance };
}

async function read(route, question) {
  return completed(await runCanonicalOperation(route, 'read', answerFor(question)), 'read');
}

test('question module obeys the adapter register, settle and read contract', async t => {
  const { route } = await setup(t, candidate);
  const question = await register(route);
  assert.equal(question.namespace, request.namespace);
  assert.equal(question.request_id, request.requestId);
  assert.equal(question.target, request.target);
  assert.match(question.qid, /^.{1,48}$/u);
  assert.match(question.question_generation, /^.{1,128}$/u);
  assert.deepEqual(question.answers, ['keep', 'drop', 'research']);
  assert.equal(question.consequences.keep, 'Use it');
  const again = await register(route);
  assert.equal(again.qid, question.qid);
  assert.equal(again.question_generation, question.question_generation);
  refused(await runCanonicalOperation(route, 'read', answerFor(question)));
  for (const override of [{ selected: 'foreign' }, { target: 'run:foreign' }, { generation: 'foreign' }]) {
    refused(await runCanonicalOperation(route, 'settle', { ...answerFor(question), ...override }));
  }
  const settled = completed(await runCanonicalOperation(route, 'settle', answerFor(question)), 'settle');
  const saved = await read(route, question);
  assert.ok(['current', 'history'].includes(saved.source));
  assert.deepEqual({
    qid: saved.qid, question_generation: saved.question_generation, evidence_name: saved.evidence_name
  }, settled.canonical_reference);
  assert.equal(saved.answer.qid, question.qid);
  assert.equal(saved.answer.question_generation, question.question_generation);
  assert.equal(saved.answer.target, question.target);
  assert.equal(saved.answer.answer, 'keep');
});

test('bundled question generations isolate edits and reuse the initial deadline', async t => {
  const { route } = await setup(t);
  const [first, repeated] = await Promise.all([register(route), register(route)]);
  assert.deepEqual([first.outcome, repeated.outcome].sort(), ['registered', 'reused']);
  assert.equal(first.question_generation, repeated.question_generation);
  assert.equal(first.expires_at, repeated.expires_at);
  assert.ok(first.expires_at > Date.now());
  const edited = await register(route, { ...request, question: 'Keep the updated change?' });
  assert.equal(edited.qid, first.qid);
  assert.notEqual(edited.question_generation, first.question_generation);
  completed(await runCanonicalOperation(route, 'settle', answerFor(first)), 'settle');
  refused(await runCanonicalOperation(route, 'read', answerFor(edited)));
});

test('bundled module publishes one winner when two child processes settle the same question', async t => {
  const { route } = await setup(t);
  const question = await register(route);
  const clicks = [answerFor(question), answerFor(question, 'drop', 'discord:click-2')];
  const results = await Promise.all(clicks.map(click => runCanonicalOperation(route, 'settle', click)));
  const settlements = results.map(result => completed(result, 'settle'));
  assert.deepEqual(settlements.map(result => result.outcome).sort(), ['lost', 'won']);
  const winner = clicks[settlements.findIndex(result => result.outcome === 'won')];
  const saved = await read(route, question);
  assert.equal(saved.answer.answer, winner.selected);
  assert.equal(saved.answer.provenance, winner.provenance);
  const repeated = completed(await runCanonicalOperation(route, 'settle', {
    ...winner, provenance: 'discord:repeat'
  }), 'settle');
  assert.deepEqual(repeated, settlements.find(result => result.outcome === 'won'));
  assert.deepEqual(await read(route, question), saved);
});

test('bundled module refuses expired and damaged questions and answers', async t => {
  const { route } = await setup(t);
  const expired = await register(route, { ...request, ttlHours: 1e-9, noResearch: true });
  assert.deepEqual(expired.answers, ['keep', 'drop']);
  const late = await runCanonicalOperation(route, 'settle', answerFor(expired));
  refused(late);
  assert.equal(late.payload.error.code, 'QUESTION_EXPIRED');
  assert.equal(fs.existsSync(route.paths.answerDir), false);

  const question = await register(route);
  const key = `${question.qid}-${question.question_generation}`;
  const questionFile = path.join(route.paths.questionDir, key, 'record.json');
  assert.equal(fs.statSync(route.paths.stateDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(questionFile).mode & 0o777, 0o600);
  completed(await runCanonicalOperation(route, 'settle', answerFor(question)), 'settle');
  const answerFile = path.join(route.paths.answerDir, key, 'record.json');
  assert.equal(fs.statSync(answerFile).mode & 0o777, 0o600);
  const originalAnswer = JSON.parse(fs.readFileSync(answerFile, 'utf8'));
  fs.writeFileSync(answerFile, JSON.stringify({ ...originalAnswer, answer: 'foreign' }));
  refused(await runCanonicalOperation(route, 'read', answerFor(question)));
  refused(await runCanonicalOperation(route, 'settle', answerFor(question)));
  assert.equal(JSON.parse(fs.readFileSync(answerFile, 'utf8')).answer, 'foreign');
  fs.writeFileSync(questionFile, '{');
  refused(await runCanonicalOperation(route, 'settle', answerFor(question)));
  refused(await runCanonicalOperation(route, 'register', request));
  assert.equal(fs.readFileSync(questionFile, 'utf8'), '{');
});

test('bundled registration refuses a state path where it cannot create its folder', async t => {
  const { route, stateRoot } = await setup(t);
  fs.writeFileSync(stateRoot, 'existing data');
  refused(await runCanonicalOperation(route, 'register', request));
  assert.equal(fs.readFileSync(stateRoot, 'utf8'), 'existing data');
});
