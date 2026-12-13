'use strict';

const { forgetHeldThread, listHeldThreads, readHeldThread, rememberHeldThread, HELD_THREAD_LIMIT } =
  require('../../dist/state/thread-enrollment/held-messages');
const { caughtError } = require('./recovery-fetch');
const { autoEnrollmentBindingCutoff, isAfterAutoEnrollmentCutoff } = require('./thread-enrollment');

function discardHeldThread(gateway, threadId, parentChannelId) {
  try {
    const record = readHeldThread(gateway.state, threadId);
    if (record?.parentChannelId === parentChannelId) forgetHeldThread(gateway.state, record);
  } catch (error) {
    gateway.logger(`thread enrollment for ${threadId}: could not discard held message: ${caughtError(error).message}`);
  }
}

function pruneHeldThreads(gateway) {
  for (const record of listHeldThreads(gateway.state)) {
    try {
      const parent = gateway.state.getBinding(record.parentChannelId);
      if (!parent?.active || gateway.state.getBinding(record.threadId)?.active ||
          gateway.state.getThreadEnrollment(record.threadId)) {
        forgetHeldThread(gateway.state, record);
        if (!parent?.active) gateway.logRetiredEnrollmentMessage(record.threadId, record.earliest);
      }
    } catch (error) {
      gateway.logger(`held thread cleanup for ${record.threadId} failed: ${caughtError(error).message}`);
    }
  }
}

function heldThreadTrigger(gateway, threadId, binding, transition, candidate = null, alreadyRetired = new Set()) {
  try {
    const record = readHeldThread(gateway.state, threadId);
    if (record?.parentChannelId !== binding.channelId || record.generation > binding.generation) return candidate;
    const fence = autoEnrollmentBindingCutoff(transition);
    const unfencedTransition = record.generation !== binding.generation && fence === '0';
    const reportRetired = () => {
      if (alreadyRetired.has(record.earliest)) return;
      gateway.logRetiredEnrollmentMessage(threadId, record.earliest);
      alreadyRetired.add(record.earliest);
    };
    if (unfencedTransition || !isAfterAutoEnrollmentCutoff(record.latest, fence)) {
      forgetHeldThread(gateway.state, record);
      reportRetired();
      return candidate;
    }
    const eligible = isAfterAutoEnrollmentCutoff(record.earliest, fence);
    if (!eligible) reportRetired();
    const trigger = eligible ? record.earliest : (BigInt(fence) + 1n).toString();
    return candidate && BigInt(candidate) < BigInt(trigger) ? candidate : trigger;
  } catch (error) {
    gateway.logger(`thread enrollment for ${threadId}: could not read held message: ${caughtError(error).message}`);
    return candidate;
  }
}

function saveHeldThread(gateway, threadId, binding, message) {
  try {
    const evicted = rememberHeldThread(gateway.state, threadId, binding, message.id);
    if (evicted) {
      gateway.logger(`thread enrollment for ${threadId}: evicted held thread ${evicted.threadId} at the ${HELD_THREAD_LIMIT}-record limit (earliest message ${evicted.earliest})`);
    }
  } catch (error) {
    gateway.logger(`thread enrollment for ${threadId}: could not save held message ${message.id}: ${caughtError(error).message}`);
  }
}

module.exports = { discardHeldThread, heldThreadTrigger, pruneHeldThreads, saveHeldThread };
