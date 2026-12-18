const { waitForRecoveryOperation } = require('../discord');
const { CODEX_VALIDATION_KINDS } = require('../native');
const {
  caughtMessage, caughtReader, classifyDiscordRecoveryResponse, isDiscordTransportFailure
} = require('../discord/recovery-fetch');
const { withRequestSignal } = require('../discord/rate-limit-wait');

const DISCORD_UNKNOWN_MEMBER = 10007;
const OPERATOR_MEMBERSHIP = Object.freeze({
  ADDED: 'added', ADD_SENT: 'add-sent', ALREADY_MEMBER: 'already-member', NOT_ADDED: 'not-added'
});
const REOPEN = Object.freeze({ NOT_ATTEMPTED: 'not-attempted', CONFIRMED: 'confirmed', UNKNOWN: 'unknown' });
const REQUEST = Object.freeze({ MEMBER: 'member-read', THREAD: 'thread-read', REOPEN: 'reopen', ADD: 'add' });
const REQUEST_OUTCOME = Object.freeze({
  [REQUEST.MEMBER]: 'the command could not check operator membership',
  [REQUEST.THREAD]: 'the command could not check whether the thread was active',
  [REQUEST.REOPEN]: 'the thread may or may not be active',
  [REQUEST.ADD]: 'the operator may or may not be a member'
});

async function isOperatorMember(thread, operatorId, signal) {
  try {
    await withRequestSignal(signal, () => thread.members.fetch({ member: operatorId, force: true }));
    return true;
  } catch (error) {
    const read = caughtReader(error);
    if (read('status') !== 404 || read('code') !== DISCORD_UNKNOWN_MEMBER) throw error;
    return false;
  }
}

function isPassingMembershipReadFailure(error, read) {
  const { invalidRequest, missingChannel, rateLimit } = classifyDiscordRecoveryResponse(error, read);
  if (missingChannel || (invalidRequest && !rateLimit)) return false;
  if (rateLimit) return true;
  const status = read('status') ?? read('statusCode') ?? caughtReader(read('response'))('status');
  if (typeof status === 'number') return status >= 500 && status < 600;
  return isDiscordTransportFailure(error) || ['AbortError', 'TimeoutError'].includes(read('name'));
}

async function sendWithAuthority(client, { method, route, signal, assertBound, deadline, action = 'open', attempt = {} }, send) {
  const options = client.rest?.options;
  const makeRequest = options?.makeRequest;
  if (typeof makeRequest !== 'function') return send();
  // The SDK's retry wait ignores cancellation. Keep the guard until the write settles.
  options.makeRequest = async (url, init) => {
    if (init.method !== method || !new URL(url).pathname.endsWith(route)) {
      return makeRequest.call(options, url, init);
    }
    attempt.awaitingRetry = false;
    try {
      if (signal.aborted) throw new Error(`Ticket thread ${action} stopped`);
      assertBound();
      if (Date.now() >= deadline) throw new Error(`Ticket thread ${action} deadline exceeded`);
    } catch (error) {
      attempt.stopReason = caughtMessage(error);
      throw error;
    }
    attempt.dispatched = true;
    const priorMayHaveApplied = attempt.mayHaveApplied;
    attempt.mayHaveApplied = true;
    const requestSignal = init.signal ? AbortSignal.any([init.signal, signal]) : signal;
    const response = await makeRequest.call(options, url, { ...init, signal: requestSignal });
    if (response.status === 429) {
      attempt.mayHaveApplied = priorMayHaveApplied;
      attempt.awaitingRetry = true;
    }
    return response;
  };
  try {
    return await send();
  } finally {
    attempt.awaitingRetry = false;
    options.makeRequest = makeRequest;
  }
}

async function addTicketThreadOperator(client, thread, operatorId, { PermissionFlagsBits, Routes }, {
  signal, deadline, assertBound, onAddRetryDeadline
}) {
  let reopen = REOPEN.NOT_ATTEMPTED;
  let request;
  let localDeadline;
  let membershipReadFailure;
  let addDeadline;
  const add = { dispatched: false, mayHaveApplied: false, stopReason: undefined, awaitingRetry: false };
  const result = (status, reason) => reason === undefined ? { status, reopen } : { status, reopen, reason };
  const notAdded = reason => result(OPERATOR_MEMBERSHIP.NOT_ADDED, reason);
  const assertCurrent = nextWrite => {
    signal.throwIfAborted();
    assertBound();
    if (Date.now() >= deadline) {
      localDeadline = `Ticket thread open deadline exceeded. No ${nextWrite} request was sent.`;
      throw new Error(localDeadline);
    }
  };
  const checkMembership = async waitSignal => {
    request = REQUEST.MEMBER;
    try {
      return await isOperatorMember(thread, operatorId, waitSignal);
    } catch (error) {
      const read = caughtReader(error);
      if (!isPassingMembershipReadFailure(error, read)) throw error;
      membershipReadFailure = { cause: error, reason: `Could not check operator membership (${caughtMessage(error, read)}).` };
      return undefined;
    }
  };

  try {
    return await waitForRecoveryOperation(async waitSignal => {
      if (await checkMembership(waitSignal)) return result(OPERATOR_MEMBERSHIP.ALREADY_MEMBER);

      signal.throwIfAborted();
      request = REQUEST.THREAD;
      thread = await withRequestSignal(waitSignal, () => client.channels.fetch(thread.id, { force: true }));
      if (!thread) return notAdded('Discord did not return the ticket thread. Open the ticket again to check.');
      if (membershipReadFailure && thread.archived !== false) {
        request = REQUEST.MEMBER;
        throw membershipReadFailure.cause;
      }
      const permissions = thread.permissionsFor?.(client.user);
      if (!permissions?.has(PermissionFlagsBits.SendMessagesInThreads)) {
        return notAdded('Adding the operator to the thread requires the Send Messages in Threads permission');
      }
      if (thread.archived === true) {
        if (thread.locked === true && !permissions.has(PermissionFlagsBits.ManageThreads)) {
          return notAdded('Reopening a locked ticket thread requires the Manage Threads permission');
        }
        assertCurrent('reopen');
        request = REQUEST.REOPEN;
        reopen = REOPEN.UNKNOWN;
        const reopened = await sendWithAuthority(client, { method: 'PATCH', route: Routes.channel(thread.id), signal, assertBound, deadline },
          () => thread.setArchived(false, 'Reopen ticket for operator membership'));
        if (reopened?.archived === false) reopen = REOPEN.CONFIRMED;
        assertCurrent('add');
        if (reopen !== REOPEN.CONFIRMED) {
          return notAdded('Discord did not confirm the thread reopened. The thread may or may not be active. Open the ticket again to check.');
        }
        thread = reopened;
        if (await checkMembership(waitSignal)) return result(OPERATOR_MEMBERSHIP.ALREADY_MEMBER);
      }
      request = REQUEST.ADD;
      assertCurrent('add');
      addDeadline = new AbortController();
      await sendWithAuthority(client, { method: 'PUT', route: Routes.threadMembers(thread.id, operatorId), attempt: add,
        signal: AbortSignal.any([signal, addDeadline.signal]), assertBound, deadline }, () => thread.members.add(operatorId));
      if (membershipReadFailure) {
        return result(OPERATOR_MEMBERSHIP.ADD_SENT,
          `${membershipReadFailure.reason} Discord confirmed the add request. Membership before the add is unknown.`);
      }
      return result(OPERATOR_MEMBERSHIP.ADDED);
    }, signal, deadline, () => {
      addDeadline?.abort();
      if (add.awaitingRetry) onAddRetryDeadline?.();
    });
  } catch (error) {
    const read = caughtReader(error);
    let reopenDetail = '';
    if (reopen === REOPEN.CONFIRMED) reopenDetail = ' The thread was reopened.';
    if (reopen === REOPEN.UNKNOWN) reopenDetail = ' The thread may have been reopened.';

    if (request === REQUEST.ADD) {
      const priorRead = membershipReadFailure ? `${membershipReadFailure.reason} ` : '';
      const stopReason = add.stopReason ?? (signal.aborted ? 'Ticket thread open stopped' : undefined);
      // The deadline timer can fire just before Date.now() reaches the deadline, so trust the rejection's kind.
      if (!add.mayHaveApplied && (stopReason || read('recoveryKind') === CODEX_VALIDATION_KINDS.DEADLINE)) {
        const reason = stopReason ?? 'Ticket thread open deadline exceeded';
        const unsent = add.dispatched ? 'The next add request was not sent.' : 'No add request was sent.';
        return notAdded(`${priorRead}${reason}. ${unsent}${reopenDetail}`);
      }
      if (add.stopReason) {
        return notAdded(`${priorRead}${add.stopReason}. The next add request was not sent, and ${REQUEST_OUTCOME[REQUEST.ADD]}.${reopenDetail}`);
      }
    }
    if (signal.aborted) {
      if (request === REQUEST.ADD) {
        const priorRead = membershipReadFailure ? `${membershipReadFailure.reason} ` : '';
        throw new Error(`${priorRead}${caughtMessage(error)}. The add request was sent, and ${REQUEST_OUTCOME[REQUEST.ADD]}.${reopenDetail}`,
          { cause: error });
      }
      const unsent = reopen === REOPEN.NOT_ATTEMPTED ? 'reopen or add' : 'add';
      throw new Error(`Ticket thread open stopped. No ${unsent} request was sent.${reopenDetail}`, { cause: error });
    }
    try {
      assertBound();
    } catch (bindingError) {
      if (request === REQUEST.ADD && !add.dispatched) {
        throw new Error(`${caughtMessage(bindingError)}. No add request was sent.${reopenDetail}`, { cause: bindingError });
      }
      if (reopen === REOPEN.NOT_ATTEMPTED) throw bindingError;
      throw new Error(`${caughtMessage(bindingError)}.${reopenDetail}`, { cause: bindingError });
    }
    if (localDeadline) return notAdded(localDeadline);
    const status = read('status');
    const message = caughtMessage(error, read);
    if (request === undefined) return notAdded(`${message}. No membership request was sent.`);
    if (request === REQUEST.MEMBER && status === 404) {
      return notAdded(`Discord returned ${message}, so ${REQUEST_OUTCOME[request]}. Open the ticket again to check.`);
    }
    if (membershipReadFailure && request === REQUEST.ADD) {
      const uncertain = typeof status !== 'number' || (status >= 500 && status < 600);
      const outcome = uncertain ? ` As a result, ${REQUEST_OUTCOME[REQUEST.ADD]}.` : '';
      return notAdded(`${membershipReadFailure.reason} The add failed (${message}).${outcome}`);
    }
    if (typeof status === 'number' && !(status >= 500 && status < 600)) return notAdded(message);
    const detail = typeof status === 'number' ? 'Discord returned a server error' : 'No answer from Discord';
    return notAdded(`${detail} (${message}), so ${REQUEST_OUTCOME[request]}. Open the ticket again to check.`);
  }
}

module.exports = { OPERATOR_MEMBERSHIP, addTicketThreadOperator, sendWithAuthority };
