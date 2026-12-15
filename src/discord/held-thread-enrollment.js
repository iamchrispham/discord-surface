'use strict';

const { forgetHeldThread, listHeldThreads, readHeldThread, recordHeldDrop, rememberHeldThread, settleHeldThread, HELD_THREAD_LIMIT, HELD_MESSAGE_LIMIT } =
  require('../../dist/state/thread-enrollment/held-messages');
const { caughtError } = require('./recovery-fetch');
const { findHeldMessageRejection, readHeldMessageRejections } = require('../state/intake-rejection');
const { heldBindingFence, heldDropLog, heldMessageDisposition } = require('../state/thread-enrollment/held-message-disposition');

function heldThreadWaiting(gateway, threadId) {
  return gateway.autoEnrollments.get(threadId)?.waiting ?? gateway.autoEnrollmentRetries.get(threadId)?.waiting ?? [];
}

function discardHeldThread(gateway, threadId, parentChannelId) {
  try {
    gateway.state.transaction(() => {
      const record = readHeldThread(gateway.state, threadId);
      if (record?.parentChannelId === parentChannelId) forgetHeldThread(gateway.state, record);
    });
  } catch (error) {
    gateway.logger(`thread enrollment for ${threadId}: could not discard held message: ${caughtError(error).message}`);
  }
}

function pruneHeldThreads(gateway) {
  for (const record of listHeldThreads(gateway.state)) {
    try {
      reconcileHeldMessages(gateway, record.threadId, record.parentChannelId);
    } catch (error) {
      gateway.logger(`held thread cleanup for ${record.threadId} failed: ${caughtError(error).message}`);
    }
  }
}

function reconcileHeldMessages(gateway, threadId, parentChannelId, waiting = heldThreadWaiting(gateway, threadId),
  { message = null, transferred = false, stopping = false } = {}) {
  const { state } = gateway;
  const dropped = [];
  const result = state.transaction(() => {
    const binding = state.getBinding(parentChannelId);
    const transition = binding?.active ? state.getThreadBindingTransition(binding) : null;
    const fence = heldBindingFence(transition);
    const record = readHeldThread(state, threadId);
    const ownsHold = record?.parentChannelId === parentChannelId;
    const enrolled = (ownsHold || waiting.length) &&
      (state.getBinding(threadId)?.active || state.getThreadEnrollment(threadId));
    const checksArrival = binding?.active && message;
    const checksWaiting = !enrolled || transferred;
    const rejections = ownsHold || (checksWaiting && waiting.length) || checksArrival
      ? readHeldMessageRejections(state, parentChannelId, threadId) : [];
    let trigger = null;
    if (ownsHold) {
      const eligible = settleHeldThread(state, record, binding, dropped, rejections);
      if (enrolled) {
        const remaining = readHeldThread(state, threadId);
        if (remaining) forgetHeldThread(state, remaining);
      } else {
        for (const { id } of eligible) {
          if (trigger === null || BigInt(id) < BigInt(trigger)) trigger = id;
        }
      }
    }
    const rejects = (id, generation, fromMemory = false) => {
      if (findHeldMessageRejection(rejections, id)) return true;
      if (fromMemory && stopping) return false;
      const reason = heldMessageDisposition(id, generation, binding, fence);
      if (!reason) return false;
      const drop = recordHeldDrop(state, threadId, parentChannelId, binding, { id, generation }, reason, rejections);
      if (drop) dropped.push(drop);
      return true;
    };
    const eligible = checksWaiting
      ? waiting.filter(item => !rejects(item.id, item.binding.generation, true)) : [];
    const rejected = Boolean(checksArrival && rejects(message.id, binding.generation));
    return { binding, transition, eligible, trigger, rejected };
  });
  for (const drop of dropped) gateway.logger(heldDropLog(drop));
  waiting.length = 0;
  for (const item of result.eligible) waiting.push(item);
  return result;
}

function saveHeldThread(gateway, threadId, binding, message) {
  try {
    const saved = rememberHeldThread(gateway.state, threadId, binding, message.id);
    if (saved?.evicted) {
      const { evicted } = saved;
      gateway.logger(`thread enrollment for ${threadId}: evicted held thread ${evicted.threadId} at the ${HELD_THREAD_LIMIT}-record limit (earliest message ${evicted.earliest}). A restart will not know this hold.`);
    }
  } catch (error) {
    gateway.logger(`thread enrollment for ${threadId}: could not save held message ${message.id}: ${caughtError(error).message}`);
  }
}

module.exports = { discardHeldThread, pruneHeldThreads, reconcileHeldMessages, saveHeldThread, HELD_MESSAGE_LIMIT };
