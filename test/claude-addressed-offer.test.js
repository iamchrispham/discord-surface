'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listenerWakeFixture, acknowledgeNotifications } = require('./helpers/claude-reoffer-fixture.cjs');
const { postUnixJson, probeClaudeChannel } = require('../src/native');
const { CLAUDE_OFFER_TARGET_HEADER } = require('../dist/native/contracts');

const MESSAGE = '102';
const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const CHECKED = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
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

async function legacyTakeover(t, { checkedListenerSupportsAddresses, loseReply }) {
  const selected = [];
  const received = [];
  const addresses = [];
  let replacementInstance;
  let probes = 0;
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      probes += 1;
      const proof = await probeClaudeChannel(...args);
      return checkedListenerSupportsAddresses && !replacementInstance ? proof : { ...proof, capabilities: [] };
    },
    async post(endpoint, event, options) {
      if (event.messageId !== MESSAGE) return postUnixJson(endpoint, event, options);
      addresses.push(options.offerTarget);
      if (addresses.length > 1) return postUnixJson(endpoint, event, options);
      const listener = await f.replaceListener(notify(received));
      replacementInstance = listener.listenerInstanceId;
      listener.server.prependListener('request', request => {
        delete request.headers[CLAUDE_OFFER_TARGET_HEADER];
      });
      const reply = await postUnixJson(endpoint, event, options);
      assert.equal(reply.statusCode, 202);
      if (loseReply) throw Object.assign(new Error('response lost'), { wrote: true });
      return reply;
    }
  });
  await f.replaceListener(notify(selected));
  const { listenerInstanceId: target } = await f.listenerIdentity();
  submit(f);
  await f.trigger();
  assert.deepEqual(addresses, [target]);
  assert.deepEqual(selected, []);
  assert.deepEqual(received, [MESSAGE]);
  return {
    f, addresses, target, replacement: replacementInstance,
    probeCount: () => probes,
    messageNotifications: () => received.filter(id => id === MESSAGE)
  };
}

async function sendOtherNotifications(f, count) {
  for (let index = 200; index < 200 + count; index += 1) {
    const id = String(index);
    f.enqueue(id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    assert.equal((await f.gateway.providers.claude.dispatch(f.state.getMessage(id))).status, 'submitted');
    f.state.markSubmitted(id);
    assert.deepEqual(acknowledgeNotifications(f.state, [id]), [FIRST_ACK]);
  }
}

test('a legacy takeover after a capable check and lost reply is offered again', { timeout: 10000 }, async t => {
  for (const evict of [false, true]) {
    await t.test(evict ? 'after 64 other notifications' : 'after 63 other notifications', async subtest => {
      const { f, addresses, target, replacement, probeCount, messageNotifications } = await legacyTakeover(subtest, {
        checkedListenerSupportsAddresses: true, loseReply: true
      });
      assert.equal(probeCount(), 1, 'a capable check does not trigger a second identity check');
      const [receipt] = f.reofferOutcomes();
      assert.deepEqual([receipt.outcome, receipt.listenerInstanceId, receipt.verifiedAfterPost, receipt.recipientListenerInstanceId],
        ['uncertain', target, undefined, undefined]);

      await sendOtherNotifications(f, evict ? 64 : 63);
      await f.trigger();
      assert.deepEqual(addresses, [target, replacement]);
      assert.equal(probeCount(), 2);
      assert.deepEqual(messageNotifications(), evict ? [MESSAGE, MESSAGE] : [MESSAGE]);
      assert.equal(f.reofferOutcomes().at(-1).outcome, evict ? 'submitted' : 'duplicate_suppressed');
      assert.deepEqual(acknowledgeNotifications(f.state, messageNotifications()), evict ? [FIRST_ACK, DUPLICATE_ACK] : [FIRST_ACK]);
    });
  }
});

test('a legacy listener verified after a lost reply is skipped after cache eviction', { timeout: 10000 }, async t => {
  const { f, addresses, target, replacement, probeCount, messageNotifications } = await legacyTakeover(t, {
    checkedListenerSupportsAddresses: false, loseReply: true
  });
  assert.equal(probeCount(), 2);
  await sendOtherNotifications(f, 64);
  await f.trigger();
  assert.deepEqual(messageNotifications(), [MESSAGE]);
  assert.deepEqual(addresses, [target]);
  const [receipt] = f.reofferOutcomes();
  assert.deepEqual([receipt.outcome, receipt.listenerInstanceId, receipt.verifiedAfterPost], ['uncertain', target, replacement]);
});

test('a legacy listener that confirmed delivery is skipped after cache eviction', { timeout: 10000 }, async t => {
  const { f, addresses, target, replacement, probeCount, messageNotifications } = await legacyTakeover(t, {
    checkedListenerSupportsAddresses: false, loseReply: false
  });
  assert.equal(probeCount(), 1);
  await sendOtherNotifications(f, 64);
  await f.trigger();
  assert.deepEqual(messageNotifications(), [MESSAGE]);
  assert.deepEqual(addresses, [target]);
  const [receipt] = f.reofferOutcomes();
  assert.deepEqual([receipt.outcome, receipt.listenerInstanceId, receipt.recipientListenerInstanceId], ['submitted', target, replacement]);
});

test('receipt history scopes past offers to the correct listener and outcome', { timeout: 10000 }, async t => {
  const now = Date.now();
  const attempt = (listener = CHECKED) => ['attempt', listener];
  const outcome = (status, listener = CHECKED, extra = {}) => ['outcome', listener, { outcome: status, finishedAtMs: 0, ...extra }];
  const scenarios = [
    { name: 'a receipt for a prior generation is ignored', rows: [['attempt', CHECKED, { generation: 0 }]], eligible: true },
    { name: 'a later refusal does not clear two overlapping attempts', rows: [attempt(), attempt(), outcome('not_submitted')] },
    { name: 'a no-write result does not identify a recipient', rows: [outcome('not_submitted', OTHER, {
      verifiedAfterPost: CHECKED, recipientListenerInstanceId: CHECKED
    })], eligible: true },
    { name: 'a suppressed delivery closes the recipient even if the target differs', rows: [
      attempt(OTHER), outcome('duplicate_suppressed', OTHER, { recipientListenerInstanceId: CHECKED })
    ] },
    { name: 'uncertainty with an unexpected refusal marker does not delay other listeners', rows: [
      attempt(OTHER), outcome('uncertain', OTHER, { addressRefused: true, finishedAtMs: now })
    ], eligible: true },
    { name: 'an address refusal does not borrow a newer attempt to delay another listener', rows: [
      attempt(ORIGINAL), attempt(OTHER), outcome('not_submitted', ORIGINAL, { addressRefused: true, finishedAtMs: now })
    ], eligible: true },
    { name: 'another listener’s refusal does not clear an interrupted attempt', rows: [
      attempt(), attempt(OTHER), outcome('not_submitted', OTHER)
    ] },
    { name: 'a no-write result without its attempt does not delay an offer', rows: [
      outcome('not_submitted', CHECKED, { finishedAtMs: now })
    ], eligible: true },
    { name: 'an uncertain result keeps its target closed after the retry interval', rows: [attempt(), outcome('uncertain')] }
  ];
  for (const { name, rows, eligible } of scenarios) {
    await t.test(name, async subtest => {
      subtest.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
      const f = listenerWakeFixture(subtest);
      const received = [];
      const listener = await f.replaceListener(notify(received));
      listener.listenerInstanceId = CHECKED;
      submit(f);
      const { nativeId, generation } = f.state.getMessage(MESSAGE);
      for (const [kind, listenerInstanceId, extra] of rows) {
        f.state.receipt(MESSAGE, `claude-reoffer-${kind}`, { nativeId, generation, listenerInstanceId, ...extra });
      }
      await f.trigger();
      assert.deepEqual(received, eligible ? [MESSAGE] : []);
    });
  }
});

test('pickup during the identity check cancels the selected offer', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      const proof = await probeClaudeChannel(...args);
      assert.deepEqual(acknowledgeNotifications(f.state, [MESSAGE]), [FIRST_ACK]);
      return proof;
    }
  });
  const received = [];
  await f.replaceListener(notify(received));
  submit(f);
  await f.trigger();
  assert.deepEqual(received, []);
  assert.deepEqual(f.reofferOutcomes(), []);
});

test('stop while loading receipt history prevents a POST', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const received = [];
  await f.replaceListener(notify(received));
  submit(f);
  const listReceipts = f.state.listReceiptsOfKind.bind(f.state);
  t.mock.method(f.state, 'listReceiptsOfKind', (...args) => {
    if (args[0] === 'claude-reoffer-attempt') void f.wake.stop();
    return listReceipts(...args);
  });
  await f.trigger();
  assert.deepEqual(received, []);
  assert.deepEqual(f.reofferOutcomes(), []);
});

test('stop during a lost reply still records uncertainty without another identity check', { timeout: 10000 }, async t => {
  let probes = 0;
  const received = [];
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      probes += 1;
      return { ...await probeClaudeChannel(...args), capabilities: [] };
    },
    async post(...args) {
      assert.equal((await postUnixJson(...args)).statusCode, 202);
      void f.wake.stop();
      throw Object.assign(new Error('response lost'), { wrote: true });
    }
  });
  await f.replaceListener(notify(received));
  submit(f);
  await f.trigger();
  assert.equal(probes, 1);
  assert.deepEqual(received, [MESSAGE]);
  assert.deepEqual(f.reofferOutcomes().map(row => [row.outcome, row.verifiedAfterPost]), [['uncertain', undefined]]);
});

test('an ordinary no-write uses the current listener’s retry delay after two address refusals', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const received = [];
  let posts = 0;
  const f = listenerWakeFixture(t, {
    async post(...args) {
      posts += 1;
      if (posts <= 2) await f.replaceListener(notify(received));
      if (posts === 3) return { statusCode: 409, wrote: true };
      return postUnixJson(...args);
    }
  });
  await f.replaceListener(notify(received));
  submit(f);
  await f.trigger();
  f.elapse(1000);
  await f.wake.wait();
  f.elapse(2000);
  await f.wake.wait();
  assert.deepEqual(f.reofferOutcomes().map(row => row.addressRefused), [true, true, undefined]);
  f.elapse(999);
  await f.wake.wait();
  assert.deepEqual(received, []);
  f.elapse(1);
  await f.wake.wait();
  assert.deepEqual(received, [MESSAGE]);
  assert.equal(posts, 4);
});

test('a submitted dispatch never records a refusal marker', { timeout: 10000 }, async t => {
  const f = listenerWakeFixture(t);
  const provider = f.gateway.providers.claude;
  const dispatch = provider.dispatch.bind(provider);
  t.mock.method(provider, 'dispatch', async (...args) => ({ ...await dispatch(...args), offerAddressRefused: true }));
  const received = [];
  await f.replaceListener(notify(received));
  submit(f);
  await f.trigger();
  assert.deepEqual(received, [MESSAGE]);
  assert.deepEqual(f.reofferOutcomes().map(row => [row.outcome, row.addressRefused]), [['submitted', undefined]]);
});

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
  const instances = [CHECKED, OTHER];
  const offersAt = [];
  const probesAt = [];
  let elapsed = 0;
  const f = listenerWakeFixture(t, {
    async probe(...args) {
      probesAt.push(elapsed);
      return probeClaudeChannel(...args);
    },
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
  assert.deepEqual(probesAt, offersAt);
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
