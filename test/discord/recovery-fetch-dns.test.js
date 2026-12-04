const test = require('node:test');
const assert = require('node:assert/strict');

const { fixture: intakeFixture } = require('../helpers/intake-recovery-fixture');
const { fixture: threadFixture } = require('../issue-thread-fixture');
const { CODEX_VALIDATION_KINDS } = require('../../src/native');
const {
  RECOVERY_DNS_MARKER_PREFIX,
  classifyRecoveryFailure,
  failedDeliveryLookupState,
  failedThreadLookupState,
  isRetryableFetchBoundary,
  isRetryableHttp503Boundary,
  recoveryFetch,
  retryPendingBoundaryDetail
} = require('../../src/discord/recovery-fetch');

function dnsError(hostname = 'discord.com') {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname
  });
}

function fetchFailedDnsError(hostname = 'discord.com') {
  return new TypeError('fetch failed', { cause: dnsError(hostname) });
}

test('recoveryFetch marks supported DNS causes and preserves the transport cause', async () => {
  for (const transportError of [dnsError(), fetchFailedDnsError()]) {
    await assert.rejects(
      recoveryFetch(async () => { throw transportError; }),
      error => {
        assert.match(error.message, /^Discord DNS failure during recovery: /);
        assert.equal(error.cause, transportError);
        return true;
      }
    );
  }
});

test('DNS classification stays narrow and keeps existing precedence', async () => {
  const messageOnly = new Error('getaddrinfo ENOTFOUND discord.com');
  await assert.rejects(recoveryFetch(async () => { throw messageOnly; }), error => error === messageOnly);

  const wrongHost = dnsError('api.discord.com');
  await assert.rejects(recoveryFetch(async () => { throw wrongHost; }), error => error === wrongHost);

  const unsupportedCause = fetchFailedDnsError('api.discord.com');
  await assert.rejects(recoveryFetch(async () => { throw unsupportedCause; }), error => error === unsupportedCause);

  const http503 = Object.assign(dnsError(), { status: 503 });
  await assert.rejects(recoveryFetch(async () => { throw http503; }), error => {
    assert.match(error.message, /^Discord HTTP 503 during recovery: /);
    assert.equal(error.cause, http503);
    return true;
  });

  const auth = Object.assign(new Error('unauthorized'), { status: 401 });
  await assert.rejects(recoveryFetch(async () => { throw auth; }), error => error === auth);

  assert.equal(isRetryableFetchBoundary('unavailable', `${RECOVERY_DNS_MARKER_PREFIX}getaddrinfo ENOTFOUND discord.com`), true);
  assert.equal(isRetryableHttp503Boundary('unavailable', `${RECOVERY_DNS_MARKER_PREFIX}getaddrinfo ENOTFOUND discord.com`), false);
  assert.equal(classifyRecoveryFailure(messageOnly).detail, messageOnly.message);
  assert.equal(
    retryPendingBoundaryDetail('channel recovery', {
      state: 'unavailable', detail: `${RECOVERY_DNS_MARKER_PREFIX}getaddrinfo ENOTFOUND discord.com`
    }),
    'Discord recovery retry pending: channel recovery after DNS failure'
  );
});

test('DNS provenance never overrides auth or recovery control metadata', async () => {
  const authDirect = Object.assign(dnsError(), { status: 401 });
  const authFetch = Object.assign(fetchFailedDnsError(), { status: 401 });
  const authCause = fetchFailedDnsError();
  authCause.cause.status = 401;
  for (const transportError of [authDirect, authFetch, authCause]) {
    await assert.rejects(
      recoveryFetch(async () => { throw transportError; }),
      error => error === transportError
    );
  }

  for (const recoveryKind of [CODEX_VALIDATION_KINDS.DEADLINE, CODEX_VALIDATION_KINDS.STOPPED, 'stale', 'cancelled']) {
    const direct = Object.assign(dnsError(), { recoveryKind });
    const fetchFailed = fetchFailedDnsError();
    fetchFailed.recoveryKind = recoveryKind;
    const cause = fetchFailedDnsError();
    cause.cause.recoveryKind = recoveryKind;
    for (const transportError of [direct, fetchFailed, cause]) {
      await assert.rejects(
        recoveryFetch(async () => { throw transportError; }),
        error => error === transportError
      );
    }
  }
});

test('recovery control metadata is never rewrapped as a retryable HTTP 503', async () => {
  for (const recoveryKind of [CODEX_VALIDATION_KINDS.DEADLINE, CODEX_VALIDATION_KINDS.STOPPED, 'stale', 'cancelled']) {
    const control = Object.assign(new Error('Service Unavailable'), { status: 503, recoveryKind });
    await assert.rejects(recoveryFetch(async () => { throw control; }), error => error === control);
  }
});

for (const { id, kind, label } of [
  { id: '1000', kind: 'channel', label: 'parent channel' },
  { id: '1000', kind: 'history', label: 'parent history' },
  { id: '2000', kind: 'channel', label: 'adopted child channel' },
  { id: '2000', kind: 'history', label: 'adopted child history' }
]) {
  test(`${label} DNS failure retries after SQLite reopen with cursor intact`, { timeout: 5000 }, async t => {
    const f = intakeFixture(t);
    f.fail({ id, kind, error: dnsError() });
    await f.recover();
    assert.equal(f.boundary(id).state, 'unavailable');
    assert.match(f.boundary(id).detail, /^Discord DNS failure during recovery: /);
    assert.equal(f.cursor(id), '100');

    await f.reopen();
    f.fail(null);
    f.calls.length = 0;
    await f.recover();
    assert.ok(
      f.calls.some(call => call.id === id && call.kind === kind),
      'healthy recovery skipped the fresh fetch after database reopen'
    );
    assert.equal(f.boundary(id).state, 'ready');
    assert.equal(f.cursor(id), '100');
  });
}

test('raw legacy DNS text stays held across reopen and a healthy recovery', { timeout: 5000 }, async t => {
  const f = intakeFixture(t);
  f.fail({ id: '1000', kind: 'channel', error: new Error('getaddrinfo ENOTFOUND discord.com') });
  await f.recover();
  assert.equal(f.boundary('1000').state, 'unavailable');
  assert.equal(f.boundary('1000').detail, 'getaddrinfo ENOTFOUND discord.com');

  await f.reopen();
  f.fail(null);
  f.calls.length = 0;
  await f.recover();
  assert.equal(f.calls.filter(call => call.id === '1000' && call.kind === 'channel').length, 0);
  assert.equal(f.boundary('1000').state, 'unavailable');
  assert.equal(f.boundary('1000').detail, 'getaddrinfo ENOTFOUND discord.com');
  assert.equal(f.cursor('1000'), '100');
});

for (const id of ['1000', '2000']) {
  for (const kind of ['channel', 'history']) {
    test(`${id} DNS retry keeps a newer gap written during the ${kind} fetch`, { timeout: 5000 }, async t => {
      const f = intakeFixture(t);
      f.fail({ id, kind: 'channel', error: dnsError() });
      await f.recover();
      assert.match(f.boundary(id).detail, /^Discord DNS failure during recovery: /);
      f.fail(null);
      let retryMarker = null;
      const inject = () => {
        if (retryMarker) return;
        retryMarker = f.boundary(id);
        const owner = f.state.getBinding('1000');
        if (id === '1000') f.state.markIntakeBoundary(id, 'gap', 'newer unresolved custody', '101', '110', owner);
        else f.state.markThreadBoundary(id, 'gap', 'newer unresolved custody', '101', '110', owner);
      };
      if (kind === 'channel') {
        const fetch = f.gateway.client.channels.fetch.bind(f.gateway.client.channels);
        f.gateway.client.channels.fetch = async channelId => {
          const value = await fetch(channelId);
          if (channelId === id) inject();
          return value;
        };
      } else {
        const fetch = f.gateway.fetchHistory.bind(f.gateway);
        f.gateway.fetchHistory = async (channel, options) => {
          const value = await fetch(channel, options);
          if (channel.id === id) inject();
          return value;
        };
      }
      await f.recover();
      assert.ok(retryMarker, 'the DNS retry never reached the fetch');
      assert.equal(retryMarker.state, 'pending');
      assert.match(retryMarker.detail, / after DNS failure$/);
      assert.equal(f.boundary(id).state, 'gap', 'the DNS retry overwrote a newer gap');
      assert.equal(f.boundary(id).detail, 'newer unresolved custody');
      assert.equal(f.dispatched.length, 0);
    });
  }
}

for (const kind of ['channel', 'history']) {
  test(`pre-adoption child ${kind} DNS failure retries without widening HTTP 503 handling`, { timeout: 5000 }, async t => {
    const f = intakeFixture(t, { adoptThread: false });
    f.fail({ id: '2000', kind, error: dnsError() });
    await f.recover();
    assert.equal(f.boundary('2000').state, 'unavailable');
    assert.match(f.boundary('2000').detail, /^Discord DNS failure during recovery: /);
    assert.equal(f.cursor('2000'), null);

    await f.reopen();
    f.fail(null);
    f.calls.length = 0;
    await f.recover();
    assert.ok(
      f.calls.some(call => call.id === '2000' && call.kind === kind),
      'healthy pre-adoption recovery skipped the fresh fetch after database reopen'
    );
    assert.equal(f.boundary('2000').state, 'ready');
    assert.equal(f.cursor('2000'), '0');
  });
}

function acceptChildMessage(f, id = '101') {
  const message = { ...f.message(id, '2000'), authorId: 'operator', isBot: false, attachments: [] };
  assert.equal(f.state.acceptDiscordMessage(message, { expectedBinding: f.state.getBinding('1000') }).accepted, true);
}

test('pre-adoption child outbound lookup DNS failure records the retryable unavailable state', { timeout: 5000 }, async t => {
  const f = intakeFixture(t, { adoptThread: false });
  acceptChildMessage(f);
  f.fail({ id: '2000', kind: 'channel', error: dnsError() });

  await assert.rejects(f.gateway.threadDeliveryMessage({ id: '101', channelId: '2000' }), error => {
    assert.equal(error.outcome, 'not_sent');
    assert.match(error.message, /^Discord DNS failure during recovery: /);
    return true;
  });
  assert.equal(f.boundary('2000').state, 'unavailable');
  assert.match(f.boundary('2000').detail, /^Discord DNS failure during recovery: /);
  assert.equal(f.state.getMessage('101').state, 'accepted');

  f.fail(null);
  f.calls.length = 0;
  await f.recover();
  assert.ok(
    f.calls.some(call => call.id === '2000' && call.kind === 'channel'),
    'recovery skipped the fresh child lookup after the outbound DNS failure'
  );
  assert.doesNotMatch(f.boundary('2000').detail || '', /^Discord DNS failure during recovery: /);
  assert.equal(f.state.getMessage('101').state, 'accepted');
});

for (const { name, failure, rejection, expected } of [
  {
    name: 'HTTP 503 lookup failure holds both sites pending',
    failure: { status: 503 },
    rejection: { message: /^Discord HTTP 503 during recovery: / },
    expected: { recovery: 'pending', outbound: 'pending' }
  },
  {
    name: 'DNS lookup failure records unavailable at both sites',
    failure: { error: dnsError() },
    rejection: { message: `${RECOVERY_DNS_MARKER_PREFIX}getaddrinfo ENOTFOUND discord.com` },
    expected: { recovery: 'unavailable', outbound: 'unavailable' }
  },
  {
    name: 'deadline lookup failure keeps the split #113 made and issue 320 E3 preserves: recovery unavailable, outbound pending',
    failure: { error: Object.assign(new Error('lookup deadline'), { recoveryKind: CODEX_VALIDATION_KINDS.DEADLINE }) },
    rejection: { message: 'lookup deadline', recoveryKind: CODEX_VALIDATION_KINDS.DEADLINE },
    expected: { recovery: 'unavailable', outbound: 'pending' }
  }
]) {
  test(`pre-adoption child ${name}`, { timeout: 5000 }, async t => {
    const recovery = intakeFixture(t, { adoptThread: false });
    recovery.fail({ id: '2000', kind: 'channel', ...failure });
    await recovery.recover();

    const outbound = intakeFixture(t, { adoptThread: false });
    acceptChildMessage(outbound);
    outbound.fail({ id: '2000', kind: 'channel', ...failure });
    await assert.rejects(outbound.gateway.threadDeliveryMessage({ id: '101', channelId: '2000' }), rejection);

    assert.deepEqual(
      { recovery: recovery.boundary('2000').state, outbound: outbound.boundary('2000').state },
      expected
    );
  });
}

test('outbound reply lookup holds custody on DNS failure and sends after later success', async t => {
  const f = threadFixture(t);
  f.ready();
  const stored = f.state.acceptDiscordMessage({
    ...f.message('101'), authorId: 'operator', isBot: false, attachments: []
  }, { expectedBinding: f.state.getBinding(f.parent.id) }).message;
  const originalFetch = f.client.channels.fetch;
  const transportError = dnsError();
  let fail = true;
  f.client.channels.fetch = async id => {
    if (fail && id === f.child.id) throw transportError;
    return originalFetch(id);
  };

  await assert.rejects(
    f.gateway.sendReply(stored, { id: '101', replyText: 'answer', replyNonce: 'reply-101' }),
    error => {
      assert.equal(error.outcome, 'not_sent');
      assert.match(error.message, /^Discord DNS failure during recovery: /);
      assert.equal(error.cause, transportError);
      return true;
    }
  );
  assert.equal(f.sends.length, 0);
  assert.equal(f.state.getMessage('101').state, 'accepted');
  assert.equal(f.state.getThreadEnrollment(f.child.id).state, 'unavailable');

  fail = false;
  await f.gateway.sendReply(f.state.getMessage('101'), { id: '101', replyText: 'answer', replyNonce: 'reply-101' });
  assert.equal(f.sends.length, 1);
  assert.equal(f.state.getMessage('101').state, 'accepted');
});

const NON_ERROR_REJECTIONS = [
  { label: 'a string carrying a DNS marker', value: `${RECOVERY_DNS_MARKER_PREFIX}getaddrinfo ENOTFOUND discord.com` },
  { label: 'undefined', value: undefined },
  { label: 'null', value: null },
  { label: 'a plain object', value: { reason: 'lookup refused' } }
];

function rejectChildLookup(f, value) {
  const fetch = f.gateway.client.channels.fetch;
  f.gateway.client.channels.fetch = async id => {
    if (id !== '2000') return fetch(id);
    f.calls.push({ kind: 'channel', id });
    throw value;
  };
  return () => { f.gateway.client.channels.fetch = fetch; };
}

async function assertHeldUnavailable(f) {
  const held = f.boundary('2000');
  assert.equal(held.state, 'unavailable');
  assert.equal(typeof held.detail, 'string');
  assert.equal(isRetryableFetchBoundary('unavailable', held.detail), false);
  f.calls.length = 0;
  await f.recover();
  assert.equal(f.calls.filter(call => call.id === '2000').length, 0, 'recovery retried a thread held unavailable');
  assert.deepEqual(f.boundary('2000'), held);
}

const OUTBOUND_LOOKUPS = [
  { entry: 'reconciliation', run: f => f.gateway.reconcilePending(undefined, {}) },
  {
    entry: 'delivery',
    run: f => assert.rejects(f.gateway.threadDeliveryMessage({ id: '101', channelId: '2000' }), error => error.outcome === 'not_sent')
  }
];

for (const adoptThread of [false, true]) {
  for (const { label, value } of NON_ERROR_REJECTIONS) {
    for (const { entry, run } of OUTBOUND_LOOKUPS) {
      test(`${adoptThread ? 'adopted' : 'pre-adoption'} child outbound ${entry} lookup rejected with ${label} records unavailable`, { timeout: 5000 }, async t => {
        const f = intakeFixture(t, { adoptThread });
        acceptChildMessage(f);
        const restore = rejectChildLookup(f, value);
        await run(f);
        restore();
        assert.ok(f.calls.some(call => call.id === '2000'), 'the outbound lookup never reached the child');
        assert.equal(f.state.getMessage('101').state, 'accepted');
        assert.equal(f.dispatched.length, 0);
        await assertHeldUnavailable(f);
      });
    }

    test(`${adoptThread ? 'adopted' : 'pre-adoption'} child recovery lookup rejected with ${label} records unavailable`, { timeout: 5000 }, async t => {
      const f = intakeFixture(t, { adoptThread });
      const restore = rejectChildLookup(f, value);
      await f.recover();
      restore();
      await assertHeldUnavailable(f);
    });
  }
}

test('both lookup-state functions record unavailable for a detail with no marker, whatever its type', () => {
  for (const adoptedAt of [null, '2026-01-01T00:00:00.000Z']) {
    for (const detail of [undefined, null, 503, { message: 'Discord HTTP 503 during recovery: x' }, 'lookup refused']) {
      assert.equal(failedThreadLookupState({ adoptedAt }, detail), 'unavailable');
      assert.equal(failedDeliveryLookupState({ adoptedAt }, detail), 'unavailable');
    }
  }
});

function seedReplyReady(f, id) {
  const message = f.message(id, '1000');
  assert.equal(f.state.acceptDiscordMessage({ ...message, authorId: 'operator', isBot: false }).accepted, true);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  assert.equal(f.state.markSubmitted(id).state, 'submitted');
  const stored = f.state.getMessage(id);
  f.state.recordNativeReply({
    provider: stored.provider,
    messageId: stored.id,
    nativeId: stored.nativeId,
    generation: stored.generation,
    text: 'saved reply'
  });
}

test('pending reply reconciliation keeps reply custody on DNS failure and retries later', { timeout: 5000 }, async t => {
  const f = intakeFixture(t);
  seedReplyReady(f, '101');
  f.enableDelivery();
  f.gateway.sendAcknowledgment = async () => {};
  f.fail({ id: '1000', kind: 'channel', error: dnsError() });

  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  assert.equal(f.state.getMessage('101').state, 'reply_ready');
  assert.equal(f.replies.length, 0);
  assert.equal(f.dispatched.length, 0);

  f.fail(null);
  f.calls.length = 0;
  await f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true });
  assert.equal(f.state.getMessage('101').state, 'replied');
  assert.equal(f.replies.length, 1);
  assert.ok(f.calls.some(call => call.id === '1000' && call.kind === 'channel'));
  assert.equal(f.dispatched.length, 0);
});
