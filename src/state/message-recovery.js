const NOT_EXECUTED_RECEIPT = 'accepted-not-executed';

function createMessageRecoveryHandlers({
  boardRefreshHandlers, topicPublicationHandlers, decisionHandlers, courierRouteHandlers, MESSAGE_STATES, COURIER_OUTCOMES,
  COURIER_RECEIPT_KINDS, TRANSPORT_RECEIPT_OUTCOME, TRANSPORT_RECEIPT_ATTEMPT, INTERACTION_TRANSPORT, INTERACTION_ORIGIN,
  DISPATCH_CLAIM_RECEIPT, isListenerRefusalText, parseJson, withMessageId, now, BindingError,
  assertDecisionAnswerRecoverable, MESSAGE_RECOVERY_RESOLUTIONS, LATE_DECISION_ACCEPT,
  holdReleaseResolution, releaseUncertainHold
}) {
  // A listener's refusal is certain the session did not get the message, so attempts that all ended refused leave it unexecuted.
  function listenerRefusals(receipts) {
    const refusals = receipts.filter(receipt => receipt.kind === 'dispatch-not-submitted' && isListenerRefusalText(parseJson(receipt.detail, {}).error));
    const claims = receipts.filter(receipt => receipt.kind === DISPATCH_CLAIM_RECEIPT);
    return refusals.length > 0 && claims.length === refusals.length ? { claims, refusals } : null;
  }
  const UNATTEMPTED_RECEIPTS = new Set([
    'accepted', 'agent-message', 'watcher-notice', 'watcher-notice-publication',
    'transport-receipt-attempt', 'transport-receipt-outcome', INTERACTION_ORIGIN,
    'intake-held-not-ready', 'dispatch-held-not-ready'
  ]);
  const UNCERTAIN_RESOLUTIONS = Object.freeze({
    [MESSAGE_RECOVERY_RESOLUTIONS.SUBMITTED]: MESSAGE_STATES.SUBMITTED,
    [MESSAGE_RECOVERY_RESOLUTIONS.NOT_SUBMITTED]: MESSAGE_STATES.ACCEPTED,
    [MESSAGE_RECOVERY_RESOLUTIONS.FAILED]: MESSAGE_STATES.DISPATCH_FAILED
  });
  return {
  recoverAfterRestart(ownerAlive = null) {
    return this.transaction(() => {
      boardRefreshHandlers.recoverBoardRefreshReceipts(this, ownerAlive || ((pid, identity) => typeof this.directPostOwnerEvidence === 'function' ? this.directPostOwnerEvidence(pid, identity) : null), true);
      this.recoverDirectPostReceiptsInternal();
      topicPublicationHandlers.recoverTopicPublications.call(this);
      const transportAttempts = this.db.prepare(`
        SELECT attempt.discord_id, attempt.detail
        FROM receipts AS attempt
        LEFT JOIN receipts AS outcome
          ON outcome.discord_id = attempt.discord_id
         AND outcome.kind = ?
         AND outcome.id > attempt.id
        WHERE attempt.kind = ? AND outcome.id IS NULL
          AND COALESCE(json_extract(attempt.detail, '$.transport'), '') <> ?
        ORDER BY attempt.id
      `).all(TRANSPORT_RECEIPT_OUTCOME, TRANSPORT_RECEIPT_ATTEMPT, INTERACTION_TRANSPORT);
      for (const row of withMessageId(transportAttempts)) {
        this.receipt(row.discord_id, TRANSPORT_RECEIPT_OUTCOME, {
          ...parseJson(row.detail, {}),
          outcome: 'unknown',
          reason: 'process stopped before transport receipt outcome'
        });
      }
      const interactionCallbacks = this.recoverInteractionCallbacksInTransaction(ownerAlive);
      decisionHandlers.recoverCallbackAttemptsAfterRestart(this);
      const courierAttempts = courierRouteHandlers.recoverCourierAttemptsAfterRestart(this, { inTransaction: true });
      const unreadable = [];
      const dispatching = this.db.prepare('SELECT discord_id FROM messages WHERE state=?').all(MESSAGE_STATES.DISPATCHING);
      for (const row of dispatching) {
        const [message] = this.readMessages([row.discord_id], unreadable);
        if (!message) continue;
        const courierAttempt = this.getCourierAttempt(row.discord_id);
        const courierRetired = Boolean(courierAttempt &&
          this.hasRetiredCourierAttempt(row.discord_id, courierAttempt.attempt.receiptId));
        const courierOutcome = courierRetired ? null : courierAttempt?.outcome?.outcome;
        if (this.hasNativeAcknowledgment(message)) {
          this.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
            .run(MESSAGE_STATES.SUBMITTED, now(), row.discord_id, MESSAGE_STATES.DISPATCHING);
          this.receipt(row.discord_id, 'dispatch-already-acknowledged', { generation: message.generation, afterRestart: true });
          this.settleDecisionAnswerInTransaction(message, MESSAGE_STATES.SUBMITTED);
          continue;
        }
        if (message.watcherNotice && courierRetired && !this.hasCourierForwardClaim(row.discord_id)) {
          this.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
            .run(MESSAGE_STATES.ACCEPTED, now(), row.discord_id, MESSAGE_STATES.DISPATCHING);
          this.receipt(row.discord_id, 'dispatch-not-submitted-after-restart', { afterRestart: true, retiredAttemptId: courierAttempt.attempt.attemptId });
          continue;
        }
        if (courierOutcome === COURIER_OUTCOMES.SUBMITTED) {
          const marker = `[[discord-surface:${row.discord_id}]]`;
          this.db.prepare('UPDATE messages SET state=?, observer_marker=COALESCE(observer_marker, ?), error=NULL, updated_at=? WHERE discord_id=? AND state=?')
            .run(MESSAGE_STATES.SUBMITTED, marker, now(), row.discord_id, MESSAGE_STATES.DISPATCHING);
          this.receipt(row.discord_id, 'submitted', { marker, afterRestart: true });
          continue;
        }
        if (courierOutcome === COURIER_OUTCOMES.NOT_SUBMITTED) {
          if (this.hasCourierForwardClaim(row.discord_id)) {
            this.db.prepare('UPDATE messages SET state=?, error=?, updated_at=? WHERE discord_id=? AND state=?')
              .run(MESSAGE_STATES.UNCERTAIN, 'process stopped after courier forward claim', now(), row.discord_id, MESSAGE_STATES.DISPATCHING);
            this.receipt(row.discord_id, 'dispatch-uncertain-after-restart', {
              afterRestart: true,
              reason: 'courier forward claim fence'
            });
            continue;
          }
          this.db.prepare('UPDATE messages SET state=?, error=NULL, updated_at=? WHERE discord_id=? AND state=?')
            .run(MESSAGE_STATES.ACCEPTED, now(), row.discord_id, MESSAGE_STATES.DISPATCHING);
          this.receipt(row.discord_id, 'dispatch-not-submitted-after-restart', { afterRestart: true });
          courierRouteHandlers.retireStoppedCourierAttempt(this, row.discord_id);
          continue;
        }
        this.db.prepare('UPDATE messages SET state=?, error=?, updated_at=? WHERE discord_id=?')
          .run(MESSAGE_STATES.UNCERTAIN, 'process stopped at dispatch boundary', now(), row.discord_id);
        this.receipt(row.discord_id, 'dispatch-uncertain-after-restart', {});
      }
      const replying = this.db.prepare('SELECT discord_id FROM messages WHERE state=?').all(MESSAGE_STATES.REPLYING);
      for (const message of this.readMessages(replying.map(row => row.discord_id), unreadable)) {
        const { id } = message;
        this.db.prepare('UPDATE messages SET state=?, error=?, updated_at=? WHERE discord_id=?')
          .run(MESSAGE_STATES.REPLY_UNKNOWN, 'process stopped during reply delivery', now(), id);
        this.db.prepare("UPDATE reply_parts SET state='unknown', updated_at=? WHERE discord_id=? AND state='sending'").run(now(), id);
        this.receipt(id, 'reply-unknown-after-restart', {});
        this.settleDecisionAnswerInTransaction(message, MESSAGE_STATES.REPLY_UNKNOWN);
      }
      const candidates = this.recoveryCandidates(null, unreadable);
      return { dispatching: dispatching.length, replying: replying.length, interactionCallbacks, courierAttempts, candidates: candidates.map(row => row.id),
        ...(unreadable.length ? { unreadable } : {}) };
    });
  },
  recoveryCandidates(before = null, unreadable = []) {
    const states = [MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLY_READY];
    const rows = before
      ? this.db.prepare(`SELECT discord_id FROM messages WHERE state IN (?, ?, ?) AND created_at<=? ORDER BY created_at, rowid`).all(...states, before)
      : this.db.prepare(`SELECT discord_id FROM messages WHERE state IN (?, ?, ?) ORDER BY created_at, rowid`).all(...states);
    return this.readMessages(rows.map(row => row.discord_id), unreadable);
  },
  undispatchedResendApprovals(messageIds = null) {
    if (messageIds?.length === 0) return [];
    const scope = messageIds === null ? '' : 'AND approval.discord_id IN (SELECT value FROM json_each(?))';
    // Courier retirement uses the same kind with attempt evidence in the detail.
    const rows = this.db.prepare(`
      SELECT DISTINCT approval.discord_id
      FROM receipts approval JOIN messages message ON message.discord_id=approval.discord_id
      WHERE approval.kind=? AND approval.detail='{}' AND message.state=? ${scope}
        AND NOT EXISTS (
          SELECT 1 FROM receipts claim WHERE claim.discord_id=approval.discord_id AND claim.kind=? AND claim.id>approval.id
        )
    `).all(COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED, MESSAGE_STATES.ACCEPTED,
      ...(messageIds === null ? [] : [JSON.stringify(messageIds)]), DISPATCH_CLAIM_RECEIPT);
    return this.readMessages(rows.map(row => row.discord_id));
  },
  reconcileAcceptedNotExecuted({ messageId, nativeId, generation, evidenceScope }) {
    if (typeof evidenceScope !== 'string' || !evidenceScope.trim() || evidenceScope.length > 2048 || evidenceScope.includes('\0')) {
      throw new BindingError('not_executed requires a nonempty evidence scope of at most 2048 characters');
    }
    if (!Number.isSafeInteger(generation) || generation < 1 || typeof nativeId !== 'string') {
      throw new BindingError('not_executed requires the original native owner and generation');
    }
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message || message.nativeId !== nativeId || message.generation !== generation) {
        throw new BindingError('not_executed message identity is stale');
      }
      assertDecisionAnswerRecoverable(this, message, MESSAGE_STATES, BindingError);
      const receipts = this.db.prepare('SELECT id, kind, detail, created_at FROM receipts WHERE discord_id=? AND kind<>? ORDER BY id')
        .all(messageId, LATE_DECISION_ACCEPT);
      const previous = receipts.find(row => row.kind === NOT_EXECUTED_RECEIPT);
      if (previous) {
        const detail = parseJson(previous.detail, {});
        if (message.state !== MESSAGE_STATES.REJECTED || detail.nativeId !== nativeId ||
            detail.generation !== generation || detail.evidenceScope !== evidenceScope) {
          throw new BindingError('not_executed conflicts with the recorded disposition');
        }
        return { message, duplicate: true };
      }
      if (message.state !== MESSAGE_STATES.ACCEPTED || !this.currentMessageBinding(message).current) {
        throw new BindingError('not_executed requires accepted custody under the current binding');
      }
      const row = this.db.prepare(`SELECT observer_cursor, observer_marker, reply_text, reply_nonce,
        reply_message_id, reply_next_part, error FROM messages WHERE discord_id=?`).get(messageId);
      const hasReply = row.reply_text !== null || row.reply_nonce !== null || row.reply_message_id !== null || row.reply_next_part !== 0;
      const hasParts = this.db.prepare('SELECT 1 FROM reply_parts WHERE discord_id=? LIMIT 1').get(messageId);
      const refused = listenerRefusals(receipts);
      const refusedAttempt = receipt => Boolean(refused && (refused.claims.includes(receipt) || refused.refusals.includes(receipt)));
      const errorExplained = row.error === null || Boolean(refused && isListenerRefusalText(row.error));
      if (row.observer_cursor !== null || row.observer_marker !== null || !errorExplained || hasReply || hasParts ||
          !receipts.some(receipt => receipt.kind === 'accepted' || receipt.kind === INTERACTION_ORIGIN) ||
          receipts.some(receipt => !UNATTEMPTED_RECEIPTS.has(receipt.kind) && !refusedAttempt(receipt))) {
        throw new BindingError('not_executed refuses attempted or ambiguous custody');
      }
      this.db.prepare('UPDATE messages SET state=?, updated_at=? WHERE discord_id=? AND state=?')
        .run(MESSAGE_STATES.REJECTED, now(), messageId, MESSAGE_STATES.ACCEPTED);
      this.receipt(messageId, NOT_EXECUTED_RECEIPT, {
        nativeId, generation, evidenceScope,
        ...(refused ? { listenerRefusals: refused.refusals.map(receipt => ({
          receiptId: Number(receipt.id), error: parseJson(receipt.detail, {}).error, at: receipt.created_at
        })) } : {})
      });
      this.settleDecisionAnswerInTransaction(message, MESSAGE_STATES.REJECTED);
      return { message: this.getMessage(messageId), duplicate: false };
    });
  },
  reconcileUncertain(messageId, resolution) {
    const releasingHold = resolution === holdReleaseResolution;
    if (!releasingHold && !Object.hasOwn(UNCERTAIN_RESOLUTIONS, resolution)) {
      throw new BindingError(`resolution must be submitted, not_submitted or ${holdReleaseResolution}`);
    }
    return this.transaction(() => {
      const message = this.getMessage(messageId);
      if (!message) throw new BindingError(releasingHold ? 'Message is unknown. Check the message ID.' : 'message is not uncertain');
      assertDecisionAnswerRecoverable(this, message, MESSAGE_STATES, BindingError);
      if (releasingHold) return releaseUncertainHold(this, message, { MESSAGE_STATES, BindingError });
      const refusedAction = resolution === MESSAGE_RECOVERY_RESOLUTIONS.FAILED ? 'marking delivery failed' : 'retrying delivery';
      if (resolution !== MESSAGE_RECOVERY_RESOLUTIONS.SUBMITTED && this.hasNativeAcknowledgment(message)) {
        throw new BindingError(`native acknowledgment prevents ${refusedAction}`);
      }
      if (resolution !== MESSAGE_RECOVERY_RESOLUTIONS.SUBMITTED && this.hasCourierForwardClaim(messageId)) {
        throw new BindingError(`courier forwarding claim prevents ${refusedAction}`);
      }
      if (message.state !== MESSAGE_STATES.UNCERTAIN) throw new BindingError('message is not uncertain');
      if (resolution === MESSAGE_RECOVERY_RESOLUTIONS.FAILED) throw new BindingError('delivery is still uncertain. A missing transcript or acknowledgment cannot prove non-delivery');
      this.db.prepare('UPDATE messages SET state=?, error=?, updated_at=? WHERE discord_id=? AND state=?')
        .run(UNCERTAIN_RESOLUTIONS[resolution], null, now(), messageId, MESSAGE_STATES.UNCERTAIN);
      const receiptKind = resolution === MESSAGE_RECOVERY_RESOLUTIONS.NOT_SUBMITTED
        ? COURIER_RECEIPT_KINDS.RECONCILED_NOT_SUBMITTED
        : `uncertain-reconciled-${resolution}`;
      this.receipt(messageId, receiptKind, {});
      this.settleDecisionAnswerInTransaction(message, UNCERTAIN_RESOLUTIONS[resolution]);
      return this.getMessage(messageId);
    });
  }
  };
}

module.exports = { createMessageRecoveryHandlers };
