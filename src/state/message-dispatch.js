const { HAND_OFF, retiredAnswerHandOff, deletedDecisionThread, recordLateHandOff, recordLateDecisionAccept, deletedAnswerReceived,
  hasDispatchUncertainty, assertDecisionAnswerRecoverable } = require('./decision-failure-notice');
const { listOwedDecisionAnswerIds } = require('../../dist/state/decision/deleted-answer-failures');
const { owesDeletedAnswer } = require('../../dist/state/decision/reducer');
const { MESSAGE_SET_ASIDE, readMessageForWork, logSetAsideMessage } = require('./unreadable-message');
const { latestDispatchRefusal, recordDispatchRefusal, hasRefusedDispatchResendApproval } = require('./acknowledged-dispatch-refusal');
const { awaitsVoiceTranscript } = require('../voice-transcript/store');
const { VOICE_TRANSCRIPT_PENDING } = require('../voice-transcript/types');

function createMessageDispatchHandlers({
  BindingError, StaleGenerationError, AuthorizationError, MESSAGE_STATES, READINESS,
  NATIVE_ACK_RECEIPT, DISPATCH_CLAIM_RECEIPT, RECONCILED_NOT_SUBMITTED, LISTENER_REFUSAL_PREFIX, parseJson, safeDetail, now, legacyAgentRequestRoute,
  recordAnswerHandOff, recordRetiredDecisionClick, townHallJournalHandlers
}) {
  const HANDED_OVER = [MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLY_READY, MESSAGE_STATES.REPLYING,
    MESSAGE_STATES.REPLIED, MESSAGE_STATES.REPLY_UNKNOWN];

  function settleAnswerHandOff(state, message, reached, options) {
    if (!message?.decisionResult && !options?.requireClickEvidence) return;
    if (HANDED_OVER.includes(reached) || (options?.deletedThread && reached === MESSAGE_STATES.AGENT_HANDLED_WITHOUT_POST)) {
      recordAnswerHandOff(state, message.id, HAND_OFF.SUBMITTED, options);
    }
    else if (reached === MESSAGE_STATES.DISPATCH_FAILED || reached === MESSAGE_STATES.REJECTED) {
      const retired = options?.deletedThread ? deletedDecisionThread(state, message, MESSAGE_STATES) : null;
      recordAnswerHandOff(state, message.id, retired?.outcome ?? HAND_OFF.REJECTED, options);
    } else if (reached === MESSAGE_STATES.REPLY_FAILED) {
      const retired = retiredAnswerHandOff(state, message, MESSAGE_STATES);
      recordAnswerHandOff(state, message.id, retired ?? HAND_OFF.SUBMITTED, retired ? { ...options, deletedThread: true } : options);
    }
  }

  // The parent binding or the delivery route is not ready; a sender's wait word reads the same refusal.
  function dispatchRouteNotReady(check) {
    return check.binding.readiness !== READINESS.READY || !check.ready;
  }

  return {
    dispatchRouteNotReady,

    currentMessageBinding(message) {
    const config = this.requireConfig();
    const deliveryChannelId = message.deliveryChannelId || message.channelId;
    const route = typeof deliveryChannelId === 'string' && deliveryChannelId.length > 0
      ? this.getMessageRoute(deliveryChannelId)
      : null;
    const binding = route?.binding || this.getBinding(message.channelId);
    const enrollment = route?.enrollment || null;
    const routeIdentity = Boolean(route && route.binding.channelId === binding?.channelId &&
      route.binding.channelId === message.channelId &&
      (!enrollment || enrollment.guildId === binding?.guildId));
    const identity = Boolean(routeIdentity && binding && binding.active && binding.guildId === message.guildId &&
      binding.generation === message.generation && binding.nativeId === message.nativeId && binding.provider === message.provider);
    const current = Boolean(identity && binding.guildId === config.guildId &&
      message.guildId === config.guildId && (message.authorId === config.operatorId || this.getAgentMessage(message.id)?.authorId === message.authorId || this.getWatcherNotice(message.id)?.authorId === message.authorId) &&
      binding.generation === message.generation && binding.nativeId === message.nativeId && binding.provider === message.provider);
    return { config, binding, identity, current, enrollment, deliveryChannelId, ready: Boolean(identity && route?.ready) };
  },

  hasNativeAcknowledgment(message) {
    const row = this.db.prepare('SELECT detail FROM receipts WHERE discord_id=? AND kind=? ORDER BY id DESC LIMIT 1')
      .get(message.id, NATIVE_ACK_RECEIPT);
    const identity = parseJson(row?.detail, null);
    return Boolean(identity && identity.provider === message.provider && identity.nativeId === message.nativeId && identity.generation === message.generation);
  },

  latestAcknowledgedDispatchRefusal(message) {
    return latestDispatchRefusal(this, message, DISPATCH_CLAIM_RECEIPT, parseJson);
  },

  approveRefusedDispatchResend(messageId, dispatchNumber) {
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message) throw new BindingError('message is unknown');
      assertDecisionAnswerRecoverable(this, message, MESSAGE_STATES, BindingError);
      const refusal = this.latestAcknowledgedDispatchRefusal(message);
      if (message.state !== MESSAGE_STATES.SUBMITTED || !refusal || refusal.dispatchNumber !== dispatchNumber) {
        throw new BindingError('resend_refused requires a submitted message and its latest refused dispatch number');
      }
      if (!this.currentMessageBinding(message).current || this.hasCourierForwardClaim(messageId)) {
        throw new BindingError('resend_refused requires the current binding without a courier forwarding claim');
      }
      this.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
        .run(MESSAGE_STATES.ACCEPTED, now(), messageId, MESSAGE_STATES.SUBMITTED);
      this.receipt(messageId, RECONCILED_NOT_SUBMITTED, {});
      return this.getMessage(messageId);
    });
  },

  submittedListenerInstanceId(message) {
    const row = this.db.prepare('SELECT detail FROM receipts WHERE discord_id=? AND kind=? ORDER BY id DESC LIMIT 1')
      .get(message.id, 'submitted');
    const detail = parseJson(row?.detail, null);
    if (detail?.nativeId === message.nativeId && detail?.generation === message.generation) {
      return detail?.listenerInstanceId;
    }
  },

  recoverNativeReplyAcknowledgment(messageId) {
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message || message.state !== MESSAGE_STATES.REPLY_READY) return { recovered: false, reason: 'not-reply-ready' };
      const check = this.currentMessageBinding(message);
      if (!check.current) return { recovered: false, reason: check.identity ? 'authorization-revoked' : 'stale-generation' };
      if (this.hasNativeAcknowledgment(message)) return { recovered: false, duplicate: true };
      const receiptRows = this.db.prepare(`SELECT detail FROM receipts
        WHERE discord_id=? AND kind IN (?, ?) ORDER BY id DESC`).all(messageId, 'native-reply', 'native-reply-before-submit');
      const partCount = Number(this.db.prepare('SELECT COUNT(*) AS count FROM reply_parts WHERE discord_id=?').get(messageId).count);
      const provenance = receiptRows
        .map(row => parseJson(row.detail, null))
        .find(detail => detail && detail.generation === message.generation && Number.isInteger(detail.parts) && detail.parts > 0 && detail.parts === partCount);
      if (!provenance) return { recovered: false, reason: 'native-reply-provenance-missing' };
      this.receipt(messageId, NATIVE_ACK_RECEIPT, {
        provider: message.provider,
        nativeId: message.nativeId,
        generation: message.generation,
        source: 'native-reply'
      });
      return { recovered: true, message: this.getMessage(messageId) };
    });
  },

  assertMessageCurrent(messageId, phase) {
    try {
      return this.transaction(() => {
        const message = this.getMessage(messageId);
        if (!message) throw new BindingError('message is unknown');
        const check = this.currentMessageBinding(message);
        if (!check.identity) throw new StaleGenerationError('message binding generation is stale');
        if (!check.current) throw new AuthorizationError(`message authorization is no longer valid at ${phase}`);
        return message;
      });
    } catch (error) {
      if (error instanceof AuthorizationError) this.auditReceipt(messageId, `${phase}-rejected-auth`, {});
      if (error instanceof StaleGenerationError) this.auditReceipt(messageId, `${phase}-stale`, {});
      throw error;
    }
  },

  claimDispatch(messageId, logger) {
    try {
      const claim = this.transaction(() => {
        const { message, setAside, newSetAside } = readMessageForWork(this, messageId);
        if (setAside) return { claimed: false, message, reason: MESSAGE_SET_ASIDE, newSetAside };
        if (!message) throw new BindingError('message is unknown');
        if (message.state !== MESSAGE_STATES.ACCEPTED) return { claimed: false, message };
        if (awaitsVoiceTranscript(message)) return { claimed: false, message, reason: VOICE_TRANSCRIPT_PENDING };
        const check = this.currentMessageBinding(message);
        if (!check.identity) throw new StaleGenerationError('message binding generation is stale');
        if (!check.current) {
          this.receipt(messageId, 'dispatch-rejected-auth', { generation: message.generation });
          return { claimed: false, message, reason: 'authorization-revoked' };
        }
        const acknowledged = this.hasNativeAcknowledgment(message);
        const refusedDispatchResend = acknowledged &&
          hasRefusedDispatchResendApproval(this, message, DISPATCH_CLAIM_RECEIPT, RECONCILED_NOT_SUBMITTED, parseJson);
        if (acknowledged && !refusedDispatchResend) {
          this.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
            .run(MESSAGE_STATES.SUBMITTED, now(), messageId, MESSAGE_STATES.ACCEPTED);
          this.receipt(messageId, 'dispatch-already-acknowledged', { generation: message.generation });
          settleAnswerHandOff(this, message, MESSAGE_STATES.SUBMITTED);
          return { claimed: false, message: this.getMessage(messageId), reason: 'native-already-acknowledged' };
        }
        if (this.hasCourierForwardClaim(messageId)) {
          return { claimed: false, message, reason: 'courier-forward-already-claimed' };
        }
        if (message.agentMessage) {
          const reason = townHallJournalHandlers.stopTownHallDispatch(this, MESSAGE_STATES, messageId);
          if (reason) return { claimed: false, message: this.getMessage(messageId), reason };
        }
        if (dispatchRouteNotReady(check)) {
          this.receipt(messageId, 'dispatch-held-not-ready', {
            readiness: check.binding.readiness,
            ...(check.enrollment ? { threadState: check.enrollment.state } : {}),
            generation: message.generation
          });
          return { claimed: false, message, reason: 'binding-not-ready' };
        }
        const agentRoute = legacyAgentRequestRoute.claimRoute(this, message);
        if (!agentRoute.ready) return { claimed: false, message, reason: agentRoute.reason };
        this.db.prepare('UPDATE messages SET state=?, updated_at=? WHERE discord_id=? AND state=?')
          .run(MESSAGE_STATES.DISPATCHING, now(), messageId, MESSAGE_STATES.ACCEPTED);
        this.receipt(messageId, DISPATCH_CLAIM_RECEIPT, { generation: message.generation });
        const { id: claimReceiptId } = this.db.prepare('SELECT last_insert_rowid() AS id').get();
        return { claimed: true, message: this.getMessage(messageId), claimReceiptId,
          ...(refusedDispatchResend ? { refusedDispatchResend: true } : {}) };
      });
      logSetAsideMessage(claim, logger);
      return claim;
    } catch (error) {
      if (error instanceof StaleGenerationError) this.auditReceipt(messageId, 'dispatch-stale', {});
      throw error;
    }
  },

  markSubmitted(messageId, cursor = null, marker = null, listenerInstanceId) {
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message) throw new BindingError('message is unknown');
      const serializedCursor = cursor === null || cursor === undefined ? null : safeDetail(cursor);
      const submittedMarker = marker === undefined ? null : marker;
      if (message.state === MESSAGE_STATES.SUBMITTED) {
        settleAnswerHandOff(this, message, MESSAGE_STATES.SUBMITTED, { reportUnreadable: false });
        if (serializedCursor === null && submittedMarker === null) return message;
        this.db.prepare('UPDATE messages SET observer_cursor=COALESCE(observer_cursor, ?), observer_marker=COALESCE(observer_marker, ?), updated_at=? WHERE discord_id=? AND state=?')
          .run(serializedCursor, submittedMarker, now(), messageId, MESSAGE_STATES.SUBMITTED);
        return this.getMessage(messageId);
      }
      if (message.state !== MESSAGE_STATES.DISPATCHING) {
        recordLateDecisionAccept(this, message);
        if (!this.settleDeletedDecisionEvidenceInTransaction(message, HAND_OFF.SUBMITTED, 'native-accept')) {
          settleAnswerHandOff(this, message, message.state, { reportUnreadable: false });
        }
        return message;
      }
      this.db.prepare('UPDATE messages SET state=?, observer_cursor=?, observer_marker=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
        .run(MESSAGE_STATES.SUBMITTED, serializedCursor, submittedMarker, now(), messageId, MESSAGE_STATES.DISPATCHING);
      this.receipt(messageId, 'submitted', {
        marker: marker || undefined,
        ...(message.provider === 'claude' && listenerInstanceId ? {
          listenerInstanceId, nativeId: message.nativeId, generation: message.generation
        } : {})
      });
      settleAnswerHandOff(this, message, MESSAGE_STATES.SUBMITTED);
      return this.getMessage(messageId);
    });
  },

  setObserverCursor(messageId, cursor, marker = null) {
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message || ![MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLY_READY, MESSAGE_STATES.REPLIED].includes(message.state)) return message;
      this.db.prepare('UPDATE messages SET observer_cursor=?, observer_marker=COALESCE(?, observer_marker), updated_at=? WHERE discord_id=?')
        .run(safeDetail(cursor), marker, now(), messageId);
      return this.getMessage(messageId);
    });
  },

  markObservationUnavailable(messageId, detail) {
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message || ![MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLY_READY].includes(message.state)) return message;
      if (message.state === MESSAGE_STATES.ACCEPTED) {
        const attempts = this.db.prepare('SELECT kind, detail FROM receipts WHERE discord_id=? AND kind IN (?, ?)')
          .all(messageId, DISPATCH_CLAIM_RECEIPT, 'dispatch-not-submitted');
        if (!attempts.some(receipt => receipt.kind === DISPATCH_CLAIM_RECEIPT) || this.listenerRefusals(attempts)) return message;
      }
      const error = String(detail?.message || detail || 'native observation unavailable').slice(0, 1000);
      this.db.prepare('UPDATE messages SET error=?, updated_at=? WHERE discord_id=?').run(error, now(), messageId);
      this.receipt(messageId, 'recovery-unavailable', { error: error.slice(0, 200) });
      return this.getMessage(messageId);
    });
  },

  markUncertain(messageId, error) {
    return this.transition(messageId, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.UNCERTAIN, 'dispatch-uncertain', error);
  },

  markNotSubmitted(messageId, error, refusal) {
    return this.transition(messageId, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.ACCEPTED, 'dispatch-not-submitted', error, refusal);
  },

  markDispatchFailed(messageId, error, refusal) {
    return this.transition(messageId, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.DISPATCH_FAILED, 'dispatch-failed', error, refusal);
  },

  settleDeletedDecisionEvidenceInTransaction(message, outcome, source) {
    const result = recordLateHandOff(this, message, MESSAGE_STATES, outcome, source);
    if (!result) return null;
    recordAnswerHandOff(this, message.id, result.outcome, { deletedThread: true, reportUnreadable: false });
    return { ...result, detail: result.outcome === HAND_OFF.SUBMITTED ? deletedAnswerReceived(result.threadId) : undefined };
  },

  settleAnswerHandOffInTransaction(message, reached, click) {
    if (typeof message !== 'string') {
      settleAnswerHandOff(this, message, reached);
      return;
    }
    const [answer] = this.readMessages([message]);
    if (answer?.decisionResult) {
      settleAnswerHandOff(this, answer, reached ?? answer.state, { deletedThread: true, click });
      return;
    }
    const evidence = this.db.prepare(`SELECT discord_id AS id, provider, native_id AS nativeId,
      CAST(generation AS TEXT) AS generation, state FROM messages WHERE discord_id=?`).get(message);
    if (evidence) {
      const generation = Number(evidence.generation);
      evidence.generation = Number.isSafeInteger(generation) ? generation : null;
      settleAnswerHandOff(this, evidence, reached ?? evidence.state, { requireClickEvidence: true, deletedThread: true, click });
    } else if (click) {
      recordRetiredDecisionClick(this, click);
    }
  },

  decisionRecoveryWork(channelIds, retiredOnly = false, retryHas) {
    // Hold the write lock while applying answer evidence against the shared journal snapshot.
    return this.transaction(() => {
      const unreadable = [];
      const { pending, retired } = this.listDecisionRecoveryClicks();
      const candidates = pending.filter(owesDeletedAnswer);
      const ids = candidates.length ? listOwedDecisionAnswerIds(this, candidates.map(click => click.interactionId)) : null;
      const owed = ids ? candidates.filter(click => ids.has(click.interactionId) || retryHas?.(click.interactionId)).map(click => ({
        click, threadDeletedAt: null, presentation: this.getDecisionPresentation(click.presentationId)
      })) : [];
      if (retiredOnly) return { pending: [], retired, owed };
      const owedIds = new Set(owed.map(({ click }) => click.interactionId));
      const remaining = pending.filter(click => {
        if (owedIds.has(click.interactionId)) return false;
        if (channelIds && !channelIds.has(click.channelId) && !channelIds.has(click.binding.channelId)) return false;
        if (!click.nativeReturn) return true;
        const binding = this.getBinding(click.binding.channelId);
        if (!binding?.active || binding.readiness !== READINESS.READY) return true;
        const [message] = this.readMessages([click.interactionId], unreadable);
        if (!message?.decisionResult || message.state === MESSAGE_STATES.ACCEPTED) return true;
        settleAnswerHandOff(this, message, message.state, { click, reportUnreadable: false });
        return !click.projectionOutcome;
      });
      return { pending: remaining, retired, owed };
    });
  },

  // Counts 409s, or else the other 4xx, whose claim was made under the message's current binding generation.
  countListenerRefusals(messageId, status) {
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM receipts r
      WHERE r.discord_id=? AND r.kind='dispatch-not-submitted'
        AND json_extract(r.detail, '$.error') LIKE ? AND (json_extract(r.detail, '$.error') = ?) = ?
        AND (SELECT CAST(json_extract(c.detail, '$.generation') AS INTEGER) FROM receipts c
          WHERE c.discord_id=r.discord_id AND c.kind=? AND c.id < r.id ORDER BY c.id DESC LIMIT 1)
          = (SELECT generation FROM messages WHERE discord_id=r.discord_id)`)
      .get(messageId, `${LISTENER_REFUSAL_PREFIX}4%`, `${LISTENER_REFUSAL_PREFIX}409`, Number(status) === 409 ? 1 : 0, DISPATCH_CLAIM_RECEIPT).count);
  },

  transition(messageId, expected, next, kind, error, refusal) {
    let recordedRefusal;
    const result = this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message) throw new BindingError('message is unknown');
      if (refusal && !refusal.unwrittenResend && this.hasNativeAcknowledgment(message)) {
        recordedRefusal = recordDispatchRefusal(this, message, refusal.claimReceiptId, error, DISPATCH_CLAIM_RECEIPT, parseJson);
      }
      if (message.state !== expected) {
        const refused = expected === MESSAGE_STATES.DISPATCHING && [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCH_FAILED].includes(next);
        if (!refused || !this.settleDeletedDecisionEvidenceInTransaction(message, HAND_OFF.REJECTED, kind)) {
          settleAnswerHandOff(this, message, message.state, { reportUnreadable: false });
        }
        return message;
      }
      let transitionNext = next;
      let transitionKind = kind;
      let unwrittenResendClaimId;
      if (refusal?.unwrittenResend) {
        const claim = this.db.prepare('SELECT id FROM receipts WHERE discord_id=? AND kind=? ORDER BY id DESC LIMIT 1')
          .get(messageId, DISPATCH_CLAIM_RECEIPT);
        if (claim?.id !== refusal.claimReceiptId) return message;
        if (!this.hasCourierForwardClaim(messageId)) unwrittenResendClaimId = claim.id;
      }
      if (transitionNext === MESSAGE_STATES.ACCEPTED && this.hasCourierForwardClaim(messageId)) {
        transitionNext = MESSAGE_STATES.UNCERTAIN;
        transitionKind = 'dispatch-uncertain-after-forward-claim';
      }
      // Every write of `uncertain` leaves a `dispatch-uncertain*` receipt: such an attempt may have queued the message.
      if (transitionNext === MESSAGE_STATES.DISPATCH_FAILED &&
          (this.hasCourierForwardClaim(messageId) || hasDispatchUncertainty(this, messageId))) {
        transitionNext = MESSAGE_STATES.UNCERTAIN;
        transitionKind = 'dispatch-refused-after-uncertain';
      }
      if (!unwrittenResendClaimId &&
          [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.UNCERTAIN, MESSAGE_STATES.DISPATCH_FAILED].includes(transitionNext) && this.hasNativeAcknowledgment(message)) {
        this.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
          .run(MESSAGE_STATES.SUBMITTED, now(), messageId, expected);
        this.receipt(messageId, 'dispatch-already-acknowledged', { generation: message.generation });
        settleAnswerHandOff(this, message, MESSAGE_STATES.SUBMITTED);
        return this.getMessage(messageId);
      }
      const errorText = error ? require('../discord/recovery-fetch').caughtText(error) : null;
      this.db.prepare('UPDATE messages SET state=?, error=?, updated_at=? WHERE discord_id=? AND state=?')
        .run(transitionNext, errorText?.slice(0, 1000) ?? null, now(), messageId, expected);
      this.receipt(messageId, transitionKind, { error: errorText?.slice(0, 200),
        ...(unwrittenResendClaimId ? { unwrittenResendClaimId } : {}) });
      settleAnswerHandOff(this, message, transitionNext);
      if (transitionNext === MESSAGE_STATES.ACCEPTED) this.retireStoppedCourierAttempt(messageId);
      return this.getMessage(messageId);
    });
    if (recordedRefusal) {
      try {
        const reason = recordedRefusal.reason.replace(/[\r\n]+/g, ' ');
        refusal.logger?.(`dispatch ${recordedRefusal.dispatchNumber} of message ${messageId} refused after acknowledgment: ${reason}`);
      } catch {}
    }
    return result;
  }
  };
}

module.exports = { createMessageDispatchHandlers };
