'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const { main, parseArgs } = require('../src/cli');
const { runDirectPost } = require('../src/direct-post');
const { createPeerService } = require('../src/peer/service');
const { fixture, response, fetchRecorder, multipartRecorder } = require('./direct-post-fixture');

const OPERATOR_ID = '123456789012345678';
const ROOT = path.resolve(__dirname, '..');

function postInput(f, fetchImpl, dedupeKey, overrides = {}) {
  return {
    state: f.state,
    token: 'fixture-token',
    nativeId: f.nativeId,
    generation: 1,
    textFile: f.textFile,
    dedupeKey,
    fetchImpl,
    ...overrides
  };
}

function configureOperator(f, operatorId = OPERATOR_ID) {
  f.state.setConfig({ operatorId });
}

test('page is reachable only from direct-post command forms', () => {
  for (const command of ['post', 'claude-post', 'ordinary-post', 'ordinary-claude-post']) {
    assert.equal(parseArgs([command, '--page']).args.page, true, command);
    assert.equal(parseArgs([command, '--page=false']).args.page, 'false', command);
  }
  assert.throws(() => parseArgs(['agent-send', '--page']), /unknown --page for agent-send/);
  assert.throws(() => parseArgs(['watcher-send', '--page']), /unknown --page for watcher-send/);
});

test('CLI page option reaches Discord with only the configured operator mention', async t => {
  const f = fixture(t);
  configureOperator(f);
  fs.writeFileSync(f.textFile, '@everyone <@&role> <@999999999999999999> operator update');
  const recorder = fetchRecorder();
  const previousArgv = process.argv;
  const previousFetch = globalThis.fetch;
  const previousExitCode = process.exitCode;
  t.after(() => {
    process.argv = previousArgv;
    globalThis.fetch = previousFetch;
    process.exitCode = previousExitCode;
  });
  process.exitCode = undefined;
  process.argv = ['node', 'src/cli.js', 'post', '--state-dir', f.dir, '--db', path.join(f.dir, 'surface.sqlite'),
    '--native-id', f.nativeId, '--generation', '1', '--text-file', f.textFile, '--dedupe-key', 'cli-page', '--page'];
  globalThis.fetch = recorder.fetchImpl;

  const result = await main();
  assert.equal(result.status, 'sent');
  assert.equal(recorder.calls.length, 1);
  assert.equal(recorder.calls[0].body.content,
    `<@${OPERATOR_ID}> @everyone <@&role> <@999999999999999999> operator update`);
  assert.deepEqual(recorder.calls[0].body.allowed_mentions, { parse: [], users: [OPERATOR_ID] });
});

test('marked and unmarked text keep Discord mention parsing closed', async t => {
  const f = fixture(t);
  configureOperator(f);
  const text = '@everyone <@&role> <@999999999999999999> ' + 'x'.repeat(3000);
  fs.writeFileSync(f.textFile, text);
  const first = fetchRecorder({ responses: [response('part-0'), response('part-1', 403)] });
  const failed = await runDirectPost(postInput(f, first.fetchImpl, 'split-page', { page: true }));
  assert.equal(failed.status, 'not_sent');
  assert.equal(first.calls.length, 2);
  assert.equal(first.calls[0].body.content.startsWith(`<@${OPERATOR_ID}> `), true);
  assert.deepEqual(first.calls[0].body.allowed_mentions, { parse: [], users: [OPERATOR_ID] });
  assert.equal(first.calls[1].body.content.startsWith(`<@${OPERATOR_ID}> `), false);
  assert.deepEqual(first.calls[1].body.allowed_mentions, { parse: [] });

  const retry = fetchRecorder();
  const resumed = await runDirectPost(postInput(f, retry.fetchImpl, 'split-page', { page: true }));
  assert.equal(resumed.status, 'sent');
  assert.equal(retry.calls.length, 1);
  assert.equal(retry.calls[0].body.content.startsWith(`<@${OPERATOR_ID}> `), false);
  assert.deepEqual(retry.calls[0].body.allowed_mentions, { parse: [] });
  await assert.rejects(runDirectPost(postInput(f, retry.fetchImpl, 'split-page', { page: false })), /identity conflicts/);

  const plain = fetchRecorder();
  await runDirectPost(postInput(f, plain.fetchImpl, 'unmarked-split'));
  assert.equal(plain.calls.length, 2);
  assert.equal(plain.calls[0].body.content.startsWith('@everyone <@&role> <@999999999999999999> '), true);
  for (const call of plain.calls) assert.deepEqual(call.body.allowed_mentions, { parse: [] });
  await assert.rejects(runDirectPost(postInput(f, plain.fetchImpl, 'unmarked-split', { page: true })), /identity conflicts/);
  assert.equal(plain.calls.length, 2);

  fs.writeFileSync(f.textFile, `<@${OPERATOR_ID}> unmarked text`);
  const unmarked = fetchRecorder();
  await runDirectPost(postInput(f, unmarked.fetchImpl, 'unmarked-operator-text'));
  assert.equal(unmarked.calls[0].body.content, `<@${OPERATOR_ID}> unmarked text`);
  assert.deepEqual(unmarked.calls[0].body.allowed_mentions, { parse: [] });
});

test('page retry after an operator id change keeps its part boundaries', async t => {
  const f = fixture(t);
  configureOperator(f, '12345678901234567890');
  fs.writeFileSync(f.textFile, 'x'.repeat(3000));
  const first = fetchRecorder({ responses: [response('part-0'), response('part-1', 403)] });
  assert.equal((await runDirectPost(postInput(f, first.fetchImpl, 'operator-change', { page: true }))).status, 'not_sent');
  configureOperator(f, '12345678901234567');
  const retry = fetchRecorder();
  assert.equal((await runDirectPost(postInput(f, retry.fetchImpl, 'operator-change', { page: true }))).status, 'sent');
  assert.equal(retry.calls.length, 1);
  assert.equal(retry.calls[0].body.content, first.calls[1].body.content);
  assert.equal(first.calls[0].body.content.slice('<@12345678901234567890> '.length) + retry.calls[0].body.content, 'x'.repeat(3000));
});

test('marked post keeps its reply reference', async t => {
  const f = fixture(t);
  configureOperator(f);
  fs.writeFileSync(f.textFile, 'reply page');
  const recorder = fetchRecorder();
  const sent = await runDirectPost(postInput(f, recorder.fetchImpl, 'reply-page', { page: true, inReplyTo: '223456789012345678' }));
  assert.equal(sent.status, 'sent');
  assert.equal(recorder.calls[0].body.message_reference.message_id, '223456789012345678');
  assert.deepEqual(recorder.calls[0].body.allowed_mentions, { parse: [], users: [OPERATOR_ID] });
});

test('file page marker counts toward caption limit and survives resume', async t => {
  const f = fixture(t);
  configureOperator(f);
  const captionFile = path.join(f.dir, 'caption.txt');
  const sourceFile = path.join(f.dir, 'report.bin');
  fs.writeFileSync(captionFile, 'c'.repeat(1990));
  fs.writeFileSync(sourceFile, Buffer.from([1, 2, 3]));
  const rejected = fetchRecorder();
  await assert.rejects(runDirectPost(postInput(f, rejected.fetchImpl, 'caption-too-long', {
    textFile: captionFile, attachmentFile: sourceFile, page: true
  })), /file posts require one Discord message caption/);
  assert.equal(f.state.directPostFilePreparation('caption-too-long'), null);
  assert.equal(rejected.calls.length, 0);

  fs.writeFileSync(captionFile, 'resume this file');
  let firstCalls = 0;
  const first = { fetchImpl: async () => { firstCalls += 1; return response('file-rejected', 403); } };
  const uncertain = await runDirectPost(postInput(f, first.fetchImpl, 'file-page-resume', {
    textFile: captionFile, attachmentFile: sourceFile, page: true
  }));
  assert.equal(uncertain.status, 'not_sent');
  assert.equal(firstCalls, 1);
  fs.unlinkSync(sourceFile);
  const resumed = multipartRecorder();
  const result = await runDirectPost(postInput(f, resumed.fetchImpl, 'file-page-resume', {
    resume: true, textFile: undefined, attachmentFile: undefined
  }));
  assert.equal(result.status, 'sent');
  const payload = JSON.parse(resumed.calls[0].find(([name]) => name === 'payload_json')[1]);
  assert.equal(payload.content, `<@${OPERATOR_ID}> resume this file`);
  assert.deepEqual(payload.allowed_mentions, { parse: [], users: [OPERATOR_ID] });
});

test('file page marker cannot change on an admitted request', async t => {
  const f = fixture(t);
  configureOperator(f);
  const captionFile = path.join(f.dir, 'caption.txt');
  const sourceFile = path.join(f.dir, 'report.bin');
  fs.writeFileSync(captionFile, 'file caption');
  fs.writeFileSync(sourceFile, Buffer.from([1, 2, 3]));
  const fileInput = (fetchImpl, page) => postInput(f, fetchImpl, 'file-marker', { textFile: captionFile, attachmentFile: sourceFile, page });
  const rejected = await runDirectPost(fileInput(async () => response('file-rejected', 403), false));
  assert.equal(rejected.status, 'not_sent');
  const resend = multipartRecorder();
  await assert.rejects(runDirectPost(fileInput(resend.fetchImpl, true)), /file request cannot override immutable page/);
  assert.equal(resend.calls.length, 0);
});

test('file preparation refuses a part claim whose marker differs', async t => {
  const f = fixture(t);
  configureOperator(f);
  const captionFile = path.join(f.dir, 'caption.txt');
  const sourceFile = path.join(f.dir, 'report.bin');
  fs.writeFileSync(captionFile, 'file caption');
  fs.writeFileSync(sourceFile, Buffer.from([1, 2, 3]));
  const claim = f.state.beginDirectPostPart.bind(f.state);
  f.state.beginDirectPostPart = ({ page: _page, ...meta }) => claim(meta);
  const recorder = multipartRecorder();
  await assert.rejects(runDirectPost(postInput(f, recorder.fetchImpl, 'claim-marker', {
    textFile: captionFile, attachmentFile: sourceFile, page: true
  })), /preparation cannot override immutable page/);
  assert.equal(recorder.calls.length, 0);
});

test('invalid operator id fails before direct-post custody and leaves key free', async t => {
  const f = fixture(t);
  configureOperator(f, 'not-a-discord-id');
  fs.writeFileSync(f.textFile, 'must page');
  await assert.rejects(runDirectPost(postInput(f, fetchRecorder().fetchImpl, 'invalid-page', { page: true })), error => {
    assert.equal(error.name, 'OperatorMentionError');
    return true;
  });
  assert.equal(f.state.directPostRows('invalid-page').length, 0);
  const sourceFile = path.join(f.dir, 'report.bin');
  fs.writeFileSync(sourceFile, Buffer.from([1, 2, 3]));
  await assert.rejects(runDirectPost(postInput(f, fetchRecorder().fetchImpl, 'invalid-file-page', {
    attachmentFile: sourceFile, page: true
  })), error => error.name === 'OperatorMentionError');
  assert.equal(f.state.directPostFilePreparation('invalid-file-page'), null);
  configureOperator(f);
  const recorder = fetchRecorder();
  const sent = await runDirectPost(postInput(f, recorder.fetchImpl, 'invalid-page', { page: true }));
  assert.equal(sent.status, 'sent');
  assert.equal(recorder.calls.length, 1);
});

test('page marker refuses agent, peer, watcher, and malformed configure paths', async t => {
  const f = fixture(t);
  configureOperator(f);
  const input = { state: f.state, token: 'fixture-token', nativeId: f.nativeId, generation: 1, page: true };
  await assert.rejects(runDirectPost({ ...input, agentMode: true }), /page marker/);
  await assert.rejects(runDirectPost({ ...input, peerRouting: true }), /page marker/);
  await assert.rejects(runDirectPost({ ...input, watcherNotice: {} }), /page marker/);
  const peer = createPeerService({});
  await assert.rejects(peer.post({ role: 'announce', text_file: f.textFile, dedupe_key: 'peer-page', page: true }),
    /invalid announce arguments/);
  await assert.rejects(peer.send({ peer: 'peer', text: 'peer page', dedupe_key: 'peer-page', page: true }),
    /invalid peer send arguments/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-configure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const result = spawnSync(process.execPath, ['src/cli.js', 'configure', '--state-dir', dir, '--db', db,
    '--operator-id', 'not-a-discord-id', '--guild-id', 'guild', '--secret-file', path.join(dir, 'secret.env')], {
    cwd: ROOT, env, encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /notifying the operator requires/);
  assert.equal(fs.existsSync(db), false);
});
