'use strict';

const { READINESS } = require('../state');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { isPreAdoptionRetryableThread } = require('./recovery-fetch');
const { THREAD_STATES } = require('../state/thread-enrollment');
const { hasRefusedReturnDeadline } = require('../../dist/state/thread-enrollment/refusals');

const isRetryablePendingThread = (state, enrollment) => Boolean(enrollment?.active && enrollment.state === THREAD_STATES.PENDING &&
  !isPreAdoptionRetryableThread(enrollment) && !hasRefusedReturnDeadline(state, enrollment));

function pendingThreadDetail(state, enrollment) {
  const { threadId, parentChannelId } = enrollment;
  const parent = state.getBinding(parentChannelId);
  if (parent?.active && parent.readiness !== READINESS.READY) {
    const detail = state.getIntakeWatermark(parentChannelId)?.detail;
    return `thread ${threadId} is pending while its parent ${parentChannelId} is ${parent.readiness}${detail ? `: ${detail}` : ''}`;
  }
  return `thread ${threadId} is still pending${enrollment.detail ? `: ${enrollment.detail}` : ''}`;
}

// A pre-adoption retry has its own hand-off, and a gap or unavailable thread waits for the operator.
function retryPendingThread(gateway, threadId) {
  const current = gateway.state.getThreadEnrollment(threadId);
  if (gateway.threadDeadlineRetry?.ownsDelivery(threadId, current) || !isRetryablePendingThread(gateway.state, current)) return;
  const deliver = enrollment => gateway.reconcilePending(undefined, {
    allowPaused: true, readyOnly: true, channelIds: [enrollment.parentChannelId, threadId]
  });
  const rerun = async () => {
    // While transport is down, the reconnect pass owns the work and hands the thread back here if it stays pending.
    if (gateway.stopping || (gateway.started && !gateway.transportReady)) return HANDOFF_NOT_RUN;
    const enrollment = gateway.state.getThreadEnrollment(threadId);
    if (gateway.threadDeadlineRetry?.ownsDelivery(threadId, enrollment)) return HANDOFF_NOT_RUN;
    // A thread a failed run left ready still owes that run's delivery.
    if (enrollment?.active && enrollment.state === THREAD_STATES.READY) {
      await deliver(enrollment);
      return enrollment;
    }
    if (!isRetryablePendingThread(gateway.state, enrollment)) return HANDOFF_NOT_RUN;
    // A parent waiting for a pass is read with the thread. A held parent is left out, so a retry never writes it again.
    const parentWaiting = gateway.state.getBinding(enrollment.parentChannelId)?.readiness === READINESS.PENDING;
    const scope = parentWaiting ? [enrollment.parentChannelId, threadId] : [threadId];
    const recovery = await gateway.recoverTransport('pending thread retry', gateway.lifecycleEpoch, scope);
    if (recovery.state === 'stopped') return HANDOFF_NOT_RUN;
    await deliver(enrollment);
    const current = gateway.state.getThreadEnrollment(threadId);
    if (isRetryablePendingThread(gateway.state, current)) throw new Error(pendingThreadDetail(gateway.state, current));
    if (recovery.error) throw recovery.error;
    return current?.state === THREAD_STATES.READY ? current : HANDOFF_NOT_RUN;
  };
  gateway.recoveryHandoff.retry(`thread enrollment ${threadId}`, rerun);
}

module.exports = { pendingThreadDetail, retryPendingThread };
