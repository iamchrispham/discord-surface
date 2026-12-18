'use strict';

const { guardListener, scheduleMicrotask } = require('../scheduled-callback');
const { caughtError } = require('./recovery-fetch');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { MESSAGE_SET_ASIDE, readMessageForWork, clearRepairedMessages } = require('../state/unreadable-message');
const { TranscriptSearchTimeout } = require('../../dist/native/transcript-search');
const { awaitsVoiceTranscript } = require('../voice-transcript/store');
const { nativeOwnerKey, ownerHoldCovers, ownerHoldKey, ownerHoldScope, ownerRouteKey,
  unreadyThreadHold } = require('../state/owner-hold');

function createPendingReconciliationHandlers({ heldParentRequestIds, MESSAGE_STATES, CODEX_VALIDATION_KINDS, recoveryKind, waitForRecoveryOperation, startReconciliationLookup, recoveryFetch, attachReconciliationWaiter, storeReconciliationSnapshot, hasReconciliationLookup, assertPublicThread, storedChannelMatches, conductorMarkerMatchesTopic, DISPATCH_OUTCOMES }) {
  return {
    async reconcilePending(before, signal, readyOnly = false, channelIds = null, messageIds = null, onClaudeHandover, qualifiedThread = null, launchRelease = null) {
      // Each launch would be refused, and the rest of the pass would still try every waiting answer on every channel.
      if (!launchRelease && messageIds?.length && messageIds.every(messageId => this.consumer?.launchReleased?.(messageId) === false)) {
        return HANDOFF_NOT_RUN;
      }
      const readWorkMessage = messageId => readMessageForWork(this.state, messageId, { logger: this.logger });
      const getWorkMessage = messageId => readWorkMessage(messageId).message;
      const deadline = Date.now() + this.recoveryTimeoutMs;
      const passLifecycle = this.lifecycleEpoch;
      const passConnectionEpoch = this.connectionEpoch;
      const reconciliationConnection = { gateway: this, epoch: passConnectionEpoch };
      const retainNativeObservation = qualifiedThread?.retainNativeObservation === true;
      const continueDelivery = qualifiedThread?.continueDelivery === true;
      let previousDelivery = qualifiedThread?.previousDelivery;
      const onDeliveryDeadline = qualifiedThread?.onDeliveryDeadline;
      const timedDelivery = typeof onDeliveryDeadline === 'function';
      const qualifiedThreadId = qualifiedThread?.threadId ?? qualifiedThread?.channel?.id;
      const selectedChannels = channelIds ? new Set(channelIds) : null;
      const selectedMessages = messageIds ? new Set(messageIds) : null;
      if (selectedChannels && selectedMessages) {
        for (const channelId of [...selectedChannels]) {
          const enrollment = this.state.getThreadEnrollment(channelId);
          if (!enrollment?.active || !enrollment.parentChannelId) continue;
          const heldParentIds = heldParentRequestIds(this.state, [enrollment.parentChannelId], [channelId]);
          if (heldParentIds.some(messageId => selectedMessages.has(messageId))) {
            selectedChannels.add(enrollment.parentChannelId);
          }
        }
      }
      this.consumer?.releaseHandledWithoutPost?.();
      this.consumer?.recheckOwnerHolds?.();
      const isHeldDurable = message => message.state === 'submitted' || message.state === 'reply_ready';
      const inScope = message => (!selectedMessages || selectedMessages.has(message.id)) &&
        (!selectedChannels || selectedChannels.has(message.channelId) || selectedChannels.has(message.deliveryChannelId));
      const ownedDelivery = message => message.deliveryChannelId && message.deliveryChannelId !== message.channelId &&
        message.deliveryChannelId !== qualifiedThreadId &&
        this.threadDeadlineRetry?.ownsDelivery(message.deliveryChannelId);
      const allowed = message => inScope(message) &&
        (!readyOnly || this.state.getMessageRoute(message.deliveryChannelId || message.channelId)?.ready ||
          isHeldDurable(message));
      this.startDecisionRecovery(signal, selectedChannels, false, launchRelease);
      const noticeScope = { channelIds: selectedChannels && [...selectedChannels], messageIds: selectedMessages && [...selectedMessages] };
      const notices = this.notSubmittedFollowUp;
      for (const message of notices.readFailureNotices(noticeScope)) {
        const threadDecision = message.decisionResult && message.deliveryChannelId !== message.channelId;
        if (threadDecision || allowed(message)) notices.resendFailureNotice(message);
      }
      for (const message of notices.readUncertainNotices().filter(inScope)) notices.noteUncertain(message);
      const candidates = this.state.recoveryCandidates(before);
      if (!signal?.aborted) clearRepairedMessages(this.state, candidates.filter(inScope), this.logger);
      const retryOrder = messageIds ? new Map(messageIds.map((messageId, index) => [messageId, index])) : null;
      const ordered = candidates.filter(allowed).sort((a, b) => {
        if (retryOrder) return retryOrder.get(a.id) - retryOrder.get(b.id);
        return a.createdAt.localeCompare(b.createdAt);
      });
      const blockedOwners = new Set();
      const block = message => {
        const stored = readWorkMessage(message.id);
        if (stored.setAside) return null;
        const current = stored.message || message;
        const scope = ownerHoldScope(this.state, current);
        if (scope) blockedOwners.add(ownerHoldKey(scope));
        return scope;
      };
      let reconciliationRetryQueued = false;
      const reconciliationRetryMessageIds = [];
      const queueReconciliationRetry = messageIdsToRetry => {
        if (this.stopping || signal?.aborted) return;
        for (const messageId of messageIdsToRetry || []) {
          if (!reconciliationRetryMessageIds.includes(messageId)) reconciliationRetryMessageIds.push(messageId);
        }
        if (reconciliationRetryQueued || !reconciliationRetryMessageIds.length) return;
        reconciliationRetryQueued = true;
        const retryReconciliation = () => {
          const retryMessageIds = [...reconciliationRetryMessageIds];
          if (this.stopping || signal?.aborted || !retryMessageIds.length) return;
          const threadRetries = new Map();
          const immediateIds = [];
          for (const messageId of retryMessageIds) {
            const { message, setAside } = readWorkMessage(messageId);
            if (setAside || (message && ownedDelivery(message))) continue;
            const thread = message && unreadyThreadHold(this.state, message);
            if (!thread) { immediateIds.push(messageId); continue; }
            const ids = threadRetries.get(thread.threadId) || [];
            ids.push(messageId);
            threadRetries.set(thread.threadId, ids);
          }
          const retry = messageIds => {
            if (!messageIds.length) return Promise.resolve();
            const pass = () => this.reconcilePending(before, {
              allowPaused: true,
              readyOnly: true,
              channelIds,
              messageIds
            });
            return pass().catch(error => {
              this.logger(`Discord reply reconciliation retry failed: ${caughtError(error).message}`);
              this.recoveryHandoff.retry(`reply reconciliation ${messageIds.join(' ')}`, pass);
            });
          };
          // Drain this batch once its reads succeed and before the awaited pass, so later settlements can queue a new one.
          reconciliationRetryMessageIds.splice(0, retryMessageIds.length);
          retry(immediateIds).then(async () => {
            for (const [threadId, ids] of threadRetries) {
              const recoverThread = async () => {
                const recovery = await this.recoverTransport('accepted custody recovery retry', passLifecycle, [threadId]);
                if (this.state.getMessageRoute(threadId)?.ready) return retry(ids);
                if (recovery?.error) throw recovery.error;
                this.logger(`Discord accepted custody recovery retry held: ${recovery?.state || 'unavailable'}`);
                return HANDOFF_NOT_RUN;
              };
              try { await recoverThread(); }
              catch (error) {
                this.logger(`Discord accepted custody recovery retry failed: ${caughtError(error).message}`);
                this.recoveryHandoff.retry(`accepted custody recovery ${threadId} / ${ids.join(' ')}`, recoverThread);
              }
            }
          }).catch(() => {});
        };
        scheduleMicrotask('reply reconciliation retry', () => {
          reconciliationRetryQueued = false;
          this.recoveryHandoff.attempt(retryKey, retryReconciliation);
        }, this.logger);
      };
      // One key per pass: a failed batch stays queued under it until its reads succeed.
      const retryKey = Symbol('reply reconciliation retry');
      const storedMessages = new Map();
      const storedMessageFor = message => {
        let storedMessage = storedMessages.get(message.id);
        if (!storedMessage) {
          storedMessage = {
            ...message,
            id: message.id,
            guildId: message.guildId,
            channelId: message.deliveryChannelId || message.channelId,
            content: message.content,
            author: { id: message.authorId, bot: false }
          };
          storedMessages.set(message.id, storedMessage);
        }
        return storedMessage;
      };
      const canDeliverSettledReply = (message, storedMessage) => {
        if (!storedMessage.channel) return false;
        const route = this.state.getMessageRoute(message.deliveryChannelId || message.channelId);
        if (!route?.ready) return false;
        const permission = this.historyPermission(storedMessage.channel, { requireSend: true });
        return permission.known && permission.allowed;
      };
      // Tracked like live work, so stop aborts it and waits for it.
      const queueReplyBehindRoute = (replyMessage, replyResult) => {
        const controller = new AbortController();
        this.controllers.add(controller);
        const rerun = () => this.reconcilePending(undefined,
          { allowPaused: true, readyOnly: true, channelIds: [replyMessage.channelId], messageIds: [replyMessage.id] });
        const work = this.consumer.deliverReply(replyMessage, replyResult, controller.signal)
          .catch(error => this.recoveryHandoff.retry(`queued reply ${replyMessage.id}`, rerun, error))
          .finally(() => this.controllers.delete(controller));
        this.inFlight.add(work);
        work.finally(() => this.inFlight.delete(work));
      };
      // F14 phase 1: admit every eligible submitted native observation up front through
      // the existing per-owner queue ordering/deduplication/cancellation, WITHOUT
      // spending the network deadline and WITHOUT waiting for native completion.
      // Admission never dispatches or replies; a later native completion still needs
      // its own reconciliation pass to reach reply.
      for (const message of ordered) {
        if (signal?.aborted) break;
        if (message.state !== 'submitted') continue;
        const storedMessage = storedMessageFor(message);
        try {
          const admitted = this.consumer.resumeSubmitted(storedMessage, retainNativeObservation ? undefined : signal, {
            continueUntilFinal: true,
            deferReply: () => {
              const deferred = !canDeliverSettledReply(message, storedMessage);
              if (deferred && !storedMessage.channel &&
                getWorkMessage(message.id)?.state === MESSAGE_STATES.REPLY_READY) queueReconciliationRetry([message.id]);
              return deferred;
            }
          });
          // Admission observes existing submitted work; its settlement is handled by the
          // owning observer/queue, so a rejected admission must not become an unhandled
          // rejection in the recovery pass.
          if (admitted && typeof admitted.catch === 'function') admitted.catch(() => {});
        } catch (error) {
          if (recoveryKind(error) === CODEX_VALIDATION_KINDS.STOPPED) break;
          if (!readWorkMessage(message.id).setAside) this.state.markObservationUnavailable(message.id, caughtError(error));
        }
      }
      // F14 phase 2: the existing bounded channel fetch / reply reconciliation.
      for (let candidateIndex = 0; candidateIndex < ordered.length; candidateIndex += 1) {
        const message = ordered[candidateIndex];
        if (signal?.aborted) return this.state.recoveryCandidates(before).filter(allowed);
        if (ownedDelivery(message)) continue;
        if (blockedOwners.has(nativeOwnerKey(message)) || blockedOwners.has(ownerRouteKey(message))) continue;
        // No lookup and no write for a notice held for explicit recovery or a voice message still waiting for its
        // transcript: its session stays blocked behind it, and the pass never waits on a transcription.
        if (message.state === MESSAGE_STATES.ACCEPTED &&
            (this.state.awaitsExplicitCourierRecovery(message) || awaitsVoiceTranscript(message))) {
          block(message);
          continue;
        }
        const threadHold = unreadyThreadHold(this.state, message);
        if (threadHold?.adopted) {
          blockedOwners.add(ownerHoldKey({ ownerKey: nativeOwnerKey(message), threadId: threadHold.threadId }));
          continue;
        }
        const storedMessage = storedMessageFor(message);
        let result;
        let channel;
        let channelFetchStarted = false;
        // Tracks whether THIS pass actually registered its settlement waiter on an
        // owned in-flight lookup. Distinct from channelFetchStarted, which records
        // only whether this pass initiated the SDK fetch: an adopting reconnect
        // attaches to an already-pending promise without starting a fetch.
        let waiterAttached = false;
        let lookupAbandoned = false;
        let deferredRetryMessageIds = [];
        let releaseLookupWaiter = null;
        const lookupDestinationId = message.deliveryChannelId || message.channelId;
        try {
          channel = await waitForRecoveryOperation(
            () => {
              if (qualifiedThread?.channel?.id === lookupDestinationId && this.isCurrentBinding(qualifiedThread.binding)) {
                return qualifiedThread.channel;
              }
              const lookupPromise = startReconciliationLookup(
                this.client,
                lookupDestinationId,
                message.id,
                () => recoveryFetch(() => {
                  channelFetchStarted = true;
                  return this.client.channels.fetch(lookupDestinationId);
                }),
                reconciliationConnection
              );
              releaseLookupWaiter = attachReconciliationWaiter(this.client, lookupDestinationId, {
                isCurrent: () => !this.stopping && this.isCurrentLifecycle(passLifecycle) &&
                  passConnectionEpoch === this.connectionEpoch,
                settled: settledChannel => {
                  // A caller whose bounded wait ended must not lose the lookup. Save
                  // the one-use snapshot for this exact continuation and wake it via
                  // the existing retry producer only when this pass gave up waiting.
                  // Same-owner successors stay here until the predecessor is queued.
                  if (!lookupAbandoned) return;
                  storeReconciliationSnapshot(this.client, lookupDestinationId, message.id, settledChannel, reconciliationConnection);
                  if (this.stopping || signal?.aborted || !this.isCurrentLifecycle(passLifecycle) ||
                      passConnectionEpoch !== this.connectionEpoch) return;
                  queueReconciliationRetry([message.id, ...deferredRetryMessageIds]);
                },
                failed: () => {
                  if (!lookupAbandoned || this.stopping || signal?.aborted ||
                      !this.isCurrentLifecycle(passLifecycle) ||
                      passConnectionEpoch !== this.connectionEpoch) return;
                  queueReconciliationRetry([message.id, ...deferredRetryMessageIds]);
                }
              });
              // Only an actually owned in-flight lookup gives this pass late
              // settlement interest. A consumed one-use snapshot resolves without
              // registering an entry, so it must leave this false.
              waiterAttached = hasReconciliationLookup(this.client, lookupDestinationId);
              return lookupPromise;
            },
            signal,
            deadline
          );
          releaseLookupWaiter?.();
        } catch (error) {
          if (recoveryKind(error) === CODEX_VALIDATION_KINDS.STOPPED) {
            releaseLookupWaiter?.();
            return this.state.recoveryCandidates(before).filter(allowed);
          }
          if (channelFetchStarted || waiterAttached) this.markThreadDeliveryUnavailable(message, error, true);
          const scope = block(message);
          const lookupTimedOut = recoveryKind(error) === CODEX_VALIDATION_KINDS.DEADLINE;
          if (lookupTimedOut && onDeliveryDeadline) {
            onDeliveryDeadline();
            releaseLookupWaiter?.();
          } else if (lookupTimedOut && waiterAttached) {
            lookupAbandoned = true;
            // Rotate unrelated candidates ahead of the retry, but keep undispatched
            // custody for this native owner in its original order. A destination
            // whose single-flight lookup is still owned is NOT requeued here: its
            // attached waiter wakes it on genuine settlement, and requeuing it every
            // deadline would be the endless replacement chain the ruling forbids.
            const lookupInFlight = hasReconciliationLookup(this.client, lookupDestinationId);
            const laterCandidates = ordered.slice(candidateIndex + 1);
            const laterOwnerIds = [];
            const otherOwnerIds = [];
            for (const candidate of laterCandidates) {
              if (ownerHoldCovers(scope, candidate)) laterOwnerIds.push(candidate.id);
              else otherOwnerIds.push(candidate.id);
            }
            if (lookupInFlight) deferredRetryMessageIds = laterOwnerIds;
            const retryMessageIds = lookupInFlight
              ? otherOwnerIds
              : [...otherOwnerIds, message.id, ...laterOwnerIds];
            queueReconciliationRetry(retryMessageIds);
          }
          if (!channelFetchStarted) {
            if (!waiterAttached) continue;
            if (!ownedDelivery(message)) queueReconciliationRetry([message.id, ...deferredRetryMessageIds]);
          }
          this.state.markObservationUnavailable(message.id, caughtError(error));
          continue;
        }
        if (!channel) {
          const error = new Error('Discord channel is unavailable during recovery');
          this.markThreadDeliveryUnavailable(message, error);
          block(message);
          this.state.markObservationUnavailable(message.id, error);
          continue;
        }
        if (message.deliveryChannelId && message.deliveryChannelId !== message.channelId) {
          try { assertPublicThread(channel, this.state.getBinding(message.channelId), message.deliveryChannelId, this.client.user); }
          catch (error) {
            this.markThreadDeliveryUnavailable(message, error);
            block(message);
            continue;
          }
        } else {
          const binding = this.state.getBinding(message.channelId);
          if (!binding?.active || !storedChannelMatches(channel, message)) {
            block(message);
            continue;
          }
          if (isHeldDurable(message)) {
            const ordinary = this.state.isOrdinaryBinding?.(binding) === true;
            if ((ordinary && channel.guildId && channel.guildId !== binding.guildId) ||
                (!ordinary && !conductorMarkerMatchesTopic(channel.topic, binding))) {
              block(message);
              continue;
            }
            const permission = this.historyPermission(channel, { requireSend: true });
            if (!permission.known || !permission.allowed) {
              block(message);
              continue;
            }
          }
        }
        storedMessage.channel = channel;
        // F11: attach the verified channel to the ORIGINAL observation entry without
        // replacing its promise/observer, so a deferred reply on the existing work can
        // still deliver after the recovery fetch that failed once finally succeeds.
        this.consumer?.refreshNativeWorkChannel?.(storedMessage);
        if (!this.state.getMessageRoute(message.deliveryChannelId || message.channelId)?.ready &&
            !isHeldDurable(message)) {
          block(message);
          continue;
        }
        let recoveryOperationStarted = false;
        let waitingForRetainedWork = false;
        try {
          const startRecoveryOperation = operation => {
            recoveryOperationStarted = true;
            return operation();
          };
          const waitForRetainedWork = start => {
            waitingForRetainedWork = true;
            return waitForRecoveryOperation(() => {
              const work = start();
              const finished = qualifiedThread.watchDelivery(deadline);
              work.then(finished, finished);
              return work;
            }, signal, deadline);
          };
          const settleReplyDeadline = () => this.recoveryHandoff.attempt(`reply ${message.id}`,
            this.unrecordedReplySettlement(message.id, 'Discord recovery deadline exceeded while delivering reply'));
          const deliverReplyWithinRecovery = (replyMessage, replyResult) => {
            if (timedDelivery) {
              return waitForRetainedWork(() => this.consumer.deliverRetainedReply(replyMessage, replyResult));
            }
            // A reply behind another on its route waits outside the pass, so replies on other routes never wait for it.
            if (this.consumer.replyRouteBusy(replyMessage)) {
              queueReplyBehindRoute(replyMessage, replyResult);
              return replyResult;
            }
            const deliveryController = new AbortController();
            const settle = () => {
              deliveryController.abort();
              settleReplyDeadline();
            };
            const relayAbort = guardListener('reply delivery abort', settle, this.logger);
            if (signal?.aborted) settle();
            else signal?.addEventListener('abort', relayAbort, { once: true });
            return waitForRecoveryOperation(
              () => startRecoveryOperation(() => this.consumer.deliverReply(replyMessage, replyResult, deliveryController.signal)),
              signal,
              deadline,
              settle
            ).finally(() => signal?.removeEventListener('abort', relayAbort));
          };
          if (timedDelivery) {
            if (previousDelivery) {
              waitingForRetainedWork = true;
              await waitForRecoveryOperation(() => previousDelivery, signal, deadline);
              previousDelivery = null;
              waitingForRetainedWork = false;
            }
            const predecessors = this.consumer.activeDeliveryPredecessors(message);
            if (predecessors.length) {
              await waitForRetainedWork(() => Promise.allSettled(predecessors));
              waitingForRetainedWork = false;
            }
          }
          const waitForReply = continueDelivery || (timedDelivery && candidateIndex + 1 < ordered.length);
          if (message.state === 'accepted') {
            for (let attempt = 0; attempt < 2; attempt += 1) {
              recoveryOperationStarted = false;
              let releasePassSignal;
              let deadlineFired = false;
              const onNativeWorkStart = onDeliveryDeadline && (release => {
                waitingForRetainedWork = Boolean(waitForReply);
                if (deadlineFired || Date.now() >= deadline) release();
                else releasePassSignal = release;
                return qualifiedThread.watchDelivery?.(deadline);
              });
              result = await waitForRecoveryOperation(
                () => startRecoveryOperation(() => this.consumer.handleStoredMessage(storedMessage, signal, {
                  continueUntilFinal: true, handoff: !waitForReply, awaitDispatchOutcome: !waitForReply, onClaudeHandover,
                  retainNativeObservation, onNativeWorkStart, launchRelease
                })),
                signal,
                deadline,
                () => {
                  deadlineFired = true;
                  releasePassSignal?.();
                }
              );
              waitingForRetainedWork = false;
              const stillAccepted = result?.status === DISPATCH_OUTCOMES.NOT_SUBMITTED &&
                getWorkMessage(message.id)?.state === 'accepted';
              if (!stillAccepted || result.retryRefusal || result.error instanceof TranscriptSearchTimeout ||
                  !this.state.getMessageRoute(message.deliveryChannelId || message.channelId)?.ready) break;
            }
          } else if (message.state === 'submitted') {
            let current = getWorkMessage(message.id);
            if (timedDelivery && current?.state === MESSAGE_STATES.SUBMITTED) {
              const resume = () => this.consumer.resumeSubmitted(storedMessage, undefined, {
                awaitDelivery: waitForReply,
                continueUntilFinal: true,
                deferReply: () => !canDeliverSettledReply(message, storedMessage)
              });
              if (waitForReply) await waitForRetainedWork(resume);
              else resume()?.catch(() => {});
              current = getWorkMessage(message.id);
            }
            if (current?.state === 'reply_ready') {
              this.state.recoverNativeReplyAcknowledgment(message.id);
              recoveryOperationStarted = false;
              result = await deliverReplyWithinRecovery(storedMessage, { status: current.state, message: current });
            }
          } else {
            this.state.recoverNativeReplyAcknowledgment(message.id);
            recoveryOperationStarted = false;
            result = await deliverReplyWithinRecovery(storedMessage, { status: message.state, message });
          }
          if (result?.status === MESSAGE_SET_ASIDE) continue;
          if (result === DISPATCH_OUTCOMES.NOT_SUBMITTED || result?.status === DISPATCH_OUTCOMES.NOT_SUBMITTED) {
            block(message);
          }
        } catch (error) {
          if (recoveryKind(error) === CODEX_VALIDATION_KINDS.STOPPED) return this.state.recoveryCandidates(before).filter(allowed);
          const { message: current, setAside } = readWorkMessage(message.id);
          if (setAside) continue;
          if (recoveryKind(error) === CODEX_VALIDATION_KINDS.DEADLINE) {
            if (onDeliveryDeadline) {
              onDeliveryDeadline();
              if (waitingForRetainedWork) return this.state.recoveryCandidates(before).filter(allowed);
            } else if (!recoveryOperationStarted || current?.state === 'reply_ready') {
              // The preflight check or reply preparation skipped delivery, so retain custody for a fresh pass.
              queueReconciliationRetry([message.id]);
            }
          }
          block(message);
          this.state.markObservationUnavailable(message.id, caughtError(error));
          continue;
        }
      }
      return this.state.recoveryCandidates(before).filter(allowed);
    }
  };
}

module.exports = { createPendingReconciliationHandlers };
