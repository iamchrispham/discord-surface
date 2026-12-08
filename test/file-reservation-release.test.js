const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DiscordGateway } = require('../src/discord');
const { runDirectPost } = require('../src/direct-post');
const { DIRECT_POST_FILE_LIMITS } = require('../src/direct-post-file');
const { fixture, multipartRecorder, response } = require('./direct-post-fixture');
const nativeFixture = require('./native-reply-file-fixture');

const POOL = DIRECT_POST_FILE_LIMITS.maxReservations;

function staged(dir) {
  const spool = path.join(dir, '.direct-post-files');
  return fs.existsSync(spool) ? fs.readdirSync(spool) : [];
}

function filePost(f, key, fetchImpl, extra = {}) {
  const captionFile = path.join(f.dir, `${key}.txt`);
  const sourceFile = path.join(f.dir, `${key}.bin`);
  fs.writeFileSync(captionFile, `caption ${key}`);
  fs.writeFileSync(sourceFile, Buffer.from(`file ${key}`));
  return runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: captionFile, attachmentFile: sourceFile, dedupeKey: key, fetchImpl, ...extra });
}

async function fileReply(f, id, send) {
  nativeFixture.submitted(f, id);
  const source = path.join(f.dir, `${id}.bin`);
  fs.writeFileSync(source, Buffer.from(`reply ${id}`));
  const input = { provider: f.provider, messageId: id, nativeId: f.nativeId, generation: 1 };
  const manifest = f.state.prepareNativeReplyFile({ ...input, stateDir: f.dir, sourcePath: source, caption: `answer ${id}` });
  f.state.recordNativeReply({ ...input, text: `answer ${id}`, fileManifest: manifest });
  f.state.beginReply(id);
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const gateway = new DiscordGateway({ state: f.state, client });
  const part = f.state.listReplyParts(id)[0];
  const sent = await gateway.sendReply({ id, channel: { id: 'channel', send } }, {
    id, replyText: part.content, replyNonce: part.nonce, replyPart: part
  });
  return { manifest, sent };
}

test(`more file posts in a row than the ${POOL}-reservation pool never exhaust it once each is sent`, async t => {
  const f = fixture(t);
  const recorder = multipartRecorder();
  for (let index = 0; index < POOL + 4; index += 1) {
    const result = await filePost(f, `row-${index}`, recorder.fetchImpl);
    assert.equal(result.status, 'sent', `post ${index}`);
    assert.equal(f.state.activeFilePreparationCount(), 0, `post ${index} still holds a reservation`);
    assert.equal(f.state.directPostFilePreparation(`row-${index}`).phase, 'released');
    assert.deepEqual(staged(f.dir), [], `post ${index} left its snapshot`);
  }
  assert.equal(recorder.calls.length, POOL + 4);
});

test('a sent file post repeated with its key returns the stored result and sends nothing', async t => {
  const f = fixture(t);
  const recorder = multipartRecorder();
  const first = await filePost(f, 'repeat', recorder.fetchImpl);
  const again = await filePost(f, 'repeat', recorder.fetchImpl);
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.messageIds, first.messageIds);
  const resumed = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    resume: true, dedupeKey: 'repeat', fetchImpl: recorder.fetchImpl });
  assert.equal(resumed.duplicate, true);
  assert.equal(recorder.calls.length, 1);
});

test('an unknown file post keeps custody until it is reconciled as sent', async t => {
  const f = fixture(t);
  const result = await filePost(f, 'unknown', async () => response('lost', 500));
  assert.equal(result.status, 'unknown');
  const held = f.state.directPostFilePreparation('unknown');
  assert.equal(held.phase, 'admitted');
  assert.equal(fs.existsSync(held.stagedPath), true);
  assert.equal(f.state.activeFilePreparationCount(), 1);
  const attempt = f.state.directPostRows('unknown').find(row => row.kind === 'direct-post-attempt');
  f.state.reconcileDirectPostOutcome('unknown', attempt.detail.attemptId, 'sent', { messageId: 'seen-in-discord' });
  assert.equal(f.state.directPostFilePreparation('unknown').phase, 'released');
  assert.equal(fs.existsSync(held.stagedPath), false);
  assert.equal(f.state.activeFilePreparationCount(), 0);
});

test('file posts that were not sent keep their snapshots for an explicit resume while later posts are sent', async t => {
  const f = fixture(t);
  const refused = await filePost(f, 'refused', async () => response('refused', 403));
  assert.equal(refused.status, 'not_sent');
  const stopped = new AbortController();
  stopped.abort();
  const interrupted = await filePost(f, 'interrupted', multipartRecorder().fetchImpl, { signal: stopped.signal });
  assert.equal(interrupted.status, 'not_sent');
  const sent = await filePost(f, 'later', multipartRecorder().fetchImpl);
  assert.equal(sent.status, 'sent');
  for (const key of ['refused', 'interrupted']) {
    const held = f.state.directPostFilePreparation(key);
    assert.equal(held.phase, 'admitted', key);
    assert.equal(fs.existsSync(held.stagedPath), true, key);
  }
  assert.equal(f.state.activeFilePreparationCount(), 2);
});

test('reservations already held by sent posts are released before the pool is counted', async t => {
  const f = fixture(t);
  await filePost(f, 'still-unknown', async () => response('lost', 500));
  const keys = Array.from({ length: POOL - 1 }, (_, index) => `legacy-${index}`);
  for (const key of keys) await filePost(f, key, async () => response('lost', 500));
  // A store written before automatic release holds sent posts with their reservations; write that state directly.
  for (const key of keys) {
    const attempt = f.state.directPostRows(key).find(row => row.kind === 'direct-post-attempt');
    f.state.receipt(null, 'direct-post-outcome', { ...attempt.detail, outcome: 'sent', messageId: `${key}-message` });
  }
  const legacy = keys.map(key => f.state.directPostFilePreparation(key));
  assert.equal(f.state.activeFilePreparationCount(), POOL);
  const next = await filePost(f, 'after-upgrade', multipartRecorder().fetchImpl);
  assert.equal(next.status, 'sent');
  for (const preparation of legacy) {
    assert.equal(f.state.directPostFilePreparation(preparation.requestId).phase, 'released');
    assert.equal(fs.existsSync(preparation.stagedPath), false);
  }
  const unknown = f.state.directPostFilePreparation('still-unknown');
  assert.equal(unknown.phase, 'admitted');
  assert.equal(fs.existsSync(unknown.stagedPath), true);
  assert.equal(f.state.activeFilePreparationCount(), 1);
});

test(`more file replies in a row than the ${POOL}-reservation pool never exhaust it once each is sent`, async t => {
  const f = nativeFixture.fixture(t, 'claude');
  for (let index = 0; index < POOL + 4; index += 1) {
    const id = String(621100 + index);
    const { manifest, sent } = await fileReply(f, id, async () => ({ id: `posted-${index}` }));
    f.state.markReplyPartSent(id, 0, sent.id);
    assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'released', `reply ${index}`);
    assert.equal(fs.existsSync(manifest.stagedPath), false, `reply ${index} left its snapshot`);
    assert.equal(f.state.activeFilePreparationCount(), 0);
  }
});

test('an unknown file reply keeps custody until it is reconciled as sent', async t => {
  const f = nativeFixture.fixture(t, 'codex');
  const id = '621200';
  const { manifest } = await fileReply(f, id, async () => ({ id: 'posted' }));
  f.state.markReplyFailure(id, new Error('connection reset'), true, 0);
  assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'admitted');
  assert.equal(fs.existsSync(manifest.stagedPath), true);
  f.state.reconcileReplyDelivery(id, 'sent', { partIndex: 0, replyMessageId: 'seen-in-discord' });
  assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'released');
  assert.equal(fs.existsSync(manifest.stagedPath), false);
});

test('a reply reservation already held after its part was sent is released before the pool is counted', async t => {
  const f = nativeFixture.fixture(t, 'claude');
  const held = [];
  for (let index = 0; index < POOL; index += 1) {
    const id = String(621300 + index);
    const { manifest } = await fileReply(f, id, async () => ({ id: `posted-${index}` }));
    held.push({ id, manifest });
  }
  // A store written before automatic release holds sent reply parts with their reservations; write that state directly.
  for (const { id } of held) {
    f.state.db.prepare("UPDATE reply_parts SET state='sent', message_id=? WHERE discord_id=?").run(`${id}-posted`, id);
    f.state.db.prepare("UPDATE messages SET state='replied', reply_message_id=? WHERE discord_id=?").run(`${id}-posted`, id);
  }
  assert.equal(f.state.activeFilePreparationCount(), POOL);
  const { sent } = await fileReply(f, '621399', async () => ({ id: 'after-upgrade' }));
  assert.equal(sent.id, 'after-upgrade');
  for (const { id, manifest } of held) {
    assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'released');
    assert.equal(fs.existsSync(manifest.stagedPath), false);
  }
});
