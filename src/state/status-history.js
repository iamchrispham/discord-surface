'use strict';

const { OUT_OF_RANGE_ROWS, rowsListingOutOfRange } = require('./out-of-range-rows');
const { setAsideStatus } = require('./unreadable-message');

const STATUS_WINDOW = Object.freeze({ NEWEST_MESSAGES: 50, NEWEST_RECEIPTS: 200, OLDEST_OWED_MESSAGES: 200 });

function createStatusHistoryHandlers({
  ACTIVE_STATES, MESSAGE_STATES, DECISION_RECEIPT_KINDS, StateCorruptError, DecisionError, compareDiscordIds
}) {
  // A row its owner refuses to decode, or that holds an integer the driver cannot read, is listed instead of failing status. Any other error still fails it.
  function decoded(unreadable, row, read) {
    try { return [read()]; }
    catch (error) {
      if (!(error instanceof StateCorruptError || error instanceof DecisionError || error?.code === 'ERR_OUT_OF_RANGE')) throw error;
      unreadable.push({ ...row, error: error.message });
      return [];
    }
  }

  function owedWork(state, unreadable) {
    // Required on use: the acknowledgment build loads this state module.
    const { owedAcknowledgments } = require('../acknowledgment');
    // The decision journal is replayed whole, so one unreadable row hides every pending click.
    const [clickIds = []] = decoded(unreadable, { read: 'pending decision clicks' },
      () => state.listDecisionPendingWork().map(click => click.interactionId));
    const messageIds = [...state.listOwedFailureNoticeIds(), ...owedAcknowledgments(state), ...clickIds];
    return { messageIds: JSON.stringify(messageIds), clickIds: JSON.stringify(clickIds) };
  }

  // Owed messages not already unresolved or newest are capped oldest first. One statement keeps the count true to the rows.
  function windowMessages(state, owed, unreadable) {
    const states = [...ACTIVE_STATES];
    const placeholders = states.map(() => '?').join(', ');
    const rows = state.db.prepare(`WITH newest AS (SELECT rowid FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?),
        owed AS (SELECT rowid, created_at FROM messages WHERE discord_id IN (SELECT value FROM json_each(?))
          AND state NOT IN (${placeholders}) AND rowid NOT IN newest)
      SELECT discord_id, (SELECT COUNT(*) FROM owed) AS owed_total FROM messages
      WHERE state IN (${placeholders}) OR rowid IN newest OR rowid IN (SELECT rowid FROM owed ORDER BY created_at, rowid LIMIT ?)
      ORDER BY created_at, rowid`).all(STATUS_WINDOW.NEWEST_MESSAGES, owed.messageIds, ...states, ...states, STATUS_WINDOW.OLDEST_OWED_MESSAGES);
    return {
      leftOut: Math.max(0, Number(rows[0]?.owed_total ?? 0) - STATUS_WINDOW.OLDEST_OWED_MESSAGES),
      messages: state.readMessages(rows.map(row => row.discord_id), unreadable)
    };
  }

  // A courier delivery's binding check can reach a watcher-notice receipt that getMessage never read.
  function decodedCourierDeliveries(state, messages, unreadable) {
    return messages.flatMap(message => {
      const [rows = []] = decoded(unreadable, { read: 'courier delivery', messageId: message.id },
        () => (state.getCourierAttempt(message.id) ? state.getCourierDeliveryStatus(message.id) : []));
      return rows;
    });
  }

  function statusHistory({ all = false, storeFlags = '' } = {}) {
    const { printedCommand } = require('../cli/printed-command');
    const { deletedDecisionStatus, LATE_DECISION_ACCEPT } = require('./decision-failure-notice');
    const { listDeletedAnswerFailures } = require('../../dist/state/decision/deleted-answer-failures');
    const { listEndedAnswers } = require('../../dist/state/decision/ended-answer-notice');
    const unreadable = [];
    const owed = all ? null : owedWork(this, unreadable);
    const { messages, leftOut } = all ? { messages: this.readMessages(this.listMessageIds(), unreadable), leftOut: 0 }
      : windowMessages(this, owed, unreadable);
    const courierDeliveries = decodedCourierDeliveries(this, messages, unreadable);
    const plural = leftOut === 1 ? '' : 's';
    // A pending click may have no message row yet, so its decision receipts are its trace.
    const kinds = Object.values(DECISION_RECEIPT_KINDS);
    const receipts = all ? rowsListingOutOfRange(this.db, 'SELECT * FROM receipts WHERE kind<>? ORDER BY id',
      [LATE_DECISION_ACCEPT], unreadable, OUT_OF_RANGE_ROWS.RECEIPT)
      : rowsListingOutOfRange(this.db, `SELECT * FROM (SELECT * FROM receipts WHERE kind<>? ORDER BY id DESC LIMIT ?)
        UNION SELECT * FROM receipts WHERE kind IN (${kinds.map(() => '?').join(', ')})
          AND json_extract(detail, '$.interactionId') IN (SELECT value FROM json_each(?))
        ORDER BY id`, [LATE_DECISION_ACCEPT, STATUS_WINDOW.NEWEST_RECEIPTS, ...kinds, owed.clickIds], unreadable, OUT_OF_RANGE_ROWS.RECEIPT);
    const { listHeldSessions } = require('./held-sessions');
    const notSubmitted = this.listHeldNotSubmitted();
    const heldSessions = listHeldSessions(this, messages, notSubmitted, (messageId, read) =>
      decoded(unreadable, { read: 'session hold', messageId }, read), compareDiscordIds);
    const uncertain = this.listUncertainHolds();
    const releasedUncertain = uncertain.filter(entry => entry.holdReleasedAt);
    const config = this.getConfig();
    const readiness = this.getReadiness(unreadable);
    const bindings = this.listBindings(unreadable);
    const failedDeletedDecisionAnswers = listDeletedAnswerFailures(this, bindings);
    const endedDeletedDecisionAnswers = listEndedAnswers(this, all ? undefined : STATUS_WINDOW.NEWEST_RECEIPTS);
    const current = { config, readiness, bindings,
      ...setAsideStatus(this),
      held: [...notSubmitted, ...uncertain.filter(entry => !entry.holdReleasedAt)], heldSessions,
      ...(releasedUncertain.length ? { releasedUncertain } : {}), endedFailureNotices: this.listEndedFailureNotices(unreadable),
      ...(failedDeletedDecisionAnswers.length ? { failedDeletedDecisionAnswers } : {}),
      ...(endedDeletedDecisionAnswers.length ? { endedDeletedDecisionAnswers } : {}) };
    // Totals are read after the rows, so a row written in between never shows more rows than the total.
    const messageTotal = Number(this.db.prepare('SELECT COUNT(*) AS count FROM messages').get().count);
    const receiptTotal = Number(this.db.prepare('SELECT COUNT(*) AS count FROM receipts WHERE kind<>?').get(LATE_DECISION_ACCEPT).count);
    const newest = limit => (all ? null : limit);
    return {
      ...current,
      window: {
        all,
        messages: { newest: newest(STATUS_WINDOW.NEWEST_MESSAGES), shown: messages.length, total: messageTotal },
        receipts: { newest: newest(STATUS_WINDOW.NEWEST_RECEIPTS), shown: receipts.length, total: receiptTotal },
        ...(unreadable.length ? { unreadable } : {}),
        ...(leftOut ? { leftOut: `${leftOut} owed message${plural} left out, ${printedCommand(`status --all${storeFlags}`)} shows them` } : {})
      },
      messages: messages.map(message => {
        const answerDelivery = deletedDecisionStatus(this, message, MESSAGE_STATES);
        return answerDelivery ? { ...message, answerDelivery } : message;
      }),
      receipts,
      courierDeliveries
    };
  }

  // Holds are per native session, so that session's unfinished rows give the same holds status gives.
  function deliveryWait(message) {
    const { OWNER_BLOCKING_STATES } = require('./owner-hold');
    const { walkHeldSessions } = require('./held-sessions');
    const { deliveryWaitFacts, deliveryWaitFor } = require('./delivery-wait');
    const messages = this.listMessagesInStates(OWNER_BLOCKING_STATES, message.id, message);
    const { deliveryHolds } = walkHeldSessions(this, messages, this.listHeldNotSubmitted(), (messageId, read) =>
      decoded([], { read: 'session hold', messageId }, read), compareDiscordIds);
    return deliveryWaitFor(deliveryWaitFacts(this, message, deliveryHolds.get(message.id)));
  }
  return { statusHistory, deliveryWait };
}

module.exports = { STATUS_WINDOW, createStatusHistoryHandlers };
