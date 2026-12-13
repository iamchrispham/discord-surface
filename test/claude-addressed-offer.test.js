'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listenerWakeFixture, acknowledgeNotifications } = require('./helpers/claude-reoffer-fixture.cjs');
const { postUnixJson, probeClaudeChannel } = require('../src/native');

const MESSAGE = '102';
const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const FIRST_ACK = { recorded: true, duplicate: false };
const DUPLICATE_ACK = { recorded: false, duplicate: true };

function submit(f) {
  f.enqueue(MESSAGE);
  assert.equal(f.state.claimDispatch(MESSAGE).claimed, true);
  assert.equal(f.state.markSubmitted(MESSAGE, null, null, ORIGINAL).state, 'submitted');
}

function notify(received) {
  return async event => received.push(event.params.meta.messageId);
}

for (const { label, lostOffer, legacyProbe } of [
  { label: 'two replacements around a lost offer leave the last listener eligible', lostOffer: true },
  { label: 'a replacement after a lost 202 receives the next offer' },
  { label: 'a capable replacement after a legacy probe and lost 202 receives the next offer', legacyProbe: true }
]) {
  test(label, { timeout: 10000 }, async t => {
    const target = [];
    const intermediate = [];
    const last = [];
    const addresses = [];
    let probes = 0;
    const f = listenerWakeFixture(t, {
      async probe(...args) {
        probes += 1;
        const proof = await probeClaudeChannel(...args);
        return legacyProbe && probes === 1 ? { ...proof, capabilities: [] } : proof;
      },
      async post(...args) {
        addresses.push(args[2]?.offerTarget);
        if (addresses.length > 1) return postUnixJson(...args);
        if (lostOffer) {
          await f.replaceListener(notify(intermediate));
        } else {
          assert.equal((await postUnixJson(...args)).statusCode, 202);
        }
        await f.replaceListener(notify(last));
        throw Object.assign(new Error('response lost'), { wrote: true });
      }
    });
    await f.replaceListener(notify(target));
    const { listenerInstanceId: firstInstance } = await f.listenerIdentity();
    submit(f);

    await f.trigger();
    assert.deepEqual(addresses, [firstInstance]);
    const [unconfirmed] = f.reofferOutcomes();
    assert.equal(unconfirmed.outcome, 'uncertain');
    assert.equal(unconfirmed.listenerInstanceId, firstInstance);

    const { listenerInstanceId: lastInstance } = await f.listenerIdentity();
    await f.trigger();
    assert.deepEqual(addresses, [firstInstance, lastInstance]);
    assert.equal(probes, legacyProbe ? 3 : 2);
    assert.deepEqual(target, lostOffer ? [] : [MESSAGE]);
    assert.deepEqual(intermediate, []);
    assert.deepEqual(last, [MESSAGE]);
    assert.deepEqual(acknowledgeNotifications(f.state, target), lostOffer ? [] : [FIRST_ACK]);
    assert.deepEqual(acknowledgeNotifications(f.state, intermediate), []);
    assert.deepEqual(acknowledgeNotifications(f.state, last), lostOffer ? [FIRST_ACK] : [DUPLICATE_ACK]);
  });
}

test('address refusal survives a restart and schedules one notification to the attached listener', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const selected = [];
  const replacement = [];
  const replies = [];
  const f = listenerWakeFixture(t, {
    async post(...args) {
      if (replies.length === 0) await f.replaceListener(notify(replacement));
      const reply = await postUnixJson(...args);
      replies.push(reply);
      return reply;
    }
  });
  await f.replaceListener(notify(selected));
  submit(f);

  await f.trigger();
  assert.deepEqual(replies.map(reply => [reply.statusCode, reply.offerAddressRefused]), [[409, true]]);
  assert.deepEqual(selected, []);
  assert.deepEqual(replacement, []);
  assert.deepEqual(f.reofferOutcomes().map(row => [row.outcome, row.addressRefused]), [['not_submitted', true]]);
  await f.wake.stop();
  const restarted = f.createWake();
  restarted.start();
  await restarted.wait();
  f.elapse(999);
  await restarted.wait();
  assert.equal(replies.length, 1);
  f.elapse(1);
  await restarted.wait();

  assert.deepEqual(replies.map(reply => [reply.statusCode, reply.offerAddressRefused]), [[409, true], [202, undefined]]);
  assert.deepEqual(selected, []);
  assert.deepEqual(replacement, [MESSAGE]);
  assert.deepEqual(acknowledgeNotifications(f.state, selected), []);
  assert.deepEqual(acknowledgeNotifications(f.state, replacement), [FIRST_ACK]);
});

test('alternating listeners cannot bypass the address refusal backoff', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const received = [[], []];
  const instances = [ORIGINAL.replace(/^1/, '2'), ORIGINAL.replace(/^1/, '3')];
  const offersAt = [];
  let elapsed = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      const index = (offersAt.length + 1) % 2;
      const next = await f.replaceListener(notify(received[index]));
      next.listenerInstanceId = instances[index];
      offersAt.push(elapsed);
      const reply = await postUnixJson(...args);
      assert.equal(reply.offerAddressRefused, true);
      return reply;
    }
  });
  const first = await f.replaceListener(notify(received[0]));
  first.listenerInstanceId = instances[0];
  submit(f);
  await f.trigger();
  for (let second = 1; second <= 600; second += 1) {
    elapsed = second;
    f.elapse(1000);
    await f.wake.wait();
  }
  assert.deepEqual(offersAt, [0, 1, 3, 7, 15, 31, 63, 123, 183, 243, 303, 363, 423, 483, 543]);
  assert.equal(f.reofferOutcomes().length, 2);
  assert.deepEqual(received, [[], []]);
  assert.deepEqual(received.map(ids => acknowledgeNotifications(f.state, ids)), [[], []]);
});

test('empty, invalid and long addresses refuse before notification', { timeout: 10000 }, async t => {
  const received = [];
  const f = listenerWakeFixture(t);
  await f.replaceListener(notify(received));
  submit(f);
  const provider = f.gateway.providers.claude;
  const message = f.state.getMessage(MESSAGE);
  for (const offerTarget of ['', 'invalid', 'a'.repeat(1024)]) {
    const outcome = await provider.dispatch(message, { offerTarget });
    assert.deepEqual([outcome.status, outcome.offerAddressRefused, outcome.refusal, outcome.duplicateSuppressed],
      ['not_submitted', true, undefined, undefined]);
  }
  assert.deepEqual(received, []);
  const { listenerInstanceId } = await f.listenerIdentity();
  const accepted = await provider.dispatch(message, { offerTarget: listenerInstanceId });
  assert.equal(accepted.status, 'submitted');
  assert.deepEqual(received, [MESSAGE]);
  assert.deepEqual(acknowledgeNotifications(f.state, received), [FIRST_ACK]);
});

test('a reply cut off after its headers leaves delivery uncertain', { timeout: 10000 }, async t => {
  const received = [];
  const f = listenerWakeFixture(t);
  const listener = await f.replaceListener(notify(received));
  const { listenerInstanceId } = await f.listenerIdentity();
  submit(f);
  listener.server.prependOnceListener('request', (_request, response) => {
    response.end = () => {
      response.write('incomplete', () => response.socket.destroy());
      return response;
    };
  });
  const outcome = await f.gateway.providers.claude.dispatch(f.state.getMessage(MESSAGE), {
    offerTarget: listenerInstanceId
  });
  assert.equal(outcome.status, 'uncertain');
  assert.deepEqual(received, [MESSAGE]);
  assert.deepEqual(acknowledgeNotifications(f.state, received), [FIRST_ACK]);
});
