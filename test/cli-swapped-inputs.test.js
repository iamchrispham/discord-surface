const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { agentSend, boardRefresh, nativeReply } = require('../src/cli');
const { MESSAGE_STATES, fixture: nativeFixture, submitted } = require('./native-reply-file-fixture');
const { agentFixture, withFifoSwap } = require('./direct-post-fixture');
const { NATIVE_ID, fixture: boardFixture } = require('./board-refresh-fixture');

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

function boardRefreshCase(t) {
  const f = boardFixture();
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => { requests.push(url); throw new Error('the board refresh reached the network'); };
  t.after(() => { globalThis.fetch = originalFetch; f.state.close(); });
  fs.writeFileSync(f.textFile, 'board before the swap');
  const args = { 'state-dir': f.dir, 'native-id': NATIVE_ID, generation: '1', 'channel-id': 'channel-1',
    'message-id': 'target-1', 'text-file': f.textFile, 'dedupe-key': 'swapped-board-text' };
  return { f, args, requests };
}

test('board-refresh refuses a text file swapped for a FIFO after its check without waiting for a writer', async t => {
  const { f, args, requests } = boardRefreshCase(t);
  await withFifoSwap(f.textFile, 'statSync', () => assert.rejects(boardRefresh(args), /board text file must be a regular file/));
  assert.deepEqual(requests, []);
});

for (const [kind, plant] of [['directory', file => fs.mkdirSync(file)], ['device', file => fs.symlinkSync('/dev/null', file)]]) {
  test(`board-refresh refuses a text file swapped for a ${kind} after its check`, async t => {
    const { f, args, requests } = boardRefreshCase(t);
    const statSync = fs.statSync;
    let swapped = false;
    fs.statSync = function swapping(target, ...rest) {
      const result = statSync.call(this, target, ...rest);
      if (!swapped && path.resolve(String(target)) === f.textFile) {
        swapped = true;
        fs.unlinkSync(f.textFile);
        plant(f.textFile);
      }
      return result;
    };
    try {
      await assert.rejects(boardRefresh(args), /board text file must be a regular file/);
    } finally {
      fs.statSync = statSync;
    }
    assert.equal(swapped, true);
    assert.deepEqual(requests, []);
  });
}
