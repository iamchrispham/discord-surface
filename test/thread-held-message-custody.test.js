'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { setup, drain, failChildLookup, leaveHeld, SUCCESSOR } = require('./thread-held-message-fixture');

const OPTIONS = { timeout: 12000 };
const intake = (f, message) => f.listeners.get('messageCreate')(message);
const heldReceipts = (live, threadId) => live.state.listReceiptsOfKind('intake-rejected')
  .map(row => JSON.parse(row.detail))
  .filter(row => row.deliveryChannelId === threadId && Object.hasOwn(row, 'heldGeneration'));

function fillThreadLimit(f) {
  for (let i = 0; i < 100; i++) {
    const thread = { ...f.makeChannel(String(2100 + i), f.child.type), ownerId: 'operator' };
    intake(f, f.message(String(3100 + i), thread));
  }
}

for (const change of ['none', 'unfenced', 'fenced']) {
  for (const restart of [false, true]) {
    test(`a hold ended at the thread limit with ${change} binding change and restart=${restart}`, OPTIONS, async t => {
      const f = setup(t);
      f.setActive([]);
      let live = f.reopen();
      await live.start();
      const restore = failChildLookup(f);
      const [trigger, held, later] = ['2201', '3001', '4001'].map(id => f.message(id));
      intake(f, held);
      await drain(live);
      const waiting = live.gateway.autoEnrollmentRetries.get(f.child.id).waiting;
      assert.deepEqual(waiting.map(item => item.id), [held.id]);
      assert.equal(readHeldThread(live.state, f.child.id)?.earliest, held.id);
      fillThreadLimit(f);
      assert.equal(readHeldThread(live.state, f.child.id), null);
      const retainedInMemory = waiting.map(item => item.id);
      assert.equal(f.logs.filter(line => line.includes(`evicted held thread ${f.child.id} `)).length, 1);
      await drain(live);
      restore();
      if (restart) await live.gateway.stop();
      let binding = live.state.getBinding(f.parent.id);
      if (change !== 'none') {
        binding = live.state.rebind({ ...binding, nativeId: SUCCESSOR },
          { intakeCutoff: change === 'fenced' ? '3002' : null });
      }
      if (restart) {
        live = f.reopen();
        await live.start();
      }
      if (change === 'fenced') await live.gateway.recoverTransport('fixture binding recovery');
      f.histories.set(f.child.id, [trigger, held, later]);
      intake(f, change === 'fenced' ? later : trigger);
      await drain(live);
      const expected = change === 'fenced' ? [later] : [trigger, held, later];
      assert.deepEqual(f.dispatched.map(row => [row.id, row.nativeId]),
        expected.map(message => [message.id, binding.nativeId]), f.logs.join('\n'));
      assert.deepEqual(heldReceipts(live, f.child.id), []);
      assert.deepEqual(retainedInMemory, []);
    });
  }
}

test('an evicted in-flight hold cannot supply the enrollment cutoff', OPTIONS, async t => {
  const f = setup(t);
  f.setActive([]);
  const live = f.reopen();
  await live.start();
  const fetch = f.client.channels.fetch;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.after(finish.resolve);
  f.client.channels.fetch = async id => {
    if (id !== f.child.id) return fetch(id);
    entered.resolve();
    await finish.promise;
    return f.child;
  };
  const old = f.message('3001');
  f.histories.set(f.child.id, [old]);
  intake(f, old);
  const waiting = live.gateway.autoEnrollments.get(f.child.id).waiting;
  await entered.promise;
  fillThreadLimit(f);
  assert.equal(readHeldThread(live.state, f.child.id), null);
  finish.resolve();
  await drain(live);
  assert.equal(live.state.getThreadEnrollment(f.child.id), null);
  assert.deepEqual(waiting, []);
  assert.deepEqual(f.dispatched, []);
});

for (const ending of ['unreadable record', 'disqualification', 'parent clear']) {
  for (const restart of [false, true]) {
    test(`${ending} returns a former hold to history with restart=${restart}`, OPTIONS, async t => {
      const f = setup(t);
      f.setActive([]);
      const old = f.message('2021');
      let live = await leaveHeld(f, old);
      t.mock.method(console, 'warn', () => {});
      if (ending === 'unreadable record') {
        live.state.db.prepare('UPDATE meta SET value=? WHERE key=?').run('unreadable', `held-thread:${f.child.id}`);
      } else if (ending === 'disqualification') {
        f.child.ownerId = 'someone else';
        f.listeners.get('threadCreate')(f.child, true);
        assert.equal(readHeldThread(live.state, f.child.id), null);
        f.child.ownerId = 'operator';
      } else {
        live.state.deactivateThreadEnrollments(f.parent.id, live.state.getBinding(f.parent.id));
      }
      if (restart) await live.gateway.stop();
      live.state.rebind({ ...live.state.getBinding(f.parent.id), nativeId: SUCCESSOR });
      if (restart) {
        live = f.reopen();
        await live.start();
      }
      const trigger = f.message('2020');
      f.histories.set(f.child.id, [trigger, old]);
      intake(f, trigger);
      await drain(live);
      assert.deepEqual(f.dispatched.map(message => [message.id, message.nativeId]),
        [[trigger.id, SUCCESSOR], [old.id, SUCCESSOR]]);
      assert.deepEqual(heldReceipts(live, f.child.id), []);
    });
  }
}

test('failed deletion keeps both copies until retirement commits', OPTIONS, async t => {
  const f = setup(t);
  f.setActive([]);
  const old = f.message('2021');
  const live = await leaveHeld(f, old);
  live.state.db.exec(`CREATE TEMP TRIGGER refuse_held_delete BEFORE DELETE ON meta
    WHEN OLD.key = 'held-thread:2000' BEGIN SELECT RAISE(FAIL, 'simulated delete failure'); END`);
  f.listeners.get('threadDelete')(f.child);
  assert.equal(readHeldThread(live.state, f.child.id)?.earliest, old.id);
  assert.equal(live.gateway.autoEnrollmentRetries.get(f.child.id)?.waiting[0]?.id, old.id);
  live.state.db.exec('DROP TRIGGER refuse_held_delete');
  f.listeners.get('threadDelete')(f.child);
  assert.equal(readHeldThread(live.state, f.child.id), null);
  assert.equal(live.gateway.autoEnrollmentRetries.has(f.child.id), false);
});
