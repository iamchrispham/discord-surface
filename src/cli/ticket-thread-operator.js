const { waitForRecoveryOperation } = require('../discord');
const { caughtMessage, caughtReader } = require('../discord/recovery-fetch');

const DISCORD_UNKNOWN_MEMBER = 10007;
const OPERATOR_MEMBERSHIP = Object.freeze({ ADDED: 'added', ALREADY_MEMBER: 'already-member', NOT_ADDED: 'not-added' });
const REOPEN = Object.freeze({ NOT_ATTEMPTED: 'not-attempted', CONFIRMED: 'confirmed', UNKNOWN: 'unknown' });
const REQUEST = Object.freeze({ MEMBER: 'member-read', THREAD: 'thread-read', REOPEN: 'reopen', ADD: 'add' });
const REQUEST_OUTCOME = Object.freeze({
  [REQUEST.MEMBER]: 'the command could not check operator membership',
  [REQUEST.THREAD]: 'the command could not check whether the thread was active',
  [REQUEST.REOPEN]: 'the thread may or may not be active',
  [REQUEST.ADD]: 'the operator may or may not be a member'
});

async function isOperatorMember(thread, operatorId) {
  try {
    await thread.members.fetch({ member: operatorId, force: true });
    return true;
  } catch (error) {
    const read = caughtReader(error);
    if (read('status') !== 404 || read('code') !== DISCORD_UNKNOWN_MEMBER) throw error;
    return false;
  }
}

async function addTicketThreadOperator(client, thread, operatorId, { PermissionFlagsBits }, { signal, deadline, assertBound }) {
  let reopen = REOPEN.NOT_ATTEMPTED;
  let request;
  let localDeadline;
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

  try {
    return await waitForRecoveryOperation(async () => {
      request = REQUEST.MEMBER;
      if (await isOperatorMember(thread, operatorId)) return result(OPERATOR_MEMBERSHIP.ALREADY_MEMBER);

      signal.throwIfAborted();
      request = REQUEST.THREAD;
      thread = await client.channels.fetch(thread.id, { force: true });
      if (!thread) return notAdded('Discord did not return the ticket thread. Open the ticket again to check.');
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
        const reopened = await thread.setArchived(false, 'Reopen ticket for operator membership');
        if (reopened?.archived === false) reopen = REOPEN.CONFIRMED;
        assertCurrent('add');
        if (reopen !== REOPEN.CONFIRMED) {
          return notAdded('Discord did not confirm the thread reopened. The thread may or may not be active. Open the ticket again to check.');
        }
        thread = reopened;
        request = REQUEST.MEMBER;
        if (await isOperatorMember(thread, operatorId)) return result(OPERATOR_MEMBERSHIP.ALREADY_MEMBER);
      }
      assertCurrent('add');
      request = REQUEST.ADD;
      await thread.members.add(operatorId);
      return result(OPERATOR_MEMBERSHIP.ADDED);
    }, signal, deadline);
  } catch (error) {
    let reopenDetail = '';
    if (reopen === REOPEN.CONFIRMED) reopenDetail = ' The thread was reopened.';
    if (reopen === REOPEN.UNKNOWN) reopenDetail = ' The thread may have been reopened.';

    if (signal.aborted) {
      if (request === REQUEST.ADD) {
        throw new Error(`${caughtMessage(error)}. The add request was sent, and ${REQUEST_OUTCOME[REQUEST.ADD]}.${reopenDetail}`,
          { cause: error });
      }
      const unsent = reopen === REOPEN.NOT_ATTEMPTED ? 'reopen or add' : 'add';
      throw new Error(`Ticket thread open stopped. No ${unsent} request was sent.${reopenDetail}`, { cause: error });
    }
    try {
      assertBound();
    } catch (bindingError) {
      if (reopen === REOPEN.NOT_ATTEMPTED) throw bindingError;
      throw new Error(`${caughtMessage(bindingError)}.${reopenDetail}`, { cause: bindingError });
    }
    if (localDeadline) return notAdded(localDeadline);
    const read = caughtReader(error);
    const status = read('status');
    const message = caughtMessage(error, read);
    if (request === undefined) return notAdded(`${message}. No membership request was sent.`);
    if (request === REQUEST.MEMBER && status === 404) {
      return notAdded(`Discord returned ${message}, so ${REQUEST_OUTCOME[request]}. Open the ticket again to check.`);
    }
    if (typeof status === 'number' && !(status >= 500 && status < 600)) return notAdded(message);
    const detail = typeof status === 'number' ? 'Discord returned a server error' : 'No answer from Discord';
    return notAdded(`${detail} (${message}), so ${REQUEST_OUTCOME[request]}. Open the ticket again to check.`);
  }
}

module.exports = { OPERATOR_MEMBERSHIP, addTicketThreadOperator };
