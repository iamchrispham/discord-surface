const { guardListener, scheduleImmediate } = require('../scheduled-callback');
const { caughtError, caughtText } = require('./recovery-fetch');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { readMessageForWork } = require('../state/unreadable-message');

function createLiveAttachmentRecoveryHandlers({ BindingError, recoveryKind, bindingIdentityMatches, AGENT_ATTACHMENT_RECOVERY_KINDS, CODEX_VALIDATION_KINDS, READINESS, THREAD_STATES }) {
  return {
  isAttachmentIntakeFailure(error) {
    return [AGENT_ATTACHMENT_RECOVERY_KINDS.INTAKE, CODEX_VALIDATION_KINDS.DEADLINE].includes(recoveryKind(error));
  },

  async retryLiveAttachment(message, binding) {
    const route = typeof message?.channelId === 'string' ? this.state.getMessageRoute(message.channelId) : null;
    const currentBinding = route?.binding || (binding?.channelId ? this.state.getBinding(binding.channelId) : null);
    if (!this.ready || !currentBinding?.active || currentBinding.readiness !== READINESS.READY ||
      !bindingIdentityMatches(binding, currentBinding) || (route?.enrollment && !route.ready)) return { attempted: false };
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      return { attempted: true, result: await this.consumer.handleMessage(message, controller.signal, currentBinding, null, true) };
    } finally {
      this.controllers.delete(controller);
      controller.abort();
    }
  },

  retryPendingLiveAttachment(channelId) {
    const existing = this.attachmentIntakeRetryInFlight.get(channelId);
    if (existing) return existing;
    const pending = this.attachmentIntakeRetryMessages.get(channelId);
    if (!pending) return Promise.resolve({ attempted: true });
    const work = (async () => {
      try {
        const retry = await this.retryLiveAttachment(pending.message, pending.binding);
        if (!retry.attempted) return retry;
        this.attachmentIntakeRetryPendingChannels.delete(channelId);
        this.attachmentIntakeRetryMessages.delete(channelId);
        this.releaseRecoveredAttachmentIntake(channelId);
        return retry;
      } catch (error) {
        try {
          await this.recordLiveAttachmentGap(pending.message, pending.binding, error);
        } catch (recordError) {
          // The caller's hand-off logs one text at its own rate, so that text carries the retry's failure too.
          throw new Error(`${caughtError(recordError).message} (live attachment retry failed: ${caughtError(error).message})`,
            { cause: recordError });
        }
        this.logger(`live attachment retry failed: ${caughtError(error).message}`);
        return { attempted: false };
      }
    })();
    this.attachmentIntakeRetryInFlight.set(channelId, work);
    work.finally(() => this.attachmentIntakeRetryInFlight.delete(channelId)).catch(() => {});
    return work;
  },

  async recordLiveAttachmentGap(message, binding, error, signal = null) {
    const deliveryChannelId = typeof message?.channelId === 'string' ? message.channelId : binding?.channelId;
    const route = deliveryChannelId ? this.state.getMessageRoute(deliveryChannelId) : null;
    const enrollment = route?.enrollment || null;
    const childDelivery = Boolean(deliveryChannelId && binding?.channelId && deliveryChannelId !== binding.channelId);
    const clearPending = () => {
      if (!deliveryChannelId) return;
      const pending = this.attachmentIntakeRetryMessages.get(deliveryChannelId);
      if (pending && !bindingIdentityMatches(pending.binding, binding)) return;
      this.attachmentIntakeRetryPendingChannels.delete(deliveryChannelId);
      this.attachmentIntakeRetryMessages.delete(deliveryChannelId);
      this.consumer.releaseIntake(deliveryChannelId);
      this.attachmentIntakeBlockedChannels.delete(deliveryChannelId);
    };
    if (childDelivery && (!enrollment || enrollment.parentChannelId !== binding?.channelId ||
      route.binding.channelId !== binding.channelId)) {
      clearPending();
      return null;
    }
    const currentBinding = binding?.channelId ? this.state.getBinding(binding.channelId) : null;
    const bindingIsCurrent = Boolean(binding?.active && currentBinding?.active &&
      bindingIdentityMatches(binding, currentBinding));
    if (!bindingIsCurrent) {
      clearPending();
      return null;
    }
    if (signal?.aborted || this.stopping) return null;
    const intakeChannelId = deliveryChannelId || binding.channelId;
    this.attachmentIntakeBlockedChannels.add(intakeChannelId);
    this.attachmentIntakeRetryMessages.set(intakeChannelId, { message, binding });
    const watermark = childDelivery ? null : this.state.getIntakeWatermark(binding.channelId);
    // Preserve verified-empty coverage when a live gap races startup migration.
    const verifiedEmptyCursor = !childDelivery && watermark?.state === READINESS.READY &&
      !watermark.last_seen_id && !watermark.recovered_through_id ? '0' : null;
    if (verifiedEmptyCursor) {
      try {
        this.state.setIntakeBaseline(binding.channelId, verifiedEmptyCursor,
          'live attachment gap recovery cursor', binding);
      } catch (baselineError) {
        this.logger(`live attachment gap baseline failed: ${caughtError(baselineError).message}`);
      }
    }
    const gapFrom = childDelivery
      ? enrollment.recoveredThroughId || enrollment.lastSeenId || null
      : watermark?.recovered_through_id || watermark?.last_seen_id ||
        verifiedEmptyCursor;
    const detail = `live attachment intake failed for ${message?.id || 'unknown message'}: ${caughtText(error).slice(0, 900)}`;
    const boundary = childDelivery
      ? this.markThreadBoundary(intakeChannelId, THREAD_STATES.GAP, detail, gapFrom, message?.id || null, binding)
      : await this.recordBoundary(binding, null, 'gap', detail, gapFrom, message?.id || null, signal);
    if ((!childDelivery && !boundary?.watermark) || (childDelivery && !boundary) || signal?.aborted || this.stopping) return boundary;
    const recoverGap = () => {
      const currentRoute = childDelivery ? this.state.getMessageRoute(intakeChannelId) : null;
      const routeIsCurrent = !childDelivery || Boolean(currentRoute?.enrollment?.active &&
        currentRoute.enrollment.threadId === intakeChannelId && currentRoute.enrollment.parentChannelId === binding.channelId &&
        currentRoute.binding.channelId === binding.channelId);
      // A gap whose binding or route changed, or whose intake another owner holds, is that owner's to recover.
      if (this.stopping || !this.isCurrentBinding(binding) || !routeIsCurrent) {
        clearPending();
        return HANDOFF_NOT_RUN;
      }
      if (!childDelivery) {
        const reconciled = this.state.reconcileIntake(binding.channelId, binding);
        if (!reconciled) return HANDOFF_NOT_RUN;
        if (!reconciled.recovered_through_id) {
          let baseline;
          try {
            baseline = this.state.setIntakeBaseline(binding.channelId, gapFrom || '0', 'live attachment gap recovery cursor', binding);
          } catch (recoveryError) {
            // A coverage refusal would repeat on every retry. Any other failure goes back to the hand-off.
            if (!(recoveryError instanceof BindingError)) throw recoveryError;
            this.logger(`live attachment gap baseline refused: ${caughtError(recoveryError).message}`);
            return HANDOFF_NOT_RUN;
          }
          if (!baseline) return HANDOFF_NOT_RUN;
        }
      } else if (!this.state.reconcileIntake(intakeChannelId, binding)) {
        clearPending();
        return HANDOFF_NOT_RUN;
      }
      return this.recoverTransport('live-attachment-gap', this.lifecycleEpoch, [intakeChannelId]).then(async recovery => {
        const recoveredRoute = childDelivery ? this.state.getMessageRoute(intakeChannelId) : null;
        const recoveredRouteIsCurrent = !childDelivery || Boolean(recoveredRoute?.enrollment?.active &&
          recoveredRoute.enrollment.threadId === intakeChannelId && recoveredRoute.enrollment.parentChannelId === binding.channelId &&
          recoveredRoute.binding.channelId === binding.channelId);
        if (this.stopping || !this.isCurrentBinding(binding) || !recoveredRouteIsCurrent) {
          clearPending();
          return HANDOFF_NOT_RUN;
        }
        // Transport recovery reports a failed pass as a result, so rethrow it for the hand-off to run the recovery again.
        if (recovery.error) throw recovery.error;
        const stored = readMessageForWork(this.state, message.id, { logger: this.logger });
        if (!stored.message && !stored.setAside) {
          const retry = await this.retryPendingLiveAttachment(intakeChannelId);
          if (!retry.attempted) return HANDOFF_NOT_RUN;
        } else {
          this.attachmentIntakeRetryPendingChannels.delete(intakeChannelId);
          this.attachmentIntakeRetryMessages.delete(intakeChannelId);
        }
        this.releaseRecoveredAttachmentIntake(intakeChannelId);
        if (recovery.ready) {
          await this.reconcilePending(undefined, { readyOnly: true });
        } else if (this.ready) {
          await this.reconcilePending(undefined, { readyOnly: true });
        }
      });
    };
    // A failed read or reconciliation here leaves the channel's intake barrier held, so the hand-off runs the recovery again.
    const recoveryTimer = scheduleImmediate('live attachment gap recovery', () => {
      this.liveAttachmentRecoveryTimers.delete(recoveryTimer);
      // A gap under a later binding gets its own retry: the earlier binding's rerun clears nothing it does not own.
      const key = `live attachment gap ${intakeChannelId} ${binding.nativeId}:${binding.generation}`;
      Promise.resolve(this.recoveryHandoff.attempt(key, recoverGap)).catch(recoveryError => {
        guardListener('live attachment gap recovery diagnostic', () => {
          this.logger(`live attachment recovery failed: ${caughtError(recoveryError).message}`);
        }, this.logger)();
        this.recoveryHandoff.retry(key, recoverGap);
      });
    }, this.logger);
    this.liveAttachmentRecoveryTimers.add(recoveryTimer);
    this.attachmentIntakeRetryPendingChannels.add(intakeChannelId);
    return boundary;
  },

  releaseRecoveredAttachmentIntake(channelId = null) {
    const candidates = channelId ? [channelId] : [...this.attachmentIntakeBlockedChannels];
    const retries = [];
    let held = false;
    for (const blockedChannelId of candidates) {
      const route = this.state.getMessageRoute(blockedChannelId);
      const binding = route?.binding || this.state.getBinding(blockedChannelId);
      if (!binding?.active || !route?.ready) {
        held = true;
        continue;
      }
      if (this.attachmentIntakeRetryPendingChannels.has(blockedChannelId)) {
        const pending = this.attachmentIntakeRetryMessages.get(blockedChannelId);
        const stored = pending && readMessageForWork(this.state, pending.message.id, { logger: this.logger });
        if (stored?.message || stored?.setAside) {
          this.attachmentIntakeRetryPendingChannels.delete(blockedChannelId);
          this.attachmentIntakeRetryMessages.delete(blockedChannelId);
        } else {
          retries.push(this.retryPendingLiveAttachment(blockedChannelId).catch(error => {
            this.recoveryHandoff.retry(`live attachment release ${blockedChannelId}`,
              () => this.releaseRecoveredAttachmentIntake(blockedChannelId), error);
          }));
          continue;
        }
      }
      this.consumer.releaseIntake(blockedChannelId);
      this.attachmentIntakeBlockedChannels.delete(blockedChannelId);
    }
    // A hand-off rerun for one channel settles with the retry it started, and tries nothing while the route is not ready.
    return held && !retries.length ? HANDOFF_NOT_RUN : Promise.all(retries);
  }
  };
}

module.exports = { createLiveAttachmentRecoveryHandlers };
