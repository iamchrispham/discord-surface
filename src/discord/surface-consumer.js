const path = require('node:path');
const { createIntakeSerialization } = require('./intake-serialization');
const { createCourierPickupDeadline } = require('./courier-pickup-deadline');
const { PREFIX: AGENT_PREFIX } = require('../agent-message');
const { WATCHER_NOTICE_PREFIX } = require('../watcher-notice');
const { TOWN_HALL_CHILD_CONTRACT } = require('../town-hall-child');
const { AGENT_ATTACHMENT_FILENAME, normalizeAgentMessage } = require('../agent-attachment');
const { ACK_WAITING, acknowledgmentCommand } = require('../acknowledgment');
const { codexPrompt, dispatchAndObserve, agentCompletionCommand, isCodexWatcherNotice, watcherNoticeCompletionCommand, observeSubmitted, untilStored } = require('../native');
const { readInitialCursorAsync } = require('../../dist/native/observation');
const { TranscriptSearch, TranscriptSearchTimeout } = require('../../dist/native/transcript-search');
const { clearMissingTranscripts, writeMissingTranscript } = require('../state/missing-transcripts');
const { MESSAGE_STATES, READINESS, RECOVERY_LIMITS } = require('../state');
const { COURIER_OUTCOME_REASONS, COURIER_OUTCOMES, COURIER_RESULT_STATUSES, courierAuthorizationReason, courierPromptLimit,
  isCourierOriginAllowed } = require('../state/courier-route');
const { THREAD_STATES } = require('../state/thread-enrollment');
const { createTransportReceiptDelivery } = require('./transport-receipts');
const { createOwnerAdmission } = require('./owner-admission');
const { optionalReplyContext } = require('./reply-context-fetch');
const { createReplyDelivery } = require('./reply-delivery');
const { caughtError } = require('./recovery-fetch');
const { notSubmittedRow } = require('./not-submitted-follow-up');
const { MESSAGE_SET_ASIDE, readMessageForWork, logSetAsideMessage } = require('../state/unreadable-message');
const { awaitsVoiceTranscript } = require('../voice-transcript/store');

function createSurfaceConsumer(options, { recoveryError, recoveryKind, compareDiscordIds, bindingIdentityMatches, eventToInput, classifyReplyError }) {
  const { state, stateDir = path.dirname(state.dbPath), providers, sendReply, sendTransportReceipt, prepareReply, trackReceipt, observeOptions: observerOptions = {},
    agentCredential = () => null, agentAttachmentFetch = globalThis.fetch,
    agentAttachmentTimeoutMs = RECOVERY_LIMITS.timeoutMs, agentBotId = () => null, readyForLiveIntake = null, courierRoute = null,
    observeOperatorTownHallEcho = null, holdsDispatch = null,
    onUnrecordedReply = null, onNotSubmitted = null, onUncertain = null, waitingForRefusalRetry = null,
    onUnsettledHold = null, cancelUnsettledHold = null, onSettledPredecessor = null, canRecoverResends, heldAfterLaunchFailure = null,
    onLaunched = null, onVoiceAccepted = null } = options;
  const transcriptSearch = observerOptions.transcriptSearch || new TranscriptSearch({
    onMissing: (key, fact) => writeMissingTranscript(state, key, fact), logger: observerOptions.logger
  });
  const observeOptions = { ...observerOptions, transcriptSearch };
  const readWorkMessage = messageId => readMessageForWork(state, messageId, { logger: observeOptions.logger });
  const { issueTransportReceipt, launchTransportReceipt, waitForReceipts } = createTransportReceiptDelivery({
    state, sendTransportReceipt, trackReceipt, stopping: observeOptions.stopping
  });
  const { activeDeliveryPredecessors, abortNativeWork, enqueueOwnerWork, existingNativeWork, hasCurrentNativeAcknowledgment, holdOnReadFailure, observeResendApprovals, refreshCourierCustodyBlock, refreshNativeWorkChannel, recheckOwnerHolds, releaseAcknowledged, releaseHandledWithoutPost, startNativeWork, waitForNativeWork, retryRetiredCourierWork } = createOwnerAdmission({ state, compareDiscordIds, holdsDispatch, onUnsettledHold, cancelUnsettledHold, onSettledPredecessor, canRecoverResends, stopping: observeOptions.stopping, logger: observeOptions.logger });
  const { serializeIntake, releaseIntake } = createIntakeSerialization({ recoveryKind, recoveryError });
  const deliverReply = createReplyDelivery({ state, sendReply, prepareReply, ACK_WAITING, MESSAGE_STATES, classifyReplyError, onUnrecordedReply,
    stopping: observeOptions.stopping });

  function needsSigningToken({ isBot, content }) {
    return isBot && typeof content === 'string' && [AGENT_PREFIX, WATCHER_NOTICE_PREFIX, TOWN_HALL_CHILD_CONTRACT.PREFIX]
      .some(prefix => content.startsWith(prefix));
  }

  function signingTokenFor(input) {
    return needsSigningToken(input) ? agentCredential() : null;
  }

  function threadParentId(message) {
    return message.channel?.isThread?.() ? message.channel.parentId : null;
  }

  function rejectEnrolledChildBot(message, expectedBinding, ready, coverageId = null) {
    const route = state.getMessageRoute(message?.channelId);
    if (!route?.enrollment || !message?.author?.bot) return null;
    const input = eventToInput(message);
    if (needsSigningToken(input) || input.attachments?.length) return null;
    return state.acceptDiscordMessage(input, { ready, coverageId, expectedBinding });
  }

  function connectedBotId() {
    return typeof agentBotId === 'function' ? agentBotId() : agentBotId;
  }

  function storedAttachmentInput(message) {
    const input = eventToInput(message);
    if (!message?.author?.bot || !Array.isArray(input.attachments) || input.attachments.length !== 1 ||
      input.attachments[0]?.filename !== AGENT_ATTACHMENT_FILENAME) return null;
    const result = readWorkMessage(message.id);
    if (result.setAside) return input;
    const stored = result.message;
    if (!stored) return null;
    return { ...input, content: stored.content, attachments: stored.attachments };
  }

  function replyContextIntakeEligible(message, expectedBinding = null) {
    if (!message?.reference?.messageId || message.author?.bot) return false;
    try {
      const input = eventToInput(message);
      const config = state.requireConfig();
      if (input.guildId !== config.guildId || input.authorId !== config.operatorId) return false;
      if (typeof input.content !== 'string' || input.content.length > 10000 || !Array.isArray(input.attachments) ||
        (input.content.length === 0 && input.attachments.length === 0)) return false;
      const route = state.getMessageRoute(input.channelId);
      const enrolledRoute = route?.enrollment || null;
      const binding = route?.binding || state.getBinding(input.channelId);
      if (!binding || !binding.active || binding.guildId !== input.guildId) return false;
      if (expectedBinding && !bindingIdentityMatches(expectedBinding, binding)) return false;
      if (state.ordinaryHandoffPauses?.has(binding.channelId) && !enrolledRoute) return false;
      if (enrolledRoute && [THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(enrolledRoute.state)) return false;
      if (state.getMessage(input.id)) return false;

      const watermark = state.getIntakeWatermark(binding.channelId);
      let cutoff = enrolledRoute
        ? enrolledRoute.recoveredThroughId || null
        : watermark?.recovered_through_id || null;
      const handoffCutoff = route?.handoffCutoffId || null;
      if (handoffCutoff && (!cutoff || compareDiscordIds(cutoff, handoffCutoff) < 0)) cutoff = handoffCutoff;
      if (cutoff && (!/^\d+$/.test(input.id) || !/^\d+$/.test(cutoff) || compareDiscordIds(input.id, cutoff) <= 0)) return false;
      return true;
    } catch {
      return false;
    }
  }

  async function normalizeSurfaceMessage(message, options) {
    const input = eventToInput(message);
    if (input.isBot && typeof input.content === 'string' && input.content.startsWith(WATCHER_NOTICE_PREFIX)) return input;
    // A voice message keeps no reply context, so it never waits in the queue for that read.
    const replyContextEligibleBeforeNormalization = !input.isBot && !input.voiceMessage &&
      replyContextIntakeEligible(message, options?.expectedBinding);
    const normalized = await normalizeAgentMessage(message, input, options);
    if (input.isBot) return normalized;
    const replyContextStillEligible = replyContextEligibleBeforeNormalization &&
      replyContextIntakeEligible(message, options?.expectedBinding);
    if (!replyContextStillEligible) return normalized;
    const replyContext = await optionalReplyContext(message, options);
    return replyContext ? { ...normalized, replyContext } : normalized;
  }

  function courierDispatchStatus(result) {
    if (result?.status === COURIER_OUTCOMES.SUBMITTED) return COURIER_OUTCOMES.SUBMITTED;
    if (result?.status === COURIER_OUTCOMES.NOT_SUBMITTED) return COURIER_OUTCOMES.NOT_SUBMITTED;
    return COURIER_OUTCOMES.UNCERTAIN;
  }

  function selectedCourierRoute(message) {
    if (!courierRoute || typeof courierRoute !== 'object' || typeof courierRoute.routeId !== 'string') return false;
    if (!isCourierOriginAllowed(state, message)) return false;
    const selected = state.getCourierRoute(courierRoute.routeId) || courierRoute;
    if (!selected || selected.parentChannelId !== message.channelId || selected.guildId !== message.guildId) return false;
    if (message.provider !== 'codex') return false;
    if (message.agentMessage) return selected.deliveryChannelId === message.deliveryChannelId;
    if (message.watcherNotice) return selected.deliveryChannelId === message.deliveryChannelId;
    const config = state.requireConfig();
    return message.authorId === config.operatorId && (
      message.channelId === message.deliveryChannelId || selected.deliveryChannelId === message.deliveryChannelId
    );
  }

  function blockOnNotSubmitted(message, outcome, ownerEntry) {
    if (outcome?.status !== 'not_submitted') return;
    const held = notSubmittedRow(state, message.id, outcome);
    try {
      ownerEntry.dispatchBlocked = !hasCurrentNativeAcknowledgment(held);
    } catch {
      ownerEntry.dispatchBlocked = true;
    } finally {
      // A refusal must reach the follow-up even when these reads throw, or the queued timed retry sends it again.
      if (outcome.attempted || outcome.error instanceof TranscriptSearchTimeout) {
        try { onNotSubmitted?.(message, outcome); } catch {}
      }
    }
  }

  // Every parent dispatch goes through here, so a not-submitted result always blocks the session's queue and reaches
  // the follow-up, whichever path made the dispatch.
  function dispatchParent(message, ownerEntry, refreshDispatchBlock, options, onOutcome = null) {
    return dispatchAndObserve(state, message.id, providers, {
      ...observeOptions,
      ...options,
      onDispatchOutcome: outcome => {
        if (outcome?.status === COURIER_OUTCOMES.SUBMITTED) {
          try { onLaunched?.(message.id); } catch {}
        }
        blockOnNotSubmitted(message, outcome, ownerEntry);
        if (outcome.message?.state === MESSAGE_STATES.UNCERTAIN) onUncertain?.(message);
        refreshDispatchBlock();
        onOutcome?.(outcome);
      }
    });
  }

  function courierDispatchError(status) {
    return new Error(`courier dispatch ${status}`);
  }

  // A courier not-submitted result ends before the queue request is written, except a refusal of that request itself.
  function notSubmittedReason(dispatched) {
    if (dispatched?.stopped === true) return COURIER_OUTCOME_REASONS.STOPPED_BEFORE_QUEUE_SUBMISSION;
    if (dispatched?.refused === true && dispatched.beforeWrite !== true) return COURIER_OUTCOME_REASONS.QUEUE_SUBMISSION_REFUSED;
    return COURIER_OUTCOME_REASONS.ENDED_BEFORE_QUEUE_SUBMISSION;
  }

  // Nothing is sent before the attempt is begun, so a cursor or begin write that never lands ends it not submitted,
  // and the store's error is the reason the message keeps.
  function notStoredBeforeAttempt(error) {
    return { status: COURIER_OUTCOMES.NOT_SUBMITTED, error: caughtError(error), beforeWrite: true };
  }

  // A cursor stored at once returns at once, so a run whose store works keeps its timing.
  function unstoredCursor(dispatchOptions, observerCursor) {
    let stored;
    try {
      stored = dispatchOptions.onCursor?.(observerCursor);
    } catch (error) {
      return notStoredBeforeAttempt(error);
    }
    return stored instanceof Promise ? stored.then(() => null, notStoredBeforeAttempt) : null;
  }

  async function dispatchAtCourierBoundary(message, _parentProvider, dispatchOptions, selected, onProviderDispatch) {
    const binding = state.currentMessageBinding(message)?.binding;
    let observerCursor;
    try {
      observerCursor = await readInitialCursorAsync(message.nativeId, binding?.sessionRoot || undefined, {
        transcriptSearch, signal: dispatchOptions.signal, binding: message
      });
    } catch (error) {
      if (!(error instanceof TranscriptSearchTimeout)) throw error;
      return notStoredBeforeAttempt(error);
    }
    if (dispatchOptions.signal?.aborted) {
      return { status: COURIER_OUTCOMES.NOT_SUBMITTED, error: courierDispatchError(COURIER_OUTCOMES.NOT_SUBMITTED) };
    }
    if (!observerCursor) return notStoredBeforeAttempt(new Error('Transcript search is busy'));
    const completion = message.watcherNotice
      ? watcherNoticeCompletionCommand(message, state.dbPath, undefined, stateDir)
      : message.agentMessage ? agentCompletionCommand(message, state.dbPath, undefined, stateDir) : null;
    const latest = state.getCourierAttempt?.(message.id);
    const retired = latest && state.hasRetiredCourierAttempt(message.id, latest.attempt.receiptId);
    const prompt = codexPrompt(message, acknowledgmentCommand(message, state.dbPath), completion, {
      repeatOffer: dispatchOptions.repeatOffer,
      maxLength: courierPromptLimit(Boolean(retired && isCodexWatcherNotice(message)))
    });
    const input = { routeId: selected.routeId, prompt, observerCursor };
    // The ledger replays an attempt's first outcome to every later try, so a new attempt is begun only once its cursor
    // is stored and the run is still live. A stop, or a cursor or begin write that cannot be stored, leaves no attempt,
    // and the next try begins one afresh. Nothing is awaited from the stop check to the courier dispatch call unless a
    // ledger write is tried again, and each try checks for the stop first.
    if (!latest || retired) {
      let unstored = unstoredCursor(dispatchOptions, observerCursor);
      if (unstored instanceof Promise) unstored = await unstored;
      if (unstored) return unstored;
      if (dispatchOptions.signal?.aborted) {
        return notStoredBeforeAttempt(courierDispatchError(COURIER_OUTCOMES.NOT_SUBMITTED));
      }
    }
    let claimed;
    const currentInput = () => {
      dispatchOptions.assertCurrent?.();
      return input;
    };
    try {
      claimed = untilStored(() => state.beginCourierAttempt(message.id, currentInput()), dispatchOptions);
      if (claimed instanceof Promise) claimed = await claimed;
    } catch (error) {
      return notStoredBeforeAttempt(error);
    }
    if (!claimed.accepted) {
      if (claimed.attempt && state.hasRetiredCourierAttempt(message.id, claimed.attempt.receiptId)) {
        return { status: COURIER_OUTCOMES.NOT_SUBMITTED, error: courierDispatchError(claimed.status) };
      }
      const previousOutcome = claimed.outcome?.outcome;
      if (previousOutcome) {
        const current = await untilStored(() => state.authorizeCourierAttempt(message.id, claimed.attempt.attemptId, input), dispatchOptions);
        if (!current.authorized && current.status !== COURIER_RESULT_STATUSES.DUPLICATE) {
          const status = previousOutcome === COURIER_OUTCOMES.UNCERTAIN
            ? COURIER_OUTCOMES.UNCERTAIN
            : COURIER_OUTCOMES.NOT_SUBMITTED;
          return { status, error: courierDispatchError(current.status) };
        }
        return {
          status: previousOutcome,
          cursor: claimed.attempt?.observerCursor || observerCursor,
          ...(previousOutcome === COURIER_OUTCOMES.UNCERTAIN ? { error: courierDispatchError(previousOutcome) } : {})
        };
      }
      return { status: COURIER_OUTCOMES.NOT_SUBMITTED, error: courierDispatchError(claimed.status) };
    }
    let authorized = untilStored(() => state.authorizeCourierAttempt(message.id, claimed.attempt.attemptId, input), dispatchOptions);
    if (authorized instanceof Promise) authorized = await authorized;
    if (!authorized.authorized) {
      const priorOutcome = authorized.outcome?.outcome;
      if (Object.values(COURIER_OUTCOMES).includes(priorOutcome)) {
        return {
          status: priorOutcome,
          cursor: authorized.attempt?.observerCursor || observerCursor,
          ...(priorOutcome === COURIER_OUTCOMES.UNCERTAIN ? { error: courierDispatchError(priorOutcome) } : {})
        };
      }
      const status = [COURIER_RESULT_STATUSES.STALE, COURIER_RESULT_STATUSES.HELD, COURIER_RESULT_STATUSES.CONFLICT].includes(authorized.status)
        ? COURIER_OUTCOMES.NOT_SUBMITTED
        : COURIER_OUTCOMES.UNCERTAIN;
      await untilStored(() => state.recordCourierOutcome(message.id, claimed.attempt.attemptId, status, {
        reason: courierAuthorizationReason(authorized.status)
      }), dispatchOptions);
      return { status, error: courierDispatchError(authorized.status) };
    }
    const provider = providers[authorized.route.courier.provider];
    if (!provider || typeof provider.dispatchCourier !== 'function') {
      await untilStored(() => state.recordCourierOutcome(message.id, claimed.attempt.attemptId, COURIER_OUTCOMES.NOT_SUBMITTED, {
        reason: COURIER_OUTCOME_REASONS.NO_QUEUE_BOUNDARY
      }), dispatchOptions);
      return { status: COURIER_OUTCOMES.NOT_SUBMITTED, error: courierDispatchError(COURIER_OUTCOMES.NOT_SUBMITTED) };
    }
    let dispatched;
    try {
      onProviderDispatch?.();
      dispatched = await provider.dispatchCourier(authorized.envelope, { signal: dispatchOptions.signal });
    } catch (error) {
      dispatched = { status: COURIER_OUTCOMES.UNCERTAIN, error: caughtError(error) };
    }
    const status = courierDispatchStatus(dispatched);
    await untilStored(() => state.authorizeCourierAttempt(message.id, claimed.attempt.attemptId, input), dispatchOptions);
    const recorded = await untilStored(() => state.recordCourierOutcome(message.id, claimed.attempt.attemptId, status, {
      ...(status === COURIER_OUTCOMES.NOT_SUBMITTED ? { reason: notSubmittedReason(dispatched) } : {}),
      ...(dispatched?.error ? { error: String(dispatched.error.message || dispatched.error).slice(0, 200) } : {})
    }), dispatchOptions);
    const savedStatus = recorded.outcome?.outcome || status;
    const error = savedStatus === COURIER_OUTCOMES.NOT_SUBMITTED
      ? courierDispatchError(savedStatus)
      : dispatched?.error;
    return { status: savedStatus, cursor: observerCursor, ...(error ? { error } : {}) };
  }

  function processAccepted(message, signal, options) {
    return retryRetiredCourierWork(message, signal, options, startAccepted);
  }

  // `stored` is the queued row, since a listener's event does not carry the watcher notice. An unreadable store leaves the
  // message for the next pass.
  function retiredForParent(stored, outcome) {
    if (outcome?.status !== COURIER_OUTCOMES.NOT_SUBMITTED || isCodexWatcherNotice(stored)) return false;
    try {
      const latest = state.getCourierAttempt(stored.id);
      return Boolean(latest && state.hasRetiredCourierAttempt(stored.id, latest.attempt.receiptId) &&
        readWorkMessage(stored.id).message?.state === MESSAGE_STATES.ACCEPTED);
    } catch {
      return false;
    }
  }

  // A trigger's pass hands down one release, a set of the messages it started. With none, a held message is refused.
  function launchReleased(messageId, launchRelease) {
    const held = heldAfterLaunchFailure?.(messageId) === true;
    if (!launchRelease) return !held;
    if (held && launchRelease.has(messageId)) return false;
    launchRelease.add(messageId);
    return true;
  }

  function acceptedDelivery(durable) {
    const courierAttempt = state.getCourierAttempt?.(durable.id);
    const retiredCourierAttempt = Boolean(courierAttempt &&
      state.hasRetiredCourierAttempt?.(durable.id, courierAttempt.attempt.receiptId));
    const selected = (!retiredCourierAttempt || isCodexWatcherNotice(durable)) && selectedCourierRoute(durable)
      ? { routeId: courierRoute.routeId }
      : null;
    return { selected, repeatOffer: retiredCourierAttempt && courierAttempt.outcome?.outcome === COURIER_OUTCOMES.SUBMITTED };
  }

  function startAccepted(message, signal, { continueUntilFinal = true, awaitExisting = true, handoff = false,
    awaitDispatchOutcome = false, onClaudeHandover, retainNativeObservation = false, onNativeWorkStart, launchRelease = null } = {}) {
    if (waitingForRefusalRetry?.(message.id)) {
      return Promise.resolve({ status: COURIER_OUTCOMES.NOT_SUBMITTED, retryRefusal: true });
    }
    const existing = existingNativeWork(message, awaitExisting);
    if (existing) return existing;
    if (!launchReleased(message.id, launchRelease)) {
      return Promise.resolve({ status: COURIER_OUTCOMES.NOT_SUBMITTED, heldAfterLaunchFailure: true });
    }
    const returnWhenQueued = handoff && !onNativeWorkStart;
    return enqueueOwnerWork(message, signal, (onNativeSettled, ownerEntry) => {
      const durable = ownerEntry.queueMessage;
      const { selected, repeatOffer } = holdOnReadFailure(ownerEntry, () => acceptedDelivery(durable), true);
      let settleHandoff;
      let rejectHandoff;
      let settleDispatchOutcome;
      let rejectDispatchOutcome;
      const handoffPromise = handoff ? new Promise((resolve, reject) => {
        settleHandoff = resolve;
        rejectHandoff = reject;
      }) : null;
      const dispatchOutcomePromise = awaitDispatchOutcome ? new Promise((resolve, reject) => {
        settleDispatchOutcome = resolve;
        rejectDispatchOutcome = reject;
      }) : null;
      handoffPromise?.catch(() => {});
      let nativeSettled = false;
      let onNativeWorkEnd;
      const refreshDispatchBlock = () => {
        refreshCourierCustodyBlock(message.id, ownerEntry);
      };
      const settleNative = () => {
        if (nativeSettled) return;
        nativeSettled = true;
        onNativeSettled();
      };
      refreshCourierCustodyBlock(message.id, ownerEntry, true);
      if (ownerEntry.dispatchBlocked) settleNative();
      const work = ownerEntry.dispatchBlocked
        ? Promise.resolve({ status: COURIER_OUTCOMES.NOT_SUBMITTED, message: readWorkMessage(message.id).message })
        : startNativeWork(message, signal, async (taskSignal, stopSignal, releasePassSignal) => {
        onNativeWorkEnd = onNativeWorkStart?.(releasePassSignal);
        const onProviderDispatch = retainNativeObservation ? releasePassSignal : undefined;
        let dispatch;
        if (selected) {
          dispatch = (draft, provider, options) =>
            dispatchAtCourierBoundary(draft, provider, options, selected, onProviderDispatch);
        } else if (isCodexWatcherNotice(durable)) {
          dispatch = async () => ({
            status: COURIER_OUTCOMES.NOT_SUBMITTED,
            error: new Error('Codex watcher notice requires a matching courier route'), beforeWrite: true
          });
        }
        let result;
        const pickupDeadline = selected
          ? createCourierPickupDeadline(state, message.id, taskSignal, observeOptions.timeoutMs)
          : null;
        try {
          refreshCourierCustodyBlock(message.id, ownerEntry, true);
          if (ownerEntry.dispatchBlocked) {
            return { status: COURIER_OUTCOMES.NOT_SUBMITTED, message: readWorkMessage(message.id).message };
          }
          const onSubmitted = (submitted, listenerInstanceId) => {
            // Native shutdown still owns cancellation after submission.
            if (retainNativeObservation) releasePassSignal();
            if (listenerInstanceId) onClaudeHandover?.(message.id, listenerInstanceId);
            settleHandoff?.({ status: 'observing', message: submitted });
            pickupDeadline?.arm();
          };
          const settleOutcome = outcome => settleDispatchOutcome?.(outcome);
          result = await dispatchParent(message, ownerEntry, refreshDispatchBlock, {
            signal: pickupDeadline?.signal || taskSignal,
            stopSignal,
            continueUntilFinal,
            repeatOffer,
            onProviderDispatch,
            ...(dispatch ? { dispatch } : {}),
            onSubmitted
          }, outcome => {
            // The work's own end reports a courier attempt not submitted, so a caller hears the parent's outcome when it
            // delivers, and no store read here can report otherwise.
            if (!selected || outcome?.status !== COURIER_OUTCOMES.NOT_SUBMITTED || isCodexWatcherNotice(durable)) settleOutcome(outcome);
          });
          if (await pickupDeadline?.shouldDispatchParent()) {
            if (isCodexWatcherNotice(durable)) {
              result = {
                status: COURIER_OUTCOMES.NOT_SUBMITTED,
                message: readWorkMessage(message.id).message,
                error: new Error('Codex watcher notice requires a matching courier route')
              };
            } else {
              result = await dispatchParent(message, ownerEntry, refreshDispatchBlock, {
                signal: taskSignal, stopSignal, continueUntilFinal, repeatOffer: true, onProviderDispatch
              });
            }
          } else if (selected && !taskSignal.aborted && retiredForParent(durable, result)) {
            // The courier never queued it, so no repeat offer. The parent's outcome holds the session again if needed.
            ownerEntry.dispatchBlocked = false;
            result = await dispatchParent(message, ownerEntry, refreshDispatchBlock, {
              signal: taskSignal, stopSignal, continueUntilFinal, onProviderDispatch, onSubmitted
            }, settleOutcome);
          }
          const { message: promoted, setAside } = readWorkMessage(message.id);
          if (setAside) return { status: MESSAGE_SET_ASIDE, message: null };
          if (promoted?.state === MESSAGE_STATES.REPLY_READY && result.message?.state !== MESSAGE_STATES.REPLY_READY) {
            result = { ...result, message: promoted };
          }
          if (['uncertain', 'not_submitted', 'native-already-acknowledged'].includes(result.status) &&
            promoted?.state === MESSAGE_STATES.SUBMITTED) {
            if (retainNativeObservation) releasePassSignal();
            result = await observeSubmitted(state, promoted, providers[promoted.provider], {
              ...observeOptions,
              signal: taskSignal,
              continueUntilFinal
            });
          }
        } finally {
          pickupDeadline?.close();
          settleNative();
        }
        return deliverReply(message, result, taskSignal);
      }, settleNative);
      work.then(
        result => {
          settleHandoff?.(result);
          settleDispatchOutcome?.(result);
          onNativeWorkEnd?.();
        },
        error => {
          rejectHandoff?.(error);
          rejectDispatchOutcome?.(error);
          onNativeWorkEnd?.();
        }
      );
      if (awaitDispatchOutcome) return dispatchOutcomePromise;
      if (!handoff) return work;
      return handoffPromise;
    }, awaitExisting, returnWhenQueued);
  }

  function launchIntakeReceipt(message, intake) {
    if (intake.accepted) launchTransportReceipt(message);
    else if (intake.reason === 'duplicate-message' &&
        message.channelId === (intake.message.deliveryChannelId || intake.message.channelId)) {
      launchTransportReceipt(message, { retryOnly: true });
    }
  }

  function reportIntake(intake) {
    logSetAsideMessage(intake, observeOptions.logger);
    if (intake?.accepted && awaitsVoiceTranscript(intake.message)) {
      try { onVoiceAccepted?.(); } catch {}
    }
    return intake;
  }

  async function handleMessage(message, signal, expectedBinding = null, onIntake = null, bypassBarrier = false) {
    const childBotRejection = rejectEnrolledChildBot(message, expectedBinding, true);
    if (childBotRejection) {
      if (!childBotRejection.stale) onIntake?.(message, childBotRejection);
      return reportIntake(childBotRejection);
    }
    const intake = await serializeIntake(message, async () => {
      const input = storedAttachmentInput(message) || await normalizeSurfaceMessage(message, {
          fetchImpl: agentAttachmentFetch,
          signal,
          timeoutMs: agentAttachmentTimeoutMs,
          botId: connectedBotId(),
          expectedBinding
        });
      const readyForLive = typeof readyForLiveIntake === 'function' ? readyForLiveIntake(message, expectedBinding) : true;
      const currentBinding = expectedBinding ? state.getBinding(expectedBinding.channelId) : null;
      const ready = readyForLive && (!expectedBinding || (
        currentBinding?.readiness === READINESS.READY && bindingIdentityMatches(expectedBinding, currentBinding)
      ));
      const result = reportIntake(state.acceptDiscordMessage(input, {
        ready,
        expectedBinding,
        threadParentId: threadParentId(message),
        agentToken: signingTokenFor(input)
      }));
      if (!result.stale) onIntake?.(message, result);
      return ready ? result : { ...result, held: true };
    }, { signal, bypassBarrier });
    launchIntakeReceipt(message, intake);
    if (!intake.accepted) return intake;
    if (intake.held) return intake;
    return processAccepted(message, signal);
  }

  async function intakeMessage(message, ready = false, coverageId = null, expectedBinding = null, emitReceipt = false, signal = null, deadline = null, bypassBarrier = false) {
    if (observeOperatorTownHallEcho?.(message)) return { accepted: false };
    const childBotRejection = rejectEnrolledChildBot(message, expectedBinding, ready, coverageId);
    if (childBotRejection) return reportIntake(childBotRejection);
    const intake = await serializeIntake(message, async () => {
      const input = storedAttachmentInput(message) || await normalizeSurfaceMessage(message, {
          fetchImpl: agentAttachmentFetch,
          signal,
          timeoutMs: agentAttachmentTimeoutMs,
          deadline,
          botId: connectedBotId(),
          expectedBinding
        });
      const currentBinding = expectedBinding ? state.getBinding(expectedBinding.channelId) : null;
      const effectiveReady = !bypassBarrier && expectedBinding
        ? currentBinding?.readiness === READINESS.READY
        : ready;
      return reportIntake(state.acceptDiscordMessage(input, {
        ready: effectiveReady,
        coverageId,
        expectedBinding,
        threadParentId: threadParentId(message),
        agentToken: signingTokenFor(input)
      }));
    }, { signal, bypassBarrier });
    if (emitReceipt) launchIntakeReceipt(message, intake);
    return intake;
  }

  async function handleStoredMessage(message, signal, { continueUntilFinal = false, handoff = false,
    awaitDispatchOutcome = false, onClaudeHandover, retainNativeObservation = false, onNativeWorkStart, launchRelease = null } = {}) {
    if (!state.isInteractionMessage?.(message.id)) launchTransportReceipt(message);
    return processAccepted(message, signal, {
      continueUntilFinal, awaitExisting: false, handoff, awaitDispatchOutcome, onClaudeHandover, retainNativeObservation, onNativeWorkStart,
      launchRelease
    });
  }

  function retryTownHallChild(townHallReplay, machineId) {
    const input = townHallReplay.record.event;
    return reportIntake(state.acceptDiscordMessage(input, { agentToken: signingTokenFor(input), townHallReplay, machineId }));
  }

  function resumeSubmitted(message, signal, { awaitExisting = false, awaitDelivery = false, continueUntilFinal = false, deferReply = false } = {}) {
    if (!state.isInteractionMessage?.(message.id)) launchTransportReceipt(message);
    const waitForExisting = awaitExisting || awaitDelivery;
    const returnWhenObserving = continueUntilFinal && !awaitDelivery;
    const existing = existingNativeWork(message, waitForExisting);
    if (existing) {
      releaseAcknowledged(message.id);
      return existing;
    }
    const work = enqueueOwnerWork(message, signal, (onNativeSettled, ownerEntry) => {
      let nativeSettled = false;
      const refreshDispatchBlock = () => {
        refreshCourierCustodyBlock(message.id, ownerEntry);
      };
      const settleNative = () => {
        if (nativeSettled) return;
        nativeSettled = true;
        onNativeSettled();
      };
      const work = startNativeWork(message, signal, async (taskSignal, stopSignal) => {
        const provider = providers[message.provider];
        const attempt = state.getCourierAttempt?.(message.id);
        const pickupDeadline = attempt && !state.hasRetiredCourierAttempt?.(message.id, attempt.attempt.receiptId)
          ? createCourierPickupDeadline(state, message.id, taskSignal, observeOptions.timeoutMs)
          : null;
        let result;
        try {
          pickupDeadline?.arm();
          result = await observeSubmitted(state, message, provider, {
            ...observeOptions,
            signal: pickupDeadline?.signal || taskSignal,
            continueUntilFinal
          });
          if (await pickupDeadline?.shouldDispatchParent()) {
            if (isCodexWatcherNotice(ownerEntry.queueMessage)) {
              result = {
                status: COURIER_OUTCOMES.NOT_SUBMITTED,
                message: readWorkMessage(message.id).message,
                error: new Error('Codex watcher notice requires a matching courier route')
              };
            } else {
              result = await dispatchParent(message, ownerEntry, refreshDispatchBlock, { signal: taskSignal, stopSignal, continueUntilFinal, repeatOffer: true });
            }
          }
        } finally {
          pickupDeadline?.close();
          settleNative();
        }
        const holdReply = typeof deferReply === 'function' ? deferReply() : deferReply;
        return holdReply ? result : deliverReply(message, result, taskSignal);
      }, settleNative);
      if (returnWhenObserving) return Promise.resolve({ status: 'observing', message: readWorkMessage(message.id).message });
      return work;
    }, waitForExisting, returnWhenObserving);
    releaseAcknowledged(message.id);
    return work;
  }

  function deliverRetainedReply(message, result) {
    return existingNativeWork(message, true) ||
      startNativeWork(message, undefined, signal => deliverReply(message, result, signal));
  }

  return { activeDeliveryPredecessors, abortNativeWork, deliverReply, deliverRetainedReply, handleMessage, handleStoredMessage, intakeMessage, issueTransportReceipt, launchReleased, processAccepted,
    observeResendApprovals, refreshNativeWorkChannel, recheckOwnerHolds, releaseAcknowledged, releaseHandledWithoutPost, releaseIntake, resumeSubmitted,
    replyRouteBusy: deliverReply.routeBusy, retryTownHallChild, waitForNativeWork, waitForReceipts,
    clearMissingTranscripts: () => clearMissingTranscripts(state), stopTranscriptSearch: () => transcriptSearch.close() };
}

module.exports = { createSurfaceConsumer };
