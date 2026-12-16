'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { main } = require('../src/cli');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const messageId = '1001';
const conductor = { conductorId: 'status-conductor', repoKey: 'fixture/repo' };

function handoff(f) {
  return { channelId: f.parent.id, provider: 'codex', fromNativeId: NATIVE, fromGeneration: 1,
    nativeId: SUCCESSOR, workspace: f.dir, intakeCutoff: '1000', handoffId: 'status-handoff' };
}

const releases = {
  unbind: f => f.state.unbindWithReport(f.parent.id),
  ordinary: f => f.state.handoffOrdinary({ ...handoff(f), sessionRoot: f.dir,
    identity: { sessionId: SUCCESSOR, threadId: SUCCESSOR },
    nativeProof: { file: path.join(f.dir, 'successor.jsonl'), sessionId: SUCCESSOR,
      threadId: SUCCESSOR, workspace: f.dir, sessionRoot: f.dir } }),
  conductor: f => f.state.handoffConductor({ ...handoff(f), ...conductor }),
  carry: f => f.state.handoffConductor({ ...handoff(f), ...conductor, carryAcceptedHuman: true })
};

async function cliStatus(t, f, flags) {
  let text = '';
  const argv = process.argv;
  const capture = t.mock.method(process.stdout, 'write', chunk => { text += chunk; return true; });
  try {
    process.argv = [...argv.slice(0, 2), 'status', '--state-dir', f.dir, '--db',
      path.join(f.dir, 'surface.sqlite'), ...flags];
    await main();
  } finally {
    process.argv = argv;
    capture.mock.restore();
  }
  return JSON.parse(text);
}

for (const [route, release] of Object.entries(releases)) {
  for (const [field, column, damage, repaired] of [
    ['nativeId', 'native_id', 'CAST(native_id AS BLOB)', SUCCESSOR],
    ['generation', 'generation', '9007199254740993', 2]
  ]) {
    test(`${route} status keeps the released ${field} immediately and after repair`, async t => {
      const ordinary = route === 'ordinary';
      const f = fixture(t, {}, ordinary || route === 'unbind' ? {} : conductor, { ordinary });
      const event = f.message(messageId, f.parent);
      assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
      f.state.db.prepare(`UPDATE messages SET ${column}=${damage} WHERE discord_id=?`).run(messageId);
      assert.equal((await f.gateway.consumer.intakeMessage(event)).reason, 'stored-message-unreadable');

      const receiptOutsideWindow = route === 'unbind' && field === 'nativeId';
      if (receiptOutsideWindow) {
        f.state.receipt(messageId, 'accepted-not-executed', {
          nativeId: SUCCESSOR, generation: 2, evidenceScope: 'fixture manual resolution'
        });
      }
      assert.equal(release(f).setAsideMessageCount, 1);
      if (receiptOutsideWindow) {
        f.state.transaction(() => {
          for (let i = 0; i < 200; i++) f.state.receipt(null, 'fixture', {});
        });
      }

      const before = [await cliStatus(t, f, []), await cliStatus(t, f, ['--all'])];
      f.state.db.prepare(`UPDATE messages SET ${column}=? WHERE discord_id=?`).run(repaired, messageId);
      assert.equal(f.state.getMessage(messageId)[field], repaired);
      const after = [await cliStatus(t, f, []), await cliStatus(t, f, ['--all'])];
      if (receiptOutsideWindow) {
        assert.equal(before[0].receipts.some(receipt => receipt.kind === 'accepted-not-executed'), false);
        assert.equal(before[1].receipts.filter(receipt => receipt.kind === 'accepted-not-executed').length, 2);
      }
      const expected = [{ messageId, channelId: f.parent.id, provider: 'codex', nativeId: NATIVE, generation: 1 }];
      assert.deepEqual({
        before: before.map(status => status.setAsideMessageBindings),
        after: after.map(status => status.setAsideMessageBindings)
      }, { before: [expected, expected], after: [expected, expected] });
    });
  }
}
