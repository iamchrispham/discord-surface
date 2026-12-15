'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readHeldThread } = require('../dist/state/thread-enrollment/held-messages');
const { THREAD_RECEIPT_KINDS } = require('../src/state/thread-enrollment');
const { setup, drain, failChildLookup, leaveHeld, SUCCESSOR } = require('./thread-held-message-fixture');

const OPTIONS = { timeout: 12000 };
const intake = (f, message) => f.listeners.get('messageCreate')(message);
const heldReceipts = (live, threadId) => live.state.listReceiptsOfKind(THREAD_RECEIPT_KINDS.HELD_DROP)
  .map(row => JSON.parse(row.detail))
  .filter(row => row.deliveryChannelId === threadId);

function fillThreadLimit(f) {
  for (let i = 0; i < 100; i++) {
    const thread = { ...f.makeChannel(String(2100 + i), f.child.type), ownerId: 'operator' };
    intake(f, f.message(String(3100 + i), thread));
  }
}

for (const change of ['none', 'unfenced', 'fenced']) {
  for (const restart of [false, true]) {
    test(`an evicted record with ${change} binding change and restart=${restart}`, OPTIONS, async t => {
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
      const drop = !restart && change !== 'none';
      const expected = change === 'fenced' ? [later] : drop ? [trigger, later] : [trigger, held, later];
      assert.deepEqual(f.dispatched.map(row => [row.id, row.nativeId]),
        expected.map(message => [message.id, binding.nativeId]), f.logs.join('\n'));
      assert.deepEqual(heldReceipts(live, f.child.id).map(row => [row.discordId, row.reason]),
        drop ? [[held.id, change === 'fenced' ? 'before-intake-cutoff' : 'held-binding-generation-changed']] : []);
      assert.deepEqual(retainedInMemory, [held.id]);
    });
  }
}

test('an in-flight hold supplies the enrollment cutoff after eviction', OPTIONS, async t => {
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
  assert.ok(live.state.getThreadEnrollment(f.child.id));
  assert.deepEqual(waiting.map(item => item.id), [old.id]);
  assert.deepEqual(f.dispatched.map(item => item.id), [old.id]);
});

for (const loss of ['eviction', 'failed save']) {
  for (const marker of ['2010', '1990']) {
    for (const [change, order] of [
      ['unchanged', 'live'],
      ['unfenced', 'live'],
      ['unchanged', 'restart-before-change'],
      ['unfenced', 'restart-before-change'],
      ['unfenced', 'change-before-restart']
    ]) {
      test(`missing record by ${loss}, marker ${marker}, ${change}, ${order}`, OPTIONS, async t => {
        const f = setup(t, {}, {}, marker);
        f.setActive([]);
        let live = f.reopen();
        await live.start();
        const [held, wake, later] = (loss === 'eviction' ? ['3001', '4001', '4002'] : ['2021', '2030', '2031'])
          .map(id => f.message(id));
        const restore = failChildLookup(f);
        if (loss === 'failed save') {
          live.state.db.exec(`CREATE TEMP TRIGGER refuse_held_save BEFORE INSERT ON meta
            WHEN NEW.key = 'held-thread:2000' BEGIN SELECT RAISE(FAIL, 'simulated hold write failure'); END`);
        }
        intake(f, held);
        await drain(live);
        if (loss === 'eviction') {
          fillThreadLimit(f);
          await drain(live);
        } else {
          live.state.db.exec('DROP TRIGGER refuse_held_save');
          assert.ok(f.logs.some(line => line.includes('simulated hold write failure')));
        }
        assert.equal(readHeldThread(live.state, f.child.id), null);
        assert.equal(live.state.getThreadEnrollment(f.child.id), null);
        restore();

        if (order === 'restart-before-change') await live.gateway.stop();
        let binding = live.state.getBinding(f.parent.id);
        const heldGeneration = binding.generation;
        if (change === 'unfenced') {
          binding = live.state.rebind({ ...binding, nativeId: SUCCESSOR }, { intakeCutoff: null });
          assert.equal(binding.generation, heldGeneration + 1);
          assert.equal(live.state.getThreadBindingTransition(binding)?.intakeCutoff ?? null, null);
          live.state.ensureAutoEnrollmentMarker(f.parent.id, marker);
        }
        if (order === 'change-before-restart') await live.gateway.stop();
        if (order !== 'live') {
          live = f.reopen();
          await live.start();
        }

        f.histories.set(f.child.id, [held, wake, later]);
        intake(f, wake);
        await drain(live);
        const dropped = change === 'unfenced' && order === 'live';
        const includesHeld = !dropped && (order === 'live' || marker === '1990');
        const deliveries = f.dispatched.map(row => [row.id, row.generation]);
        const receipts = heldReceipts(live, f.child.id).map(row =>
          [row.discordId, row.reason, row.heldGeneration, row.generation]);
        assert.deepEqual(deliveries,
          (includesHeld ? [held, wake, later] : [wake, later]).map(message => [message.id, binding.generation]),
          f.logs.filter(line => line.includes(f.child.id)).join('\n'));
        assert.deepEqual(receipts, dropped ?
          [[held.id, 'held-binding-generation-changed', heldGeneration, binding.generation]] : []);
        if (order !== 'live') t.diagnostic(JSON.stringify({ deliveries, receipts }));
      });
    }
  }
}

for (const ending of ['unreadable record', 'disqualification', 'parent clear']) {
  for (const restart of [false, true]) {
    test(`${ending} leaves only live generation evidence with restart=${restart}`, OPTIONS, async t => {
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
        restart ? [[trigger.id, SUCCESSOR], [old.id, SUCCESSOR]] : [[trigger.id, SUCCESSOR]]);
      assert.deepEqual(heldReceipts(live, f.child.id).map(row => row.discordId), restart ? [] : [old.id]);
    });
  }
}

for (const [author, reason] of [
  [{ id: 'someone else', bot: false }, 'unauthorized-sender'],
  [{ id: 'another bot', bot: true }, 'bot-source']
]) {
  test(`a ${reason} arrival starts enrollment without dispatch`, OPTIONS, async t => {
    const f = setup(t);
    f.setActive([]);
    const live = f.reopen();
    await live.start();
    const message = { ...f.message('2021'), author };
    f.histories.set(f.child.id, [message]);
    assert.equal(live.state.getThreadEnrollment(f.child.id), null);

    intake(f, message);
    await drain(live);

    const enrollment = live.state.getThreadEnrollment(f.child.id);
    assert.equal(enrollment?.active, true);
    assert.equal(readHeldThread(live.state, f.child.id), null);
    assert.deepEqual(f.dispatched, []);
    const reasons = live.state.listReceiptsOfKind('intake-rejected')
      .map(row => JSON.parse(row.detail)).filter(row => row.discordId === message.id).map(row => row.reason);
    assert.deepEqual(reasons, [reason, reason]);
    t.diagnostic(JSON.stringify({ enrolled: enrollment.active, reasons, deliveries: [] }));
  });
}

test('thread deletion releases memory even if durable retirement fails', OPTIONS, async t => {
  const f = setup(t);
  f.setActive([]);
  const old = f.message('2021');
  const live = await leaveHeld(f, old);
  live.state.db.exec(`CREATE TEMP TRIGGER refuse_held_delete BEFORE DELETE ON meta
    WHEN OLD.key = 'held-thread:2000' BEGIN SELECT RAISE(FAIL, 'simulated delete failure'); END`);
  f.listeners.get('threadDelete')(f.child);
  assert.equal(readHeldThread(live.state, f.child.id)?.earliest, old.id);
  assert.equal(live.gateway.autoEnrollmentRetries.has(f.child.id), false);
  live.state.db.exec('DROP TRIGGER refuse_held_delete');
  f.listeners.get('threadDelete')(f.child);
  assert.equal(readHeldThread(live.state, f.child.id), null);
  assert.equal(live.gateway.autoEnrollmentRetries.has(f.child.id), false);
});
