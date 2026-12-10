'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const DELIVERY_WAIT_MS = 5000;
const DELIVERY_POLL_MS = 100;

const hasPendingDelivery = ({ replies, postPending }) => replies.length > 0 || postPending;

function settled(before, after) {
  return !hasPendingDelivery(before) && !hasPendingDelivery(after) &&
    before.lastReplyReceipt === after.lastReplyReceipt && before.lastPostReceipt === after.lastPostReceipt;
}

async function archiveAfterDelivery({ readDelivery, fetchThread, setArchived, signal, deliveryWaitMs = DELIVERY_WAIT_MS }) {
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
      }
      // A send can finish and reopen the thread while Discord is answering the archive request.
      if (settled(before, delivery)) {
        return { archived: true, alreadyArchived: !attemptedArchive, delivery: { waited, replies: [], postPending: false } };
      }
    }
    do {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const { replies, postPending } = delivery;
        return { archived: null, delivery: { waited, replies, postPending } };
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
