'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { MESSAGE_STATES } = require('../state');
const { MESSAGE_RECOVERY_RESOLUTIONS } = require('../state/message-recovery-resolutions');
const { printedCommand, printedFlag } = require('./printed-command');

const DELIVERY_WAIT_MS = 5000;
const DELIVERY_POLL_MS = 100;
const CLOSE_REFUSAL = Object.freeze({
  DELIVERY_PENDING: 'delivery_pending',
  DELIVERY_CHANGED: 'delivery_changed',
  THREAD_NOT_ARCHIVED: 'thread_not_archived'
});

const hasPendingDelivery = ({ replies, postPending }) => replies.length > 0 || postPending;

function settled(before, after) {
  return !hasPendingDelivery(before) && !hasPendingDelivery(after) &&
    before.lastReplyReceipt === after.lastReplyReceipt && before.lastPostReceipt === after.lastPostReceipt;
}

function refuseClose(reason, message, { replies, postPending }, waited) {
  return { archived: null, reason, message, delivery: { waited, replies, postPending } };
}

function refuseAfterDeliveryWait(delivery, waited, storeFlags) {
  if (!hasPendingDelivery(delivery)) {
    return refuseClose(CLOSE_REFUSAL.DELIVERY_CHANGED,
      `Delivery changed during the close. The thread may be open again. Retry ${printedCommand('thread-archive')} after checking the thread.`,
      delivery, waited);
  }

  const { replies, postPending } = delivery;
  const owed = [
    replies.length > 0 && (replies.length === 1 ? 'A reply is still pending.' : 'Replies are still pending.'),
    postPending && 'A post is still pending.'
  ].filter(Boolean).join(' ');
  const retryCommands = replies.filter(reply => reply.state === MESSAGE_STATES.REPLY_UNKNOWN)
    .map(({ messageId }) => printedCommand(
      `recover ${printedFlag('message-id', messageId)} --resolution ${MESSAGE_RECOVERY_RESOLUTIONS.REPLY_NOT_SENT}${storeFlags}`));
  const recovery = retryCommands.length
    ? ' An uncertain reply stays in reply_unknown until a late Discord receipt or evidence-backed recovery. ' +
      'If you confirm Discord did not post any uncertain part of a reply, queue that reply for delivery with the matching command: ' +
      retryCommands.map(command => `\`${command}\``).join(', ') + '. Otherwise, ask the operator.'
    : '';
  const retry = recovery ? 'Retry the archive' : `Retry ${printedCommand('thread-archive')}`;
  return refuseClose(CLOSE_REFUSAL.DELIVERY_PENDING,
    `${owed} The close was not confirmed and the thread may be open.${recovery} ${retry} after delivery settles.`,
    delivery, waited);
}

async function archiveAfterDelivery({ readDelivery, fetchThread, setArchived, signal, deliveryWaitMs = DELIVERY_WAIT_MS, storeFlags = '' }) {
  const deadline = performance.now() + deliveryWaitMs;
  let before = readDelivery();
  let thread = await fetchThread();
  let attemptedArchive = false;
  let waited = false;
  for (;;) {
    let delivery = readDelivery();
    if (settled(before, delivery)) {
      if (thread.archived !== true) {
        await setArchived(thread);
        attemptedArchive = true;
        delivery = readDelivery();
        if (settled(before, delivery)) {
          thread = await fetchThread();
          delivery = readDelivery();
        }
      }
      if (settled(before, delivery)) {
        if (thread.archived !== true) {
          return refuseClose(CLOSE_REFUSAL.THREAD_NOT_ARCHIVED,
            `Discord reported the thread open after the archive request. Retry ${printedCommand('thread-archive')} after checking the thread.`,
            delivery, waited);
        }
        return { archived: true, alreadyArchived: !attemptedArchive, delivery: { waited, replies: [], postPending: false } };
      }
    }
    do {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return refuseAfterDeliveryWait(delivery, waited, storeFlags);
      }
      waited = true;
      await delay(Math.min(remaining, DELIVERY_POLL_MS), undefined, { signal });
      delivery = readDelivery();
    } while (hasPendingDelivery(delivery));
    before = delivery;
    thread = await fetchThread();
  }
}

module.exports = { archiveAfterDelivery };
