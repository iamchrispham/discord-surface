'use strict';

const { caughtError } = require('./recovery-fetch');
const { discordIdAt } = require('./thread-enrollment');
const { scanStartupThreads } = require('./startup-thread-enrollment');

const STARTUP_DISCONNECT = 'startup-disconnect';

function createGatewayLifecycleHandlers({
  readSecret,
  recoveryError,
  waitForRecoveryOperation,
  CODEX_VALIDATION_KINDS,
  READINESS,
  THREAD_STATES,
  isNativeProofRetryBoundary,
  CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX,
  watchAcknowledgments,
  MESSAGE_STATES,
  ACK_WAITING,
  invalidateReconciliationWaiters,
  DEFERRED_HANDOFF_RECOVERY_INITIAL_DELAY_MS,
  LIVE_CHECKPOINT_RETRY_INITIAL_DELAY_MS
}) {
  const stoppedGateways = new WeakSet();
  const startingGateways = new WeakMap();

  function validateStartupRecovery(recovery) {
    const unresolvedBindings = this.state.listBindings().filter(binding => binding.active && binding.readiness !== READINESS.READY);
    const unresolvedThreadEnrollments = this.state.listThreadEnrollments().filter(enrollment =>
      enrollment.active && enrollment.state !== THREAD_STATES.READY
    );
    const aggregateRecoveryReady = recovery.ready && unresolvedThreadEnrollments.length === 0;
    const aggregateRecoveryState = aggregateRecoveryReady
      ? recovery.state
      : unresolvedThreadEnrollments[0]?.state || recovery.state;
    const hasEndpointUnavailableBinding = !aggregateRecoveryReady && ['gap', 'unavailable'].includes(recovery.state) &&
      unresolvedBindings.length > 0 && unresolvedBindings.every(binding => {
        const watermark = this.state.getIntakeWatermark(binding.channelId);
        return watermark?.state === READINESS.UNAVAILABLE &&
          typeof watermark.detail === 'string' && (
            isNativeProofRetryBoundary(watermark.state, watermark.detail) ||
            watermark.detail.startsWith(CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX) ||
            watermark.detail.startsWith('Codex transcript proof unavailable before event write:')
          );
      }) && unresolvedThreadEnrollments.every(enrollment => this.isPreAdoptionRetryableThread(enrollment.threadId));
    const hasPersistedRecoveryHolds = !aggregateRecoveryReady && recovery.state !== 'stopped' &&
      (unresolvedBindings.length > 0 || unresolvedThreadEnrollments.length > 0) &&
      unresolvedBindings.every(binding => {
        const watermark = this.state.getIntakeWatermark(binding.channelId);
        return watermark && [READINESS.PENDING, READINESS.GAP, READINESS.UNAVAILABLE].includes(watermark.state) &&
          binding.readiness === watermark.state;
      }) &&
      unresolvedThreadEnrollments.every(enrollment =>
        [THREAD_STATES.PENDING, THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(enrollment.state));
    if (!aggregateRecoveryReady && !hasEndpointUnavailableBinding && !hasPersistedRecoveryHolds) {
      throw new Error(`Discord intake recovery is ${aggregateRecoveryState}`);
    }
    if (hasEndpointUnavailableBinding) this.ready = true;
  }

  function startGateway(secretFile) {
    const epoch = ++this.lifecycleEpoch;
    const close = Promise.withResolvers();
    const result = Promise.withResolvers();
    const startup = { disconnectDetail: null, error: null, reject: close.reject };
    startingGateways.set(this, startup);
    this.startPromise = result.promise;
    const ensureStarting = step => {
      if (startup.error) throw startup.error;
      if (!this.isCurrentLifecycle(epoch)) {
        throw recoveryError(CODEX_VALIDATION_KINDS.STOPPED, `Discord startup was stopped during ${step}`);
      }
    };
    const finishStart = () => {
      this.starting = false;
      this.startPromise = null;
      startingGateways.delete(this);
    };
    const rejectStart = error => {
      this.started = false;
      try {
        this.readyConnection = null;
        this.ready = false;
        this.setTransportReady(false);
        this.resolveInteractionRecovery(false);
        this.discordToken = null;
      } catch (cleanupError) {
        error = caughtError(cleanupError);
      }
      finishStart();
      result.reject(startup.error ?? error);
    };
    const work = (async () => {
      this.ready = false;
      this.starting = true;
      this.started = false;
      this.readyConnection = null;
      this.setTransportReady(false);
      this.notSubmittedFollowUp.resetUnreadableNoticeLog();
      const loginConnection = this.connectionEpoch;
      this.createInteractionRecoveryBarrier();
      ensureStarting('login');
      this.consumer.clearMissingTranscripts();
      this.state.pruneExpiredTransportReceiptWaits();
      const token = readSecret(secretFile);
      this.discordToken = token;
      await this.client.login(token);
      ensureStarting('login');
      if (loginConnection === this.connectionEpoch) this.readyConnection = loginConnection;
      try {
        await this.registerApplicationCommand();
      } catch (error) {
        ensureStarting('application command registration');
        this.logger(`Discord application command registration failed: ${caughtError(error).message}`);
      }
      ensureStarting('application command registration');
      this.autoEnrollmentSince = discordIdAt(Date.now());
      const boundParents = [];
      for (const binding of this.state.listBindings().filter(binding => binding.active)) {
        const handoff = this.state.recoverInterruptedOrdinaryHandoffIntake?.(binding.channelId, binding);
        ensureStarting('handoff recovery');
        const marker = this.state.ensureAutoEnrollmentMarker(binding.channelId, this.autoEnrollmentSince);
        if (marker && !handoff?.deferred) boundParents.push({ binding, marker });
      }
      await scanStartupThreads(this, boundParents, epoch, waitForRecoveryOperation);
      ensureStarting('thread scan');
      let recovery = null;
      if (startup.disconnectDetail === null) {
        recovery = await this.recoverTransport('startup', epoch);
      }
      ensureStarting('recovery');
      if (startup.disconnectDetail === null) validateStartupRecovery.call(this, recovery);
      this.started = true;
      this.setTransportReady(startup.disconnectDetail === null && this.readyConnection === this.connectionEpoch);
      if (startup.disconnectDetail === null && recovery?.error) this.handOffFailedRecovery('startup', epoch);
      this.flushLegacyParentReconciliation();
      this.resolveInteractionRecovery(this.transportReady);
      this.schedulePendingHandoffRecoveryPoll();
      ensureStarting('setup');
      this.acknowledgments ??= watchAcknowledgments({
        state: this.state,
        send: (message, reaction) => this.sendAcknowledgment(message, reaction),
        deliver: this.deliverAcknowledgment,
        onAcknowledged: messageId => {
          if (this.stopping) return null;
          const message = this.state.getMessage(messageId);
          if (![MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLY_READY].includes(message?.state)) return ACK_WAITING;
          this.consumer?.releaseAcknowledged?.(messageId);
          return this.reconcilePending(undefined, {
            allowPaused: true,
            readyOnly: true,
            channelIds: [message.channelId],
            messageIds: [messageId]
          });
        },
        logger: this.logger
      });
    })();
    const setup = work.then(() => {
      ensureStarting('setup');
      if (startup.disconnectDetail !== null) {
        // A failed disconnect mark or a later startup write can leave a binding ready on the retired connection.
        for (const binding of this.state.listBindings()) {
          if (!binding.active || binding.readiness !== READINESS.READY) continue;
          this.state.setBindingReadiness(binding.channelId, READINESS.RECOVERING, startup.disconnectDetail, binding);
        }
        this.logger('Discord Gateway is up and waiting for the connection to be ready');
      }
    });
    Promise.race([setup, close.promise]).then(() => {
      try {
        ensureStarting('setup');
        if (startup.disconnectDetail !== null && this.readyConnection === this.connectionEpoch) {
          this.beginReconnectRecovery('startup reconnect');
        }
        ensureStarting('setup');
      } catch (error) {
        rejectStart(error);
        return;
      }
      finishStart();
      result.resolve();
    }, rejectStart);
    return result.promise;
  }

  return {
    hasStartupDisconnect(gateway) {
      return startingGateways.get(gateway)?.disconnectDetail != null;
    },
    noteStartupDisconnect(gateway, detail, terminalClose) {
      const startup = startingGateways.get(gateway);
      if (!startup || startup.error) return;
      startup.disconnectDetail = detail;
      if (!terminalClose) return;
      const { GatewayCloseCodes } = require('discord.js');
      const closeCode = terminalClose.code;
      const name = typeof closeCode === 'number' ? GatewayCloseCodes[closeCode] : undefined;
      const reason = name?.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() ||
        'unrecoverable Gateway close';
      const code = closeCode === undefined ? '' : `${closeCode}: `;
      startup.error = recoveryError(STARTUP_DISCONNECT, `Discord refused Gateway startup (${code}${reason})`);
      startup.error.closeCode = closeCode;
      startup.reject(startup.error);
    },
    start(secretFile) {
      try {
        if (this.stopping) throw new Error('Discord gateway is stopping');
        if (stoppedGateways.has(this)) {
          throw new Error('A stopped Discord Gateway cannot be started again. Create a new Gateway.');
        }
        return this.startPromise ?? startGateway.call(this, secretFile);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    async stop() {
    if (this.stopPromise) return this.stopPromise;
    stoppedGateways.add(this);
    this.lifecycleEpoch += 1;
    this.connectionEpoch += 1;
    this.readyConnection = null;
    this.stopping = true;
    this.consumer.stopTranscriptSearch();
    this.started = false;
    this.setTransportReady(false);
    this.resolveInteractionRecovery(false);
    invalidateReconciliationWaiters(this.client);
    for (const timer of this.liveAttachmentRecoveryTimers) clearImmediate(timer);
    this.liveAttachmentRecoveryTimers.clear();
    this.reconnectThreadDiscovery.clear();
    this.recoveryHandoff.clear();
    this.deletedAnswerRetry.clear();
    for (const channelId of this.attachmentIntakeBlockedChannels) this.consumer.releaseIntake(channelId);
    this.attachmentIntakeBlockedChannels.clear();
    this.attachmentIntakeRetryPendingChannels.clear();
    this.attachmentIntakeRetryMessages.clear();
    this.attachmentIntakeRetryInFlight.clear();
    if (this.deferredHandoffRecoveryTimer) clearTimeout(this.deferredHandoffRecoveryTimer);
    this.deferredHandoffRecoveryTimer = null;
    this.deferredHandoffRecoveryTimerDeadline = null;
    if (this.pendingHandoffRecoveryPollTimer) clearTimeout(this.pendingHandoffRecoveryPollTimer);
    this.pendingHandoffRecoveryPollTimer = null;
    this.deferredHandoffRecoveryChannels.clear();
    this.pendingHandoffRecoveryChannels.clear();
    this.pendingFullRecovery = false;
    this.pendingRecoveryChannels.clear();
    for (const request of this.pendingRecoveryRequests.splice(0)) request.waiter?.stop?.();
    this.recoveryRetryScheduledChannels.clear();
    this.closingCustodyRetries.clear();
    this.deferredHandoffRecoveryDelayMs = DEFERRED_HANDOFF_RECOVERY_INITIAL_DELAY_MS;
    this.stopPromise = (async () => {
      this.ready = false;
      this.recoveryController?.abort();
      this.decisionRecoveryController?.abort();
      this.liveCheckpointController?.abort();
      const recovery = this.recoveryPromise;
      const reconnect = this.reconnectPromise;
      const liveCheckpoint = this.liveCheckpointPromise;
      await Promise.allSettled([recovery, reconnect, liveCheckpoint].filter(Boolean));
      if (this.liveCheckpointRetryTimer) clearTimeout(this.liveCheckpointRetryTimer);
      this.liveCheckpointRetryTimer = null;
      this.liveCheckpointRetryChannels = null;
      this.liveCheckpointRetryDelayMs = LIVE_CHECKPOINT_RETRY_INITIAL_DELAY_MS;
      this.liveIntakeCounts.clear();
      for (const controller of this.controllers) controller.abort();
      for (const controller of this.receiptControllers) controller.abort();
      const acknowledgmentStop = this.acknowledgments?.stop();
      this.acknowledgments = null;
      this.consumer.abortNativeWork();
      await Promise.allSettled([...this.inFlight]);
      this.discardStoppedEnrollmentMessages();
      this.discoveredThreadGenerations.clear();
      this.overflowThreadDiscoveries.clear();
      await this.consumer.waitForNativeWork();
      await this.consumer.waitForReceipts();
      await acknowledgmentStop;
      this.client.off?.('messageCreate', this.boundMessage);
      this.client.off?.('threadCreate', this.boundThreadCreate);
      this.client.off?.('threadDelete', this.boundThreadDelete);
      this.client.off?.('interactionCreate', this.boundInteraction);
      this.client.off?.('shardResume', this.boundResume);
      this.client.off?.('resume', this.boundResume);
      this.client.off?.('shardDisconnect', this.boundDisconnect);
      this.client.off?.('shardReconnecting', this.boundReconnecting);
      this.client.off?.('shardReady', this.boundShardReady);
      try {
        if (typeof this.client.destroy === 'function') await this.client.destroy();
      } finally {
        this.discordToken = null;
      }
    })();
    try { await this.stopPromise; }
    finally {
      this.stopPromise = null;
      this.stopping = false;
    }
  }
  };
}

module.exports = { createGatewayLifecycleHandlers };
