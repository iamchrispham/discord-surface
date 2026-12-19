const { OUT_OF_RANGE_ROWS, rowsListingOutOfRange } = require('./out-of-range-rows');
const { THREAD_STATES, THREAD_RECEIPT_KINDS, THREAD_DEACTIVATION_DETAILS } = require('./thread-enrollment');
const { deletedDecisionThread, parentForDeletedDecision } = require('./decision-failure-notice');
const { INTERACTION_ORIGIN, INTERACTION_SOURCES } = require('../../dist/state/interaction/constants');
const { readUncertainNotices, TERMINAL_NOTICE_OUTCOMES, UNCERTAIN_NOTICE_RECEIPTS } = require('./uncertain-notice');
const { FAILED_NOTICE_TRIES, NOTICE_GAPS_MS, spentNoticeAttemptsSql, noticeWait, WAIT_PREFIX, GLOBAL_WAIT_KEY } = require('./notice-retries');
const { answerNoticesChanged } = require('./decision/answer-notice-events');

const NOTICE_ENDED = "json_extract(detail, '$.outcome') IN ('sent', 'stale')";
const NOTICE_BINDING_CHANGED = 'the binding changed before the notice was posted';
const ENDED_NOTICES_SHOWN = 50;
const PARENT_NOTICE = "COALESCE(json_extract(detail, '$.parent'), 0)";
const RECOVERED_NOTICE_REFUSED = Symbol('recovered notice refused');

function receiptRetryRouteIsCurrent(message, attempt, check) {
  return check.current && attempt.generation === message.generation &&
    ![THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(check.enrollment?.state);
}

const RECEIPT_WAIT_MAX_MS = 60 * 60 * 1000;
const BARE_RATE_LIMIT_WAIT_MS = 1_000;
const RECEIPT_WAIT_PREFIX = 'transport-receipt-rate-limit:';
const rateLimitKey = channelId => RECEIPT_WAIT_PREFIX + channelId;
const receiptDestination = message => message.deliveryChannelId || message.channelId;

function withoutBusyWait(db, operation) {
  const { timeout } = db.prepare('PRAGMA busy_timeout').get();
  db.exec('PRAGMA busy_timeout = 0');
  try {
    return operation();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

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

// Read at the real present, so a call naming an earlier moment never cuts a stored wait.
function extendReceiptWait(state, destination, until) {
  const now = Date.now();
  pruneExpiredReceiptWaits(state, now);
  const bounded = Math.min(until, now + RECEIPT_WAIT_MAX_MS);
  if (bounded > now && bounded > (activeReceiptWait(state, { channelId: destination }, now) ?? 0)) {
    state.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(rateLimitKey(destination), String(bounded));
  }
}

function extendNoticeWait(state, destination, dueAt, now, global) {
  state.db.prepare('DELETE FROM meta WHERE key GLOB ? AND CAST(value AS INTEGER)<=?').run(WAIT_PREFIX + '*', now);
  state.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE
    SET value=excluded.value WHERE CAST(meta.value AS INTEGER)<CAST(excluded.value AS INTEGER)`)
    .run(global ? GLOBAL_WAIT_KEY : WAIT_PREFIX + destination, String(dueAt));
  answerNoticesChanged(state);
}

// Discord counts a channel's reactions apart from its messages, so they wait under their own key with the receipt waits' cap and sweeps.
const reactionDestination = channelId => `reaction:${channelId}`;

// A notice wait with no destination reads the global wait alone.
function activeGlobalWait(state, now = Date.now()) {
  const until = noticeWait(state, null);
  return until > now ? until : null;
}

function reactionHold(state, channelId, now = Date.now()) {
  return Math.max(activeReceiptWait(state, { channelId: reactionDestination(channelId) }, now) ?? 0, activeGlobalWait(state, now) ?? 0);
}

// Counted from `at`, when the 429's headers arrived, with the floor and cap its sender keeps.
function rateLimitWaitEnd({ retryAfterMs, resetAfterMs, at } = {}, { floorMs = 0, capMs = Infinity } = {}) {
  const waitMs = Math.max(floorMs, retryAfterMs ?? (resetAfterMs > 0 ? resetAfterMs : BARE_RATE_LIMIT_WAIT_MS));
  return Math.min(Number.MAX_SAFE_INTEGER, (at ?? Date.now()) + Math.min(waitMs, capMs));
}

// The one writer of every wait a 429 leaves. Storing the same wait twice changes nothing, and no call shortens a stored wait.
function storeRateLimitWait(state, { reaction, receipt, notice, global = false }, limit, rules) {
  const until = rateLimitWaitEnd(limit, rules);
  if (global) extendNoticeWait(state, null, until, Date.now(), true);
  else if (notice != null) extendNoticeWait(state, notice, until, Date.now(), false);
  else if (reaction || receipt) extendReceiptWait(state, reaction ? reactionDestination(reaction) : receipt, until);
  return until;
}

function createTransportReceiptHandlers({
  assertText, BindingError, MESSAGE_STATES, INTERACTION_TRANSPORT, READINESS, bindingMatchesExpected,
  parseJson, TRANSPORT_RECEIPT_ATTEMPT, TRANSPORT_RECEIPT_OUTCOME, TRANSPORT_RECEIPT_OUTCOMES, NOT_SUBMITTED_NOTICE_RECEIPTS,
  DISPATCH_FAILED_NOTICE_RECEIPTS, DISPATCH_CLAIM_RECEIPT, NATIVE_ACK_RECEIPT, RECOVERY_LIMITS, discordNonce
}) {
  const gatewayStartReceiptIds = new WeakMap();
  // The parent lookup and the send each have their own recovery deadline.
  const PARENT_NOTICE_ATTEMPT_LIMIT_MS = 2 * RECOVERY_LIMITS.timeoutMs;

  function transportReceiptNonce(messageId) {
    return discordNonce(`transport:${messageId}`, 0);
  }

  // A failure notice is its own notice: one already sent for a retry does not stand in for it. Nothing retries a failed
  // message, so its notice gets more tries, each with the same nonce.
  function noticeKind(detail) {
    if (detail?.uncertain === true) {
      return { receipts: UNCERTAIN_NOTICE_RECEIPTS, state: MESSAGE_STATES.UNCERTAIN, part: 2, tries: FAILED_NOTICE_TRIES };
    }
    return detail?.failed === true
      ? { receipts: DISPATCH_FAILED_NOTICE_RECEIPTS, state: MESSAGE_STATES.DISPATCH_FAILED, part: 1, tries: FAILED_NOTICE_TRIES }
      : { receipts: NOT_SUBMITTED_NOTICE_RECEIPTS, state: MESSAGE_STATES.ACCEPTED, part: 0, tries: 1 };
  }

  function uncertainNotices(state, messageId) {
    return readUncertainNotices(state, { messageState: MESSAGE_STATES.UNCERTAIN, claimKind: DISPATCH_CLAIM_RECEIPT, messageId });
  }

  function noticeAttempt(state, messageId, receipts, holdId, parent) {
    return state.db.prepare(`SELECT id, kind, detail FROM receipts WHERE discord_id=? AND kind IN (?, ?) AND id>?
      AND COALESCE(json_extract(detail, '$.holdId'), ?)=? AND ${PARENT_NOTICE}=? ORDER BY id DESC LIMIT 1`)
      .get(messageId, receipts.ATTEMPT, receipts.OUTCOME, holdId, holdId, holdId, Number(parent));
  }

  function unresolvedNotice(state, messageId, detail) {
    const kind = noticeKind(detail);
    const holdId = detail.holdId ?? 0;
    const parent = detail.parent === true;
    const latest = noticeAttempt(state, messageId, kind.receipts, holdId, parent);
    if (latest?.id !== detail.attemptId || latest?.kind !== kind.receipts.ATTEMPT) return null;
    if (detail.failed && state.db.prepare(`SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND ${NOTICE_ENDED} LIMIT 1`)
      .get(messageId, kind.receipts.OUTCOME)) return null;
    const stored = state.getMessage(messageId);
    if (parent ? !parentForDeletedDecision(state, stored, MESSAGE_STATES) :
      stored?.state !== kind.state || !state.currentMessageBinding(stored).current ||
      (detail.uncertain && uncertainNotices(state, messageId)[0]?.holdId !== holdId)) return null;
    const destination = parent ? stored.channelId : receiptDestination(stored);
    const attempt = parseJson(latest.detail, {});
    if (destination !== detail.destination ||
        Math.max(attempt.dueAt ?? 0, noticeWait(state, destination)) > Date.now()) return null;
    return { attempt, receipts: kind.receipts, stored };
  }

  return {
  readFailureNoticeTarget(messageId) {
    const { ATTEMPT, OUTCOME } = DISPATCH_FAILED_NOTICE_RECEIPTS;
    const selection = `SELECT CASE WHEN kind=? THEN id END FROM receipts
      WHERE discord_id=messages.discord_id AND kind IN (?, ?) AND ${PARENT_NOTICE}=? ORDER BY id DESC LIMIT 1`;
    let localAttemptId;
    let parentAttemptId;
    const selectRow = (db, id) => {
      const row = db.prepare(`SELECT messages.*, (${selection}) AS local_attempt_id, (${selection}) AS parent_attempt_id
        FROM messages WHERE discord_id=?`).get(ATTEMPT, ATTEMPT, OUTCOME, 0, ATTEMPT, ATTEMPT, OUTCOME, 1, id);
      if (!row) return null;
      const { local_attempt_id, parent_attempt_id, ...message } = row;
      localAttemptId = local_attempt_id;
      parentAttemptId = parent_attempt_id;
      return message;
    };
    const stored = this.getMessage(messageId, selectRow);
    return { stored, localAttemptId, parentAttemptId };
  },

  readUnresolvedNotice(messageId, detail) {
    return withoutBusyWait(this.db, () => {
      const pending = unresolvedNotice(this, messageId, detail);
      if (!pending) return null;
      const { attempt, receipts, stored } = pending;
      const holdId = detail.holdId ?? 0;
      const parent = Number(detail.parent === true);
      const tries = this.db.prepare(`SELECT COUNT(*) AS count FROM receipts a WHERE discord_id=? AND kind=?
        AND id>? AND COALESCE(json_extract(detail, '$.holdId'), ?)=? AND ${PARENT_NOTICE}=? AND ${spentNoticeAttemptsSql('?')}`)
        .get(messageId, receipts.ATTEMPT, holdId, holdId, holdId, parent, receipts.OUTCOME).count;
      const kind = noticeKind(detail);
      if (tries >= kind.tries) return null;
      const since = this.db.prepare(`SELECT created_at FROM receipts WHERE discord_id=? AND kind=? AND id>?
        AND COALESCE(json_extract(detail, '$.holdId'), ?)=? AND ${PARENT_NOTICE}=? AND id>COALESCE((
          SELECT MAX(id) FROM receipts WHERE discord_id=? AND kind=? AND id>?
            AND COALESCE(json_extract(detail, '$.holdId'), ?)=? AND ${PARENT_NOTICE}=?
        ), 0) ORDER BY id LIMIT 1`)
        .get(messageId, receipts.ATTEMPT, holdId, holdId, holdId, parent,
          messageId, receipts.OUTCOME, holdId, holdId, holdId, parent)?.created_at;
      const nonce = attempt.nonce ?? discordNonce(`not-submitted-notice:${messageId}${detail.uncertain ? `:${holdId}` : ''}`,
        parent ? 3 : kind.part);
      return { stored, since, nonce, try: tries };
    });
  },

  recordRecoveredNotice(messageId, { attemptId, destination, ...detail }, noticeMessageId) {
    try {
      return withoutBusyWait(this.db, () => this.transaction(() => {
        const pending = unresolvedNotice(this, messageId, { ...detail, attemptId, destination });
        if (!pending) throw RECOVERED_NOTICE_REFUSED;
        this.receipt(messageId, pending.receipts.OUTCOME, {
          ...detail, attemptId, noticeMessageId, outcome: 'sent', dueAt: pending.attempt.dueAt ?? 0
        });
        return true;
      }));
    } catch (error) {
      if (error === RECOVERED_NOTICE_REFUSED) return false;
      throw error;
    }
  },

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
      const rateLimitedUntil = record.attempt.transport ? null : activeReceiptWait(this, message) ?? activeGlobalWait(this);
      return { message, binding: check.binding, attempt: record.attempt, nonce: record.attempt.nonce, rateLimitedUntil };
    });
  },

  recordTransportReceiptOutcome(messageId, outcome, { rateLimit, ...detail } = {}, transport = null) {
    assertText(messageId, 'messageId', 128);
    if (!TRANSPORT_RECEIPT_OUTCOMES.includes(outcome)) throw new BindingError('invalid transport receipt outcome');
    return this.transaction(() => {
      const record = this.getTransportReceipt(messageId, transport);
      if (!record?.attempt) throw new BindingError('transport receipt attempt is unknown');
      if (record.outcome) return record;
      const next = { ...detail, nonce: record.attempt.nonce, outcome };
      if (transport === null && (next.retryable === true || rateLimit)) {
        const message = this.getMessage(messageId);
        if (rateLimit) {
          next.rateLimitedUntil = storeRateLimitWait(this, { receipt: message && receiptDestination(message) }, rateLimit,
            { capMs: RECEIPT_WAIT_MAX_MS });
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

  beginNotSubmittedNotice(messageId, detail = {}) {
    assertText(messageId, 'messageId', 128);
    const kind = noticeKind(detail);
    return this.transaction(() => {
      const hold = detail.uncertain ? uncertainNotices(this, messageId)[0] : null;
      if (detail.uncertain && (!hold || (detail.holdId !== undefined && hold.holdId !== detail.holdId))) {
        return { started: false, reason: 'hold-changed' };
      }
      const message = this.getMessage(messageId);
      const parent = Boolean(detail.failed && deletedDecisionThread(this, message, MESSAGE_STATES));
      if (detail.parentOnly && !parent) return { started: false, reason: 'thread-not-deleted' };
      if (message?.state !== kind.state && !parent) return { started: false, reason: `message-not-${kind.state}` };
      const tries = hold ? hold.noticeAttempts : this.db.prepare(`SELECT COUNT(*) AS count FROM receipts a
        WHERE discord_id=? AND kind=? AND ${PARENT_NOTICE}=? AND ${spentNoticeAttemptsSql('?')}`)
        .get(messageId, kind.receipts.ATTEMPT, Number(parent), kind.receipts.OUTCOME).count;
      if (tries >= kind.tries) return { started: false, reason: 'already-attempted' };
      const ended = hold ? TERMINAL_NOTICE_OUTCOMES.includes(hold.noticeOutcome) :
        this.db.prepare(`SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND ${NOTICE_ENDED} LIMIT 1`).get(messageId, kind.receipts.OUTCOME);
      if (ended) {
        return { started: false, reason: 'already-ended' };
      }
      const { parentOnly, expectedDestination, ...receiptDetail } = detail;
      const scope = hold ? { holdId: hold.holdId } : parent ? { parent: true } : {};
      const current = parent ? parentForDeletedDecision(this, message, MESSAGE_STATES) : this.currentMessageBinding(message).current;
      if (!current) {
        // An outcome with no attempt ends the notice without spending a try. It is never posted under the new binding.
        this.receipt(messageId, kind.receipts.OUTCOME, { ...receiptDetail, ...scope, outcome: 'stale', reason: NOTICE_BINDING_CHANGED });
        return { started: false, reason: 'stale-authority' };
      }
      const durable = kind.tries > 1;
      const destination = parent ? message.channelId : receiptDestination(message);
      if (expectedDestination !== undefined && destination !== expectedDestination) {
        return { started: false, reason: 'notice-destination-changed' };
      }
      const latest = durable && noticeAttempt(this, messageId, kind.receipts, hold?.holdId ?? 0, parent);
      const now = Date.now();
      const dueAt = durable ? Math.max(parseJson(latest?.detail, {}).dueAt ?? 0, noticeWait(this, destination)) : 0;
      if (dueAt > now) return { started: false, reason: 'notice-not-due', dueAt };
      const nonce = hold?.nonce ?? discordNonce(`not-submitted-notice:${messageId}${hold ? `:${hold.holdId}` : ''}`, parent ? 3 : kind.part);
      const nextDueAt = durable && tries < NOTICE_GAPS_MS.length ? now + NOTICE_GAPS_MS[tries] : 0;
      this.receipt(messageId, kind.receipts.ATTEMPT, { ...receiptDetail, ...scope, nonce, ...(durable ? { dueAt: nextDueAt } : {}) });
      const attemptId = durable ? this.db.prepare('SELECT last_insert_rowid() AS id').get().id : undefined;
      return { started: true, ...scope, nonce, try: tries + 1, ...(durable ? { attemptId, dueAt: nextDueAt, destination } : {}) };
    });
  },

  // One outcome per try. A try whose outcome is already recorded, or any try after the notice was sent or ended, records nothing.
  recordNotSubmittedNoticeOutcome(messageId, outcome, detail = {}) {
    assertText(messageId, 'messageId', 128);
    if (!TRANSPORT_RECEIPT_OUTCOMES.includes(outcome)) throw new BindingError('invalid not-submitted notice outcome');
    const { receipts } = noticeKind(detail);
    return this.transaction(() => {
      if (detail.attemptId !== undefined) {
        const holdId = detail.holdId ?? 0;
        const latest = noticeAttempt(this, messageId, receipts, holdId, detail.parent === true);
        if (!latest || latest.id !== detail.attemptId || latest.kind !== receipts.ATTEMPT) return false;
        let dueAt = parseJson(latest.detail, {}).dueAt ?? 0;
        const { rateLimit, globalRateLimit, destination, skipped, deferredUntil, ...record } = detail;
        const unspent = outcome === 'rate_limited' || skipped === true;
        if (outcome === 'rate_limited') {
          dueAt = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + Math.max(1_000, rateLimit?.retryAfterMs ?? 1_000));
          // The sender stored this global wait from the headers already, unless its write failed.
          if (globalRateLimit) storeRateLimitWait(this, { global: true }, rateLimit, { capMs: RECEIPT_WAIT_MAX_MS });
          else storeRateLimitWait(this, { notice: destination }, rateLimit, { floorMs: 1_000 });
        } else if (skipped) {
          dueAt = deferredUntil ?? 0;
        }
        this.receipt(messageId, receipts.OUTCOME, { ...record, outcome, dueAt, ...(unspent ? { unspent: true } : {}) });
        return { dueAt: TERMINAL_NOTICE_OUTCOMES.includes(outcome) ? 0 : dueAt };
      }
      if (detail.uncertain) {
        const hold = uncertainNotices(this, messageId)[0];
        if (!hold || hold.lastKind !== receipts.ATTEMPT ||
            (detail.holdId !== undefined && detail.holdId !== hold.holdId) ||
            (detail.try !== undefined && detail.try !== hold.noticeAttempts)) return false;
        this.receipt(messageId, receipts.OUTCOME, { ...detail, holdId: hold.holdId, outcome });
        return true;
      }
      const count = kind => this.db.prepare(`SELECT COUNT(*) AS count FROM receipts
        WHERE discord_id=? AND kind=? AND ${PARENT_NOTICE}=?`).get(messageId, kind, Number(detail.parent === true)).count;
      const recorded = count(receipts.OUTCOME);
      const tries = count(receipts.ATTEMPT);
      if (recorded >= Math.max(tries, 1) ||
        this.db.prepare(`SELECT 1 FROM receipts WHERE discord_id=? AND kind=? AND ${NOTICE_ENDED} LIMIT 1`).get(messageId, receipts.OUTCOME)) return false;
      this.receipt(messageId, receipts.OUTCOME, { ...detail, outcome });
      return true;
    });
  },

  startFailureNoticeRun() {
    const { id } = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM receipts').get();
    gatewayStartReceiptIds.set(this, id);
  },

  // Refused messages whose failure notice is owed: none recorded sent or ended, and tries left. Never their dispatch.
  listOwedFailureNoticeIds({ channelIds = null, messageIds = null, deletedThreadId = null, includeUnsettledParent = false } = {}) {
    const { ATTEMPT, OUTCOME } = DISPATCH_FAILED_NOTICE_RECEIPTS;
    const gatewayStartReceiptId = includeUnsettledParent ? gatewayStartReceiptIds.get(this) ?? null : null;
    const attemptCutoff = gatewayStartReceiptId === null ? null : new Date(Date.now() - PARENT_NOTICE_ATTEMPT_LIMIT_MS).toISOString();
    return this.db.prepare(`WITH candidates AS (
      SELECT m.discord_id, m.state, m.created_at, m.rowid,
        (t.thread_id IS NOT NULL AND (SELECT json_extract(r.detail, '$.source') FROM receipts r
          WHERE r.discord_id=m.discord_id AND r.kind=? ORDER BY r.id DESC LIMIT 1)=?) AS parent
      FROM messages m LEFT JOIN thread_enrollments t ON t.thread_id=m.delivery_channel_id
        AND t.parent_channel_id=m.channel_id AND t.guild_id=m.guild_id AND t.active=0 AND t.detail=?
      WHERE m.state IN (?, ?) AND (:threadId IS NULL OR t.thread_id=:threadId)
        AND (:channels IS NULL OR m.channel_id IN (SELECT value FROM json_each(:channels))
          OR m.delivery_channel_id IN (SELECT value FROM json_each(:channels)))
        AND (:messages IS NULL OR m.discord_id IN (SELECT value FROM json_each(:messages)))
    ), owed AS (
      SELECT m.discord_id, m.created_at, m.rowid, COALESCE(m.parent, 0) AS parent FROM candidates m WHERE (m.state=? OR
        (m.parent=1 AND EXISTS (SELECT 1 FROM receipts r WHERE r.discord_id=m.discord_id AND r.kind=?)))
        AND NOT EXISTS (SELECT 1 FROM receipts WHERE discord_id=m.discord_id AND kind=? AND ${NOTICE_ENDED})
        AND ((SELECT COUNT(*) FROM receipts a WHERE discord_id=m.discord_id AND kind=? AND ${PARENT_NOTICE}=COALESCE(m.parent, 0)
          AND ${spentNoticeAttemptsSql('?')}) < ?
          OR (:gatewayStartReceiptId IS NOT NULL AND m.parent=1 AND (
            SELECT kind=? AND id>:gatewayStartReceiptId AND created_at>:attemptCutoff FROM receipts
            WHERE discord_id=m.discord_id AND kind IN (?, ?) AND ${PARENT_NOTICE}=1 ORDER BY id DESC LIMIT 1)))
    )
    SELECT discord_id FROM owed WHERE parent=1 OR :threadId IS NULL ORDER BY created_at, rowid`)
      .all({ threadId: deletedThreadId, channels: channelIds && JSON.stringify(channelIds),
        messages: messageIds && JSON.stringify(messageIds), gatewayStartReceiptId, attemptCutoff },
        INTERACTION_ORIGIN, INTERACTION_SOURCES.DECISION_COMPONENT, THREAD_DEACTIVATION_DETAILS.DELETED,
        MESSAGE_STATES.DISPATCH_FAILED, MESSAGE_STATES.REPLY_FAILED, MESSAGE_STATES.DISPATCH_FAILED,
        THREAD_RECEIPT_KINDS.DELETED_OUTCOME, OUTCOME, ATTEMPT, OUTCOME, FAILED_NOTICE_TRIES, ATTEMPT, OUTCOME, ATTEMPT)
      .map(row => row.discord_id);
  },

  listOwedFailureNotices(options, unreadable) {
    return this.readMessages(this.listOwedFailureNoticeIds(options), unreadable);
  },

  listOwedUncertainNotices(unreadable) {
    const owed = uncertainNotices(this).filter(hold => hold.noticeAttempts < FAILED_NOTICE_TRIES &&
      !TERMINAL_NOTICE_OUTCOMES.includes(hold.noticeOutcome));
    return this.readMessages(owed.map(hold => hold.messageId), unreadable);
  },

  closeSettledNoticeRetries() {
    const { ATTEMPT, OUTCOME } = UNCERTAIN_NOTICE_RECEIPTS;
    this.transaction(() => {
      const closed = this.db.prepare(`SELECT r.discord_id AS messageId, json_extract(r.detail, '$.holdId') AS holdId
        FROM receipts r JOIN messages m ON m.discord_id=r.discord_id
        WHERE r.kind IN (?, ?) AND json_extract(r.detail, '$.dueAt')>0
          AND COALESCE(${NOTICE_ENDED}, 0)=0
          AND (m.state<>? OR json_extract(r.detail, '$.holdId')<>COALESCE((SELECT MAX(c.id) FROM receipts c
            WHERE c.discord_id=m.discord_id AND c.kind=?), 0))
          AND r.id=(SELECT MAX(last.id) FROM receipts last WHERE last.discord_id=r.discord_id AND last.kind IN (?, ?)
            AND json_extract(last.detail, '$.holdId')=json_extract(r.detail, '$.holdId'))`)
        .all(ATTEMPT, OUTCOME, MESSAGE_STATES.UNCERTAIN, DISPATCH_CLAIM_RECEIPT, ATTEMPT, OUTCOME);
      for (const { messageId, holdId } of closed) {
        this.receipt(messageId, OUTCOME, { uncertain: true, holdId, outcome: 'stale', reason: 'the uncertain delivery hold ended' });
      }
    });
  },

  listUncertainHolds(messageId, includeAttempt = false) {
    return uncertainNotices(this, messageId).map(({ lastKind, lastReceiptId, nonce, ...hold }) =>
      includeAttempt && lastKind === UNCERTAIN_NOTICE_RECEIPTS.ATTEMPT ? { ...hold, attemptId: lastReceiptId } : hold);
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

module.exports = { activeGlobalWait, createTransportReceiptHandlers, FAILED_NOTICE_TRIES, RECEIPT_WAIT_MAX_MS, rateLimitWaitEnd,
  reactionHold, receiptDestination, storeRateLimitWait };
