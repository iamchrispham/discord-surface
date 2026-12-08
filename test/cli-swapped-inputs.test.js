const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { agentSend, nativeReply } = require('../src/cli');
const { MESSAGE_STATES, fixture: nativeFixture, submitted } = require('./native-reply-file-fixture');
const { agentFixture, withFifoSwap } = require('./direct-post-fixture');

test('native-reply refuses a text file swapped for a FIFO after its check without waiting for a writer', async t => {
  const f = nativeFixture(t, 'codex');
  const id = '621401';
  submitted(f, id);
  const textFile = path.join(f.dir, 'answer.txt');
  fs.writeFileSync(textFile, 'answer before the swap');
  const args = { 'state-dir': f.dir, provider: 'codex', 'message-id': id, 'native-id': f.nativeId, generation: '1', 'text-file': textFile };
  await withFifoSwap(textFile, 'statSync', () => assert.throws(() => nativeReply(args), /text file must be a regular file/));
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.SUBMITTED);
});

test('agent-send refuses a target file swapped for a FIFO after its check without waiting for a writer', async t => {
  const f = agentFixture(t);
  const targetFile = path.join(f.dir, 'target.json');
  fs.writeFileSync(targetFile, '{}');
  const args = { 'state-dir': f.dir, provider: 'codex', 'channel-id': '101', 'target-file': targetFile };
  await withFifoSwap(targetFile, 'statSync', () => assert.rejects(agentSend(args), /agent target file must be a regular file/));
});
