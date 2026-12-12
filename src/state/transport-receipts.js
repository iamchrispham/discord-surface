const { OUT_OF_RANGE_ROWS, rowsListingOutOfRange } = require('./out-of-range-rows');
const { THREAD_STATES, THREAD_RECEIPT_KINDS } = require('./thread-enrollment');
const { deletedDecisionThread, parentForDeletedDecision } = require('./decision-failure-notice');
const { INTERACTION_ORIGIN, INTERACTION_SOURCES } = require('../../dist/state/interaction/constants');

// The live try plus four recovery passes, as start and reconnect run them.
const FAILED_NOTICE_TRIES = 5;
const NOTICE_ENDED = "json_extract(detail, '$.outcome') IN ('sent', 'stale')";
const NOTICE_BINDING_CHANGED = 'the binding changed before the notice was posted';
const ENDED_NOTICES_SHOWN = 50;
const UNCERTAIN_NOTICE_RECEIPTS = Object.freeze({ ATTEMPT: 'uncertain-notice-attempt', OUTCOME: 'uncertain-notice-outcome' });

function receiptRetryRouteIsCurrent(message, attempt, check) {
  return check.current && attempt.generation === message.generation &&
    ![THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(check.enrollment?.state);
}

const RECEIPT_WAIT_MAX_MS = 60 * 60 * 1000;
const RECEIPT_WAIT_PREFIX = 'transport-receipt-rate-limit:';
const rateLimitKey = channelId => RECEIPT_WAIT_PREFIX + channelId;
const receiptDestination = message => message.deliveryChannelId || message.channelId;

function receiptRequestSkipped(outcome) {
  return outcome.requestSkipped === true || (outcome.lookupFailure === 'rate_limited' && !outcome.error) ||
    outcome.reason === 'Gateway stopped before receipt send';
}

function receiptRetrySpent(attempt, outcome) {
  return attempt.retry === true && attempt.firstRequest !== true && !receiptRequestSkipped(outcome);
}

function pruneExpiredReceiptWaits(state, now) {
  state.db.prepare('DELETE FROM meta WHERE key GLOB ? AND CAST(value AS INTEGER) <= ?')
    .run(`${RECEIPT_WAIT_PREFIX}*`, now);
}

function activeReceiptWait(state, message, now = Date.now()) {
  const key = rateLimitKey(receiptDestination(message));
  const row = state.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  if (!row) return null;
  const until = Number(row.value);
  if (Number.isSafeInteger(until) && until > now) {
    const boundedUntil = Math.min(until, now + RECEIPT_WAIT_MAX_MS);
    if (boundedUntil < until) state.db.prepare('UPDATE meta SET value=? WHERE key=?').run(String(boundedUntil), key);
    return boundedUntil;
  }
  state.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  return null;
}

function createTransportReceiptHandlers({
  assertText, BindingError, MESSAGE_STATES, INTERACTION_TRANSPORT, READINESS, bindingMatchesExpected,
  parseJson, TRANSPORT_RECEIPT_ATTEMPT, TRANSPORT_RECEIPT_OUTCOME, TRANSPORT_RECEIPT_OUTCOMES, NOT_SUBMITTED_NOTICE_RECEIPTS,
  DISPATCH_FAILED_NOTICE_RECEIPTS, discordNonce
}) {
  function transportReceiptNonce(messageId) {
    return discordNonce(`transport:${messageId}`, 0);
  }

  // A failure notice is its own notice: one already sent for a retry does not stand in for it. Nothing retries a failed
  // message, so its notice gets more tries, each with the same nonce.
  function noticeKind(detail) {
    if (detail?.uncertain === true) {
      return { receipts: UNCERTAIN_NOTICE_RECEIPTS, state: MESSAGE_STATES.UNCERTAIN, part: 2, tries: 1 };
    }
    return detail?.failed === true
      ? { receipts: DISPATCH_FAILED_NOTICE_RECEIPTS, state: MESSAGE_STATES.DISPATCH_FAILED, part: 1, tries: FAILED_NOTICE_TRIES }
      : { receipts: NOT_SUBMITTED_NOTICE_RECEIPTS, state: MESSAGE_STATES.ACCEPTED, part: 0, tries: 1 };
  }

  return {
  getTransportReceipt(messageId, transport = null) {
    assertText(messageId, 'messageId', 128);
    const rows = this.db.prepare('SELECT kind, detail, created_at FROM receipts WHERE discord_id=? AND kind IN (?, ?) ORDER BY id')
      .all(messageId, TRANSPORT_RECEIPT_ATTEMPT, TRANSPORT_RECEIPT_OUTCOME);
    let attempt = null;
    let outcome = null;
    for (const row of rows) {
      const detail = parseJson(row.detail, {});
      if (transport !== null && detail.transport !== transport) continue;
      if (row.kind === TRANSPORT_RECEIPT_ATTEMPT) {
        attempt = { ...detail, recordedAt: row.created_at };
        if (detail.retry === true) outcome = null;
      }
      if (row.kind === TRANSPORT_RECEIPT_OUTCOME) outcome = { ...detail, recordedAt: row.created_at };
    }
    if (!attempt && !outcome) return null;
    return { messageId, attempt, outcome };
  },

  beginTransportReceipt(messageId, { transport = null, ownerPid = null, ownerIdentity = null, inTransaction = false, retryOnly = false, deferRetry = false } = {}) {
    assertText(messageId, 'messageId', 128);
    const begin = () => {
      const existing = this.getTransportReceipt(messageId, transport);
      const retry = transport === null && existing?.attempt && existing.outcome?.outcome === 'not_sent' &&
        existing.outcome.retryable === true && !receiptRetrySpent(existing.attempt, existing.outcome);
      if (!retry && (existing || retryOnly)) return { started: false, ...existing, reason: 'already-attempted' };
      const message = this.getMessage(messageId);
      if (!message) throw new BindingError('message is unknown');
      if (message.state !== MESSAGE_STATES.ACCEPTED && (!retry || message.state === MESSAGE_STATES.REJECTED)) {
        return { started: false, message, reason: 'message-not-accepted' };
      }
      if (transport === INTERACTION_TRANSPORT && !this.isInteractionMessage(messageId)) {
        throw new BindingError('interaction callback origin is unknown');
      }
      const check = this.currentMessageBinding(message);
      if (retry && !receiptRetryRouteIsCurrent(message, existing.attempt, check)) {
        return { started: false, ...existing, reason: 'retry-not-authorized' };
      }
      if (retry && deferRetry) return { started: false, ...existing, reason: 'retry-deferred' };
      if (retry && activeReceiptWait(this, message)) return { started: false, ...existing, reason: 'rate-limited' };
      if (!check.current) {
        const detail = { nonce: transportReceiptNonce(messageId), outcome: 'stale', reason: 'authorization revoked before receipt attempt' };
        this.receipt(messageId, TRANSPORT_RECEIPT_OUTCOME, detail);
        return { started: false, message, outcome: detail.outcome, detail, reason: 'stale-authority' };
      }
      const detail = {
        nonce: transportReceiptNonce(messageId),
        channelId: message.channelId,
        provider: check.binding.provider,
        conductorId: check.binding.conductorId,
        repoKey: check.binding.repoKey,
        generation: check.binding.generation,
        readiness: check.binding.readiness === READINESS.READY
          ? (check.enrollment?.state || READINESS.READY)
          : check.binding.readiness,
        status: 'attempted'
      };
      if (check.enrollment) detail.deliveryChannelId = check.deliveryChannelId;
      if (retry) {
        // The journal uses retry to supersede an outcome even when no request was made.
        detail.retry = true;
        if ((existing.attempt.retry !== true || existing.attempt.firstRequest === true) && receiptRequestSkipped(existing.outcome)) {
          detail.firstRequest = true;
        }
      }
      if (transport !== null) detail.transport = transport;
      if (ownerPid !== null) detail.ownerPid = ownerPid;
      if (ownerIdentity !== null) detail.ownerIdentity = ownerIdentity;
      this.receipt(messageId, TRANSPORT_RECEIPT_ATTEMPT, detail);
      return { started: true, message, binding: check.binding, attempt: detail, nonce: detail.nonce };
    };
    return inTransaction ? begin() : this.transaction(begin);
  },

  authorizeTransportReceipt(messageId, expectedBinding) {
    assertText(messageId, 'messageId', 128);
    return this.transaction(() => {
      const record = this.getTransportReceipt(messageId);
      if (!record?.attempt || record.outcome) return null;
      const message = this.getMessage(messageId);
      const check = message ? this.currentMessageBinding(message) : null;
      if (!check?.current || !bindingMatchesExpected(check.binding, expectedBinding)) return null;
      const rateLimitedUntil = record.attempt.transport ? null : activeReceiptWait(this, message);
      return { message, binding: check.binding, attempt: record.attempt, nonce: record.attempt.nonce, rateLimitedUntil };
    });
  },

  recordTransportReceiptOutcome(messageId, outcome, detail = {}, transport = null) {
    assertText(messageId, 'messageId', 128);
    if (!TRANSPORT_RECEIPT_OUTCOMES.includes(outcome)) throw new BindingError('invalid transport receipt outcome');
    return this.transaction(() => {
      const record = this.getTransportReceipt(messageId, transport);
      if (!record?.attempt) throw new BindingError('transport receipt attempt is unknown');
      if (record.outcome) return record;
      const next = { ...detail, nonce: record.attempt.nonce, outcome };
      if (transport === null && (next.retryable === true || Number.isSafeInteger(next.rateLimitedUntil))) {
        const message = this.getMessage(messageId);
        if (message && Number.isSafeInteger(next.rateLimitedUntil)) {
          const now = Date.now();
          pruneExpiredReceiptWaits(this, now);
          next.rateLimitedUntil = Math.min(next.rateLimitedUntil, now + RECEIPT_WAIT_MAX_MS);
          const existingWait = activeReceiptWait(this, message, now);
          if (next.rateLimitedUntil > now && next.rateLimitedUntil > (existingWait ?? 0)) {
            this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
              .run(rateLimitKey(receiptDestination(message)), String(next.rateLimitedUntil));
          }
        }
        if (receiptRetrySpent(record.attempt, next) || !message || message.state === MESSAGE_STATES.REJECTED ||
            !receiptRetryRouteIsCurrent(message, record.attempt, this.currentMessageBinding(message))) {
          delete next.retryable;
        }
      }
      this.receipt(messageId, TRANSPORT_RECEIPT_OUTCOME, next);
      return this.getTransportReceipt(messageId);
    });
  },

  pruneExpiredTransportReceiptWaits() {
    pruneExpiredReceiptWaits(this, Date.now());
  },

  // The attempt row is written before the send, so a failed, unknown or interrupted send is never followed by a second post.
  beginNotSubmittedNotice(messageId, detail = {}) {
    assertText(messageId, 'messageId', 128);
    const kind = noticeKind(detail);
    return this.transaction(() => {
      const tries = this.db.prepare('SELECT COUNT(*) AS count FROM receipts WHERE discord_id=? AND kind=?').get(messageId, kind.receipts.ATTEMPT).count;
      if (tries >= kind.tries) return { started: false, reason: 'already-attempted' };
      if (this.db.prepare(`SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND ${NOTICE_ENDED} LIMIT 1`).get(messageId, kind.receipts.OUTCOME)) {
        return { started: false, reason: 'already-ended' };
      }
      const message = this.getMessage(messageId);
      const deletedDecision = detail.failed === true && deletedDecisionThread(this, message, MESSAGE_STATES);
      if (message?.state !== kind.state && !deletedDecision) return { started: false, reason: `message-not-${kind.state}` };
      const current = deletedDecision ? parentForDeletedDecision(this, message, MESSAGE_STATES) : this.currentMessageBinding(message).current;
      if (!current) {
        // An outcome with no attempt ends the notice without spending a try. It is never posted under the new binding.
        this.receipt(messageId, kind.receipts.OUTCOME, { ...detail, outcome: 'stale', reason: NOTICE_BINDING_CHANGED });
        return { started: false, reason: 'stale-authority' };
      }
      const nonce = discordNonce(`not-submitted-notice:${messageId}`, kind.part);
      this.receipt(messageId, kind.receipts.ATTEMPT, { ...detail, nonce });
      return { started: true, nonce, try: tries + 1 };
    });
  },

  // One outcome per try. A try whose outcome is already recorded, or any try after the notice was sent or ended, records nothing.
  recordNotSubmittedNoticeOutcome(messageId, outcome, detail = {}) {
    assertText(messageId, 'messageId', 128);
    if (!TRANSPORT_RECEIPT_OUTCOMES.includes(outcome)) throw new BindingError('invalid not-submitted notice outcome');
    const { receipts } = noticeKind(detail);
    return this.transaction(() => {
      const recorded = this.db.prepare('SELECT COUNT(*) AS count FROM receipts WHERE discord_id=? AND kind=?').get(messageId, receipts.OUTCOME).count;
      const tries = this.db.prepare('SELECT COUNT(*) AS count FROM receipts WHERE discord_id=? AND kind=?').get(messageId, receipts.ATTEMPT).count;
      if (recorded >= Math.max(tries, 1) ||
        this.db.prepare(`SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND ${NOTICE_ENDED} LIMIT 1`).get(messageId, receipts.OUTCOME)) return false;
      this.receipt(messageId, receipts.OUTCOME, { ...detail, outcome });
      return true;
    });
  },

  // Refused messages whose failure notice is owed: none recorded sent or ended, and tries left. Never their dispatch.
  listOwedFailureNoticeIds() {
    return this.db.prepare(`SELECT m.discord_id FROM messages m WHERE (m.state=? OR
        (m.state=? AND EXISTS (SELECT 1 FROM receipts r WHERE r.discord_id=m.discord_id AND r.kind=?
          AND json_extract(r.detail, '$.previousState') IN (?, ?, ?))
          AND EXISTS (SELECT 1 FROM receipts r WHERE r.discord_id=m.discord_id AND r.kind=?
            AND json_extract(r.detail, '$.source')=?)))
        AND NOT EXISTS (SELECT 1 FROM receipts WHERE receipts.discord_id=m.discord_id AND receipts.kind=? AND ${NOTICE_ENDED})
        AND (SELECT COUNT(*) FROM receipts WHERE receipts.discord_id=m.discord_id AND receipts.kind=?) < ?
      ORDER BY m.created_at, m.rowid`)
      .all(MESSAGE_STATES.DISPATCH_FAILED, MESSAGE_STATES.REPLY_FAILED, THREAD_RECEIPT_KINDS.DELETED_OUTCOME,
        MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.UNCERTAIN,
        INTERACTION_ORIGIN, INTERACTION_SOURCES.DECISION_COMPONENT,
        DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME, DISPATCH_FAILED_NOTICE_RECEIPTS.ATTEMPT, FAILED_NOTICE_TRIES)
      .map(row => row.discord_id);
  },

  listOwedFailureNotices() {
    return this.readMessages(this.listOwedFailureNoticeIds());
  },

  listOwedUncertainNotices() {
    const rows = this.db.prepare(`SELECT m.discord_id FROM messages m WHERE m.state=?
      AND NOT EXISTS (SELECT 1 FROM receipts WHERE discord_id=m.discord_id AND kind IN (?, ?))
      ORDER BY m.created_at, m.rowid`)
      .all(MESSAGE_STATES.UNCERTAIN, UNCERTAIN_NOTICE_RECEIPTS.ATTEMPT, UNCERTAIN_NOTICE_RECEIPTS.OUTCOME);
    return this.readMessages(rows.map(row => row.discord_id));
  },

  // A message whose notice ended unposted leaves the status window, so status lists the newest such endings on their own.
  listEndedFailureNotices(unreadable) {
    return rowsListingOutOfRange(this.db, `SELECT messageId, channelId, error, reason, endedAt FROM (SELECT r.id, r.discord_id AS messageId,
        m.channel_id AS channelId, m.error, json_extract(r.detail, '$.reason') AS reason, r.created_at AS endedAt
      FROM receipts r JOIN messages m ON m.discord_id=r.discord_id
      WHERE r.kind=? AND json_extract(r.detail, '$.outcome')='stale' ORDER BY r.id DESC LIMIT ?) ORDER BY id`,
    [DISPATCH_FAILED_NOTICE_RECEIPTS.OUTCOME, ENDED_NOTICES_SHOWN], unreadable, OUT_OF_RANGE_ROWS.ENDED_FAILURE_NOTICE);
  },

  // One index probe per waiting message, so the read stays flat however many attempts a held message piles up. A held
  // message stays listed while a later attempt for it is dispatching.
  listHeldNotSubmitted() {
    return this.db.prepare(`SELECT * FROM (SELECT m.discord_id AS messageId, m.channel_id AS channelId, m.error,
        (SELECT r.created_at FROM receipts r WHERE r.kind='dispatch-not-submitted' AND r.discord_id=m.discord_id ORDER BY r.id LIMIT 1) AS heldSince
      FROM messages m WHERE m.state IN (?, ?)) WHERE heldSince IS NOT NULL ORDER BY heldSince, messageId`)
      .all(MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.DISPATCHING);
  }
  };
}

module.exports = { createTransportReceiptHandlers, FAILED_NOTICE_TRIES };
