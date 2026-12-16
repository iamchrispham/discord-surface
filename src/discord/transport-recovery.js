'use strict';

const { caughtError, isRetryableFetchBoundary } = require('./recovery-fetch');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { needsThreadDiscovery } = require('./startup-thread-enrollment');

const threadRecoveryReason = 'thread recovery';
const followUpKey = (reason, scope, policy) => `${reason} follow-up ${scope ? scope.join(' ') : policy}`;

function createTransportRecoveryHandlers({ READINESS, THREAD_STATES, RECOVERY_POLICIES, recoveryKind, createTransportRecoveryWaiter, RECOVERY_WAITER_DEADLINE_GRACE_MS }) {
  return {
  handOffDeliveryFailures(failures, lifecycleEpoch, recoveryScope) {
    let ownedFailure;
    for (const { boundary, binding, error } of failures) {
      if (!this.isCurrentBinding(binding) || this.threadDeadlineRetry.owns(boundary)) continue;
      if (recoveryScope === null || recoveryScope?.includes(boundary.threadId) || recoveryScope?.includes(binding.channelId)) {
        ownedFailure ??= error;
      } else {
        const scope = [boundary.threadId];
        if (!this.recoveryHandoff.isRetrying(followUpKey(threadRecoveryReason, scope))) {
          this.handOffFailedRecovery(threadRecoveryReason, lifecycleEpoch, scope, undefined, error);
        }
      }
    }
    return ownedFailure;
  },

  // A failed pass resolves with an error instead of rejecting, so its caller hands it here. The hand-off runs the same
  // pass again, since one that threw can leave routes it never read marked ready, until a pass reports no error.
  handOffFailedRecovery(reason, lifecycleEpoch, channelIds = null, recoveryPolicy = RECOVERY_POLICIES.FULL, ...failure) {
    const scope = channelIds === null ? null : [...channelIds];
    const rerun = async () => {
      // While transport is down, the reconnect pass owns the work and hands off its own failure.
      if (this.stopping || !this.transportReady || !this.isCurrentLifecycle(lifecycleEpoch)) return HANDOFF_NOT_RUN;
      const recovery = await this.recoverTransport(`${reason} follow-up`, lifecycleEpoch, scope, null, { recoveryPolicy });
      if (recovery.state === 'stopped') return HANDOFF_NOT_RUN;
      // Routes this pass recovered are dispatched now, not once every other route has recovered.
      await this.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: scope, recoveryScope: scope });
      if (recovery.error) throw recovery.error;
    };
    this.recoveryHandoff.retry(followUpKey(reason, scope, recoveryPolicy), rerun, ...failure);
  },


  async recoverTransport(reason, lifecycleEpoch = this.lifecycleEpoch, channelIds = null, recoveryDeadline = null,
    { recoveryPolicy = RECOVERY_POLICIES.FULL } = {}) {
    if (!this.isCurrentLifecycle(lifecycleEpoch)) return { ready: false, state: 'stopped' };
    const overallDeadline = recoveryDeadline ?? (Date.now() + this.recoveryTimeoutMs);
    this.retryChangedEnrollments();
    let callerScope = null;
    if (channelIds !== null && channelIds !== undefined) {
      callerScope = new Set(channelIds);
    } else if (recoveryPolicy === RECOVERY_POLICIES.UNRESOLVED) {
      callerScope = new Set([
        ...this.state.listBindings()
          .filter(binding => binding.active && (binding.readiness !== READINESS.READY ||
            this.state.getIntakeWatermark(binding.channelId)?.state !== READINESS.READY ||
            needsThreadDiscovery(this, binding)))
          .map(binding => binding.channelId),
        ...this.state.listThreadEnrollments()
          .filter(enrollment => enrollment.active && enrollment.state !== THREAD_STATES.READY)
          .map(enrollment => enrollment.threadId)
      ]);
    }
    const expandScope = scope => {
      if (scope === null) return null;
      const expanded = new Set(scope);
      for (const enrollment of this.state.listThreadEnrollments()) {
        if (!enrollment.active) continue;
        if (expanded.has(enrollment.parentChannelId) || expanded.has(enrollment.threadId)) expanded.add(enrollment.threadId);
      }
      return expanded;
    };
    const allActiveEnrollmentsReady = () => this.state.listThreadEnrollments().every(enrollment => !enrollment.active || enrollment.state === THREAD_STATES.READY);
    const scopeIsReady = scope => {
      const expanded = expandScope(scope);
      const scopedChannels = expanded === null
        ? new Set(this.state.listBindings().filter(binding => binding.active).map(binding => binding.channelId))
        : expanded;
      for (const channelId of scopedChannels) {
        const binding = this.state.getBinding(channelId);
        const watermark = this.state.getIntakeWatermark(channelId);
        if (binding?.active && binding.readiness === READINESS.READY && watermark?.state === READINESS.READY) continue;
        const enrollment = this.state.getThreadEnrollment(channelId);
        if (enrollment?.active && enrollment.state === THREAD_STATES.READY) continue;
        return false;
      }
      if (expanded === null && !allActiveEnrollmentsReady()) return false;
      return true;
    };
    const scopesIntersect = (left, right) => {
      if (left === null || right === null) return true;
      const leftScope = expandScope(left);
      const rightScope = expandScope(right);
      return [...leftScope].some(channelId => rightScope.has(channelId));
    };
    // A failed thread read, or a channel's read that failed after another route's errorless failure, reports no error,
    // so the error comes from the route that read left held. Child threads stay out, so they never hold up a parent.
    const heldReadError = scope => {
      const inScope = channelId => scope === null || scope.has(channelId);
      const heldByRead = boundary => isRetryableFetchBoundary(READINESS.UNAVAILABLE, boundary?.detail);
      const watermark = this.state.listBindings()
        .filter(binding => binding.active && inScope(binding.channelId))
        .map(binding => this.state.getIntakeWatermark(binding.channelId))
        .find(boundary => boundary?.state !== READINESS.READY && heldByRead(boundary));
      const enrollment = watermark ? null : this.state.listThreadEnrollments()
        .find(item => item.active && inScope(item.threadId) && item.state !== THREAD_STATES.READY &&
          heldByRead(item) && !this.threadDeadlineRetry?.owns(item));
      const held = watermark || enrollment;
      return held ? new Error(held.detail) : null;
    };
    const makeResult = (waiter, fallback = null) => {
      if (waiter.stopped || !this.isCurrentLifecycle(lifecycleEpoch)) return { ready: false, state: 'stopped' };
      // A pass that threw leaves a ready scope ready, so keep its error for a caller that must run the pass again.
      if (scopeIsReady(waiter.scope)) {
        return waiter.ownResult?.error ? { ready: true, state: 'ready', error: waiter.ownResult.error } : { ready: true, state: 'ready' };
      }
      if (waiter.scope === null && waiter.childCount === 0 && waiter.ownResult?.ready === true && allActiveEnrollmentsReady()) return waiter.ownResult;
      const result = fallback || waiter.lastResult || waiter.ownResult || { ready: false, state: 'unavailable' };
      const failed = result?.ready === true ? { ready: false, state: 'unavailable', error: result.error } : result;
      if (failed.error) return failed;
      const error = heldReadError(waiter.scope);
      return error ? { ...failed, error } : failed;
    };
    const attachParents = waiter => {
      for (const parent of this.recoveryActiveWaiters) {
        if (parent === waiter || parent.settled || !scopesIntersect(parent.scope, waiter.scope)) continue;
        parent.pending += 1;
        parent.childCount += 1;
        parent.extendDeadline(waiter.deadline);
        waiter.parents.add(parent);
      }
    };
    const startRecoveryPass = (scope, deadline, passReason, passLifecycle, activeWaiters, passPolicy) => {
      if (Date.now() >= deadline || activeWaiters.every(waiter => waiter.settled)) {
        return Promise.resolve({ ready: false, state: 'unavailable' });
      }
      this.recoveryActiveWaiters = new Set(activeWaiters.filter(waiter => !waiter.settled));
      this.recoveryController = new AbortController();
      const controller = this.recoveryController;
      const connectionEpoch = this.connectionEpoch;
      let resolvePass;
      let rejectPass;
      const activeRecovery = new Promise((resolve, reject) => {
        resolvePass = resolve;
        rejectPass = reject;
      });
      this.recoveryPromise = activeRecovery;
      Promise.resolve().then(async () => {
        try {
          const result = await this.recoverInbound(controller.signal, passReason, passLifecycle,
            scope === null ? null : new Set(scope), deadline, passPolicy);
          if (controller.signal.aborted || connectionEpoch !== this.connectionEpoch || !this.isCurrentLifecycle(passLifecycle)) {
            resolvePass({ ready: false, state: 'stopped' });
            return;
          }
          const hasReadyBinding = this.state.listBindings().some(binding => binding.active && binding.readiness === READINESS.READY);
          this.ready = result.ready || (result.state !== 'stopped' && hasReadyBinding);
          resolvePass(result);
        } catch (error) {
          rejectPass(error);
        }
      });
      const cleanup = () => {
        if (this.recoveryPromise !== activeRecovery) return;
        this.recoveryPromise = null;
        this.recoveryController = null;
        this.releaseRecoveredAttachmentIntake();
        this.scheduleHeldLiveCheckpoints();
        this.recordReadyBindingMarkers();
      };
      activeRecovery.then(cleanup, cleanup).catch(() => {});
      return activeRecovery;
    };
    const drainRecoveryFollowups = async () => {
      while (true) {
        if (!this.pendingRecoveryRequests.length) {
          await Promise.resolve();
          if (!this.pendingRecoveryRequests.length) break;
        }
        const request = this.pendingRecoveryRequests.shift();
        if (!request) continue;
        if (!this.isCurrentLifecycle(request.lifecycleEpoch)) {
          request.waiter.stop();
          continue;
        }
        const activeWaiters = [request.waiter, ...request.waiter.parents].filter(waiter => !waiter.settled);
        this.recoveryActiveWaiters = new Set(activeWaiters);
        // Scoped followups are serialized, so their timeout starts when this pass begins.
        const passDeadline = request.scope === null
          ? request.deadline
          : Date.now() + this.recoveryTimeoutMs;
        if (request.scope !== null) {
          request.waiter.extendDeadline(passDeadline);
          for (const parent of request.waiter.parents) parent.extendDeadline(passDeadline);
        }
        if (request.capturedClosingCustodyAttempts) {
          for (const [channelId, attempt] of request.capturedClosingCustodyAttempts) {
            if (this.closingCustodyRetries.get(channelId) === attempt && attempt.lifecycleEpoch === request.lifecycleEpoch) {
              attempt.deadline = passDeadline;
            }
          }
        }
        let result;
        try {
          result = await startRecoveryPass(request.scope, passDeadline, request.reason,
            request.lifecycleEpoch, activeWaiters, request.recoveryPolicy);
        } catch (error) {
          result = { ready: false, state: recoveryKind(error) || 'unavailable', error: caughtError(error) };
        }
        request.waiter.completeOwn(result);
        this.recoveryActiveWaiters = new Set(activeWaiters.filter(waiter => !waiter.settled));
        if (result?.state === 'stopped') {
          for (const pending of this.pendingRecoveryRequests.splice(0)) pending.waiter.stop();
          break;
        }
      }
      return { ready: true, state: 'ready' };
    };
    const ensureFollowupCoordinator = () => {
      if (this.recoveryFollowupPromise) return;
      const activeRecovery = this.recoveryPromise || Promise.resolve();
      const coordinator = activeRecovery.then(
        () => drainRecoveryFollowups(),
        () => drainRecoveryFollowups()
      );
      this.recoveryFollowupPromise = coordinator;
      const finishCoordinator = () => {
        if (this.recoveryFollowupPromise !== coordinator) return;
        this.recoveryFollowupPromise = null;
        this.recoveryFollowupScope = null;
        this.recoveryActiveWaiters.clear();
        if (this.pendingRecoveryRequests.length) ensureFollowupCoordinator();
      };
      coordinator.then(finishCoordinator, finishCoordinator).catch(() => {});
    };

    const recoveryAlreadyQueued = this.recoveryPromise || this.recoveryFollowupPromise;
    const queuedScoped = recoveryAlreadyQueued && callerScope !== null;
    const waiter = createTransportRecoveryWaiter(callerScope, queuedScoped ? null : overallDeadline, makeResult, RECOVERY_WAITER_DEADLINE_GRACE_MS);
    if (recoveryAlreadyQueued) {
      if (callerScope === null) this.ready = false;
      attachParents(waiter);
      let capturedClosingCustodyAttempts = null;
      if (callerScope !== null && recoveryDeadline !== null) {
        for (const channelId of callerScope) {
          const attempt = this.closingCustodyRetries.get(channelId);
          if (attempt && attempt.lifecycleEpoch === lifecycleEpoch && attempt.deadline === recoveryDeadline) {
            if (!capturedClosingCustodyAttempts) capturedClosingCustodyAttempts = new Map();
            capturedClosingCustodyAttempts.set(channelId, attempt);
          }
        }
      }
      this.pendingRecoveryRequests.push({
        scope: callerScope === null ? null : new Set(callerScope),
        deadline: queuedScoped ? null : overallDeadline,
        reason,
        lifecycleEpoch,
        recoveryPolicy,
        waiter,
        capturedClosingCustodyAttempts
      });
      this.recoveryFollowupScope = callerScope === null ? null : new Set(callerScope);
      ensureFollowupCoordinator();
      return waiter.promise;
    }

    if (callerScope === null) this.ready = false;
    const activeRecovery = startRecoveryPass(callerScope, overallDeadline, reason,
      lifecycleEpoch, [waiter], recoveryPolicy);
    activeRecovery.then(
      result => waiter.completeOwn(result),
      error => waiter.completeOwn({ ready: false, state: recoveryKind(error) || 'unavailable', error: caughtError(error) })
    ).catch(() => {});
    return waiter.promise;
  }
  };
}

module.exports = { createTransportRecoveryHandlers };
