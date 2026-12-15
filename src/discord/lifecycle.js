'use strict';

const { caughtError } = require('./recovery-fetch');
const { discordIdAt } = require('./thread-enrollment');
const { scanStartupThreads } = require('./startup-thread-enrollment');
const { scheduleMicrotask } = require('../scheduled-callback');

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

  function resetFailedStartup(gateway) {
    gateway.readyConnection = null;
    gateway.ready = false;
    gateway.setTransportReady(false);
    gateway.resolveInteractionRecovery(false);
    gateway.discordToken = null;
  }

  function finishOfflineStartup(gateway, startup) {
    if (startup.error || !gateway.started || gateway.transportReady || startup.disconnectDetail === null ||
        startup.checkedConnection === gateway.connectionEpoch) return;
    for (const binding of gateway.state.listBindings()) {
      if (binding.active && binding.readiness === READINESS.READY) {
        gateway.state.setBindingReadiness(binding.channelId, READINESS.RECOVERING, startup.disconnectDetail, binding);
      }
    }
    if (gateway.state.listBindings().some(binding => binding.active && binding.readiness === READINESS.READY)) {
      throw new Error('Discord startup could not mark disconnected bindings recovering');
    }
    startup.checkedConnection = gateway.connectionEpoch;
    if (!startup.loggedWaiting) {
      startup.loggedWaiting = true;
      gateway.logger('Discord Gateway is up and waiting for the connection to be ready');
    }
  }

  async function runStartup(secretFile, startup) {
    const epoch = ++this.lifecycleEpoch;
    startup.epoch = epoch;
    this.ready = false;
    this.starting = true;
    this.started = false;
    this.readyConnection = null;
    this.setTransportReady(false);
    this.notSubmittedFollowUp.resetUnreadableNoticeLog();
    const loginConnection = this.connectionEpoch;
    this.createInteractionRecoveryBarrier();
    const startPromise = (async () => {
      this.consumer.clearMissingTranscripts();
      this.state.pruneExpiredTransportReceiptWaits();
      const token = readSecret(secretFile);
      this.discordToken = token;
      await this.client.login(token);
      if (startup.error) throw startup.error;
      if (!this.isCurrentLifecycle(epoch)) throw recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Discord startup was stopped during login');
      if (loginConnection === this.connectionEpoch) this.readyConnection = loginConnection;
      try {
        await this.registerApplicationCommand();
      } catch (error) {
        if (startup.error) throw startup.error;
        this.logger(`Discord application command registration failed: ${caughtError(error).message}`);
      }
      if (startup.error) throw startup.error;
      this.autoEnrollmentSince = discordIdAt(Date.now());
      const boundParents = [];
      for (const binding of this.state.listBindings().filter(binding => binding.active)) {
        const handoff = this.state.recoverInterruptedOrdinaryHandoffIntake?.(binding.channelId, binding);
        if (startup.error) throw startup.error;
        const marker = this.state.ensureAutoEnrollmentMarker(binding.channelId, this.autoEnrollmentSince);
        if (marker && !handoff?.deferred) boundParents.push({ binding, marker });
      }
      await scanStartupThreads(this, boundParents, epoch, waitForRecoveryOperation);
      if (startup.error) throw startup.error;
      const recoveryConnection = this.connectionEpoch;
      const recovery = await this.recoverTransport('startup', epoch);
      if (startup.error) throw startup.error;
      if (!this.isCurrentLifecycle(epoch)) throw recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Discord startup was stopped during recovery');
      const intakeInterrupted = recovery.state === 'stopped' && recoveryConnection !== this.connectionEpoch;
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
      if (!intakeInterrupted && !aggregateRecoveryReady && !hasEndpointUnavailableBinding && !hasPersistedRecoveryHolds) {
        throw new Error(`Discord intake recovery is ${aggregateRecoveryState}`);
      }
      if (hasEndpointUnavailableBinding) this.ready = true;
      const reconnectBeforeSetup = this.reconnectPromise;
      this.started = true;
      this.setTransportReady(!intakeInterrupted && this.readyConnection === this.connectionEpoch);
      if (recovery.error) this.handOffFailedRecovery('startup', epoch);
      this.flushLegacyParentReconciliation();
      this.resolveInteractionRecovery(this.transportReady);
      this.schedulePendingHandoffRecoveryPoll();
      this.acknowledgments = watchAcknowledgments({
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
      finishOfflineStartup(this, startup);
      if (!startup.error && intakeInterrupted && this.readyConnection === this.connectionEpoch &&
          this.reconnectPromise === reconnectBeforeSetup) {
        this.beginReconnectRecovery('startup reconnect');
      }
    })();
    this.startPromise = startPromise;
    try { return await startPromise; }
    catch (error) {
      if (!startup.error) this.started = false;
      throw error;
    }
    finally {
      if (!startup.error) {
        if (this.startPromise === startPromise) this.startPromise = null;
        this.starting = false;
        if (!this.started) resetFailedStartup(this);
      }
    }
  }

  function startGateway(secretFile) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const startup = {
      promise, epoch: null, disconnectDetail: null, error: null, checkedConnection: null, loggedWaiting: false,
      fail: error => {
        if (startingGateways.get(this) !== startup) return;
        startingGateways.delete(this);
        if (startup.error && this.lifecycleEpoch === startup.epoch) this.lifecycleEpoch += 1;
        this.started = false;
        this.starting = false;
        this.startPromise = null;
        try { resetFailedStartup(this); }
        catch (cleanupError) { error = caughtError(cleanupError); }
        reject(startup.error ?? error);
      }
    };
    startingGateways.set(this, startup);
    // An extra reaction would reorder queued ready events relative to the public result.
    runStartup.call(this, secretFile, startup).then(() => {
      if (startup.error) return startup.fail(startup.error);
      try { finishOfflineStartup(this, startup); }
      catch (error) { return startup.fail(caughtError(error)); }
      if (startup.error) return startup.fail(startup.error);
      startingGateways.delete(this);
      resolve();
    }, error => {
      if (startup.error) return startup.fail(startup.error);
      startingGateways.delete(this);
      reject(error);
    });
    return promise;
  }

  return {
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
      scheduleMicrotask('Discord startup close', () => startup.fail(startup.error), gateway.logger);
    },
    start(secretFile) {
      try {
        if (this.stopping) throw new Error('Discord gateway is stopping');
        if (stoppedGateways.has(this)) {
          throw new Error('A stopped Discord Gateway cannot be started again. Create a new Gateway.');
        }
        return startingGateways.get(this)?.promise ?? startGateway.call(this, secretFile);
      } catch (error) {
        return Promise.reject(caughtError(error));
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
