'use strict';

const { caughtError } = require('./recovery-fetch');
const { discordIdAt } = require('./thread-enrollment');
const { scanStartupThreads } = require('./startup-thread-enrollment');
const { COURIER_RECEIPT_KINDS } = require('../../dist/state/courier-route/constants');
const { escapeHiddenCharacters } = require('../../dist/hidden-characters');
const { readySpeechEngine } = require('../voice-transcript/engine');

const STARTUP_DISCONNECT = 'startup-disconnect';
const startupFinalCloses = new WeakMap();

class GatewayFinalCloseError extends Error {}

function hasStartupFinalClose(gateway) {
  return startupFinalCloses.has(gateway);
}

function displayCloseReason(reason) {
  if (typeof reason !== 'string') return '';
  let display = '';
  for (const character of reason) {
    const escaped = escapeHiddenCharacters(character);
    if (display.length + escaped.length > 200) break;
    display += escaped;
  }
  return display;
}

function handleShardDisconnect(closeEvent, shardId) {
  if (this.stopping) return;
  const starting = this.starting;
  if (starting && hasStartupFinalClose(this)) return;
  const notifyRunning = !starting && this.started && this.onFinalClose;
  const code = closeEvent?.code ?? 'unknown';
  const shard = shardId === undefined ? '' : `, shard ${shardId}`;
  const reason = displayCloseReason(closeEvent?.reason);
  const detail = `(close code ${code}${shard})${reason ? `: ${reason}` : ''}`;
  const error = new GatewayFinalCloseError(`Discord Gateway cannot reconnect ${detail}`);
  if (starting) startupFinalCloses.set(this, error);
  try {
    this.pauseConnection(`Discord shard disconnected ${detail}`);
  } finally {
    if (notifyRunning) this.onFinalClose(error);
    if (starting || notifyRunning) this.logger(`Discord shard disconnected ${detail}`);
  }
}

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

  function startGateway(secretFile) {
    if (this.stopping) throw new Error('Discord gateway is stopping');
    if (stoppedGateways.has(this)) {
      throw new Error('A stopped Discord Gateway cannot be started again. Create a new Gateway.');
    }
    if (this.startPromise) return this.startPromise;
    const epoch = ++this.lifecycleEpoch;
    this.ready = false;
    this.starting = true;
    this.started = false;
    this.readyConnection = null;
    this.setTransportReady(false);
    this.notSubmittedFollowUp.resetUnreadableNoticeLog();
    const loginConnection = this.connectionEpoch;
    this.createInteractionRecoveryBarrier();
    let loggedIn = false;
    const checkFinalClose = () => {
      const error = startupFinalCloses.get(this);
      if (error) throw error;
    };
    const startWork = (async () => {
      this.connectionReport.start();
      this.consumer.clearMissingTranscripts();
      this.state.startFailureNoticeRun();
      this.state.pruneExpiredTransportReceiptWaits();
      // Read before login, so a voice message that arrives while Discord connects meets the engine this start runs with.
      const savedConfig = this.state.getConfig();
      this.state.speechEngine = readySpeechEngine(savedConfig.speechEngine, this.logger);
      const token = readSecret(secretFile);
      this.discordToken = token;
      await this.client.login(token);
      if (!this.isCurrentLifecycle(epoch)) throw recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Discord startup was stopped during login');
      loggedIn = true;
      checkFinalClose();
      if (loginConnection === this.connectionEpoch) {
        this.readyConnection = loginConnection;
        this.recordConnectionReady();
      }
      let startupConfig;
      try {
        startupConfig = this.state.requireConfig(savedConfig);
        await this.registerApplicationCommand(startupConfig.guildId);
      } catch (error) {
        this.logger(`Discord application command registration failed: ${caughtError(error).message}`);
      }
      checkFinalClose();
      this.autoEnrollmentSince = discordIdAt(Date.now());
      const boundParents = [];
      for (const binding of this.state.listBindings().filter(binding => binding.active)) {
        const handoff = this.state.recoverInterruptedOrdinaryHandoffIntake?.(binding.channelId, binding);
        const marker = this.state.ensureAutoEnrollmentMarker(binding.channelId, this.autoEnrollmentSince);
        if (marker && !handoff?.deferred) boundParents.push({ binding, marker });
        checkFinalClose();
      }
      await scanStartupThreads(this, boundParents, epoch, waitForRecoveryOperation);
      checkFinalClose();
      const recoveryConnection = this.connectionEpoch;
      const townHallRead = this.operatorTownHall.recover(startupConfig);
      if (townHallRead) await townHallRead;
      let recovery = { ready: false, state: 'stopped' };
      if (!townHallRead || recoveryConnection === this.connectionEpoch) {
        recovery = await this.recoverTransport('startup', epoch);
      }
      if (!this.isCurrentLifecycle(epoch)) throw recoveryError(CODEX_VALIDATION_KINDS.STOPPED, 'Discord startup was stopped during recovery');
      const reconnectableIntake = recovery.state === 'stopped' && recoveryConnection !== this.connectionEpoch;
      const finalClose = startupFinalCloses.get(this);
      if (finalClose && reconnectableIntake) {
        finalClose.recoveryKind = STARTUP_DISCONNECT;
        finalClose.message = `Discord disconnected during startup intake recovery. ${finalClose.message}`;
      }
      checkFinalClose();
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
      if (!reconnectableIntake && !aggregateRecoveryReady && !hasEndpointUnavailableBinding && !hasPersistedRecoveryHolds) {
        throw new Error(`Discord intake recovery is ${aggregateRecoveryState}`);
      }
      if (hasEndpointUnavailableBinding) this.ready = true;
      const reconnectBeforeSetup = this.reconnectPromise;
      this.started = true;
      this.setTransportReady(!reconnectableIntake && this.readyConnection === this.connectionEpoch, startupConfig);
      if (recovery.error) this.handOffFailedRecovery('startup', epoch);
      this.flushLegacyParentReconciliation();
      this.resolveInteractionRecovery(this.transportReady);
      this.pickupWatchStoreVersion = undefined;
      this.schedulePendingHandoffRecoveryPoll();
      const replaceAcknowledgments = options => {
        if (!this.acknowledgments) return watchAcknowledgments(options);
        const draining = Promise.allSettled([this.acknowledgments.stop()]);
        const watcher = watchAcknowledgments(options);
        return {
          drain: watcher.drain,
          wakeBy: watcher.wakeBy,
          async stop() {
            try { await watcher.stop(); }
            finally { await draining; }
          }
        };
      };
      this.acknowledgments = replaceAcknowledgments({
        state: this.state,
        send: (message, reaction) => this.sendAcknowledgment(message, reaction),
        deliver: this.deliverAcknowledgment,
        receiptObserver: {
          kind: COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED,
          notify: messageIds => this.consumer.observeResendApprovals(messageIds)
        },
        checkOverdue: now => {
          const due = [this.pickupOverdueReply.check(now), this.voiceTranscriber.check(now), this.voiceMessageReply.check(now)]
            .filter(at => at !== null);
          return due.length ? Math.min(...due) : null;
        },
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
      checkFinalClose();
      if (reconnectableIntake && this.readyConnection === this.connectionEpoch && this.reconnectPromise === reconnectBeforeSetup) {
        this.beginReconnectRecovery('startup');
      }
    })();
    const startPromise = (async () => {
      try {
        await startWork;
        checkFinalClose();
      } catch (error) {
        this.started = false;
        if (loggedIn) checkFinalClose();
        throw error;
      } finally {
        startupFinalCloses.delete(this);
        if (this.startPromise === startPromise) this.startPromise = null;
        this.starting = false;
        if (!this.started) this.readyConnection = null;
        if (!this.started) this.ready = false;
        if (!this.started) this.setTransportReady(false);
        if (!this.started) this.resolveInteractionRecovery(false);
        if (!this.started) this.discordToken = null;
        if (!this.started && !this.stopping) {
          // A shard may authenticate before login rejects.
          this.saveObservedBotUserId();
          this.connectionReport.clear();
        }
      }
    })();
    this.startPromise = startPromise;
    return startPromise;
  }

  return {
    start(secretFile) {
      try { return startGateway.call(this, secretFile); }
      catch (error) { return Promise.reject(error); }
    },
    async stop() {
    if (this.stopPromise) return this.stopPromise;
    stoppedGateways.add(this);
    if (this.observedBotUserId?.scheduled) this.saveObservedBotUserId();
    this.lifecycleEpoch += 1;
    this.connectionEpoch += 1;
    this.readyConnection = null;
    this.stopping = true;
    this.connectionReport.clear();
    this.consumer.stopTranscriptSearch();
    this.voiceTranscriber.stop();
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
      this.deletedAnswerAttempts.abort();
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
      this.answerNotices.saveKnownOutcomes();
      this.discardStoppedEnrollmentMessages();
      this.discoveredThreadGenerations.clear();
      this.overflowThreadDiscoveries.clear();
      await this.consumer.waitForNativeWork();
      await this.consumer.waitForReceipts();
      await acknowledgmentStop;
      this.client.off?.('messageCreate', this.boundMessage);
      this.client.off?.('messageUpdate', this.boundMessageUpdate);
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

module.exports = { createGatewayLifecycleHandlers, GatewayFinalCloseError, handleShardDisconnect, hasStartupFinalClose };
