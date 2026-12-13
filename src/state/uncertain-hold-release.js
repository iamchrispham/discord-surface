'use strict';

const HOLD_RELEASE = Object.freeze({
  resolution: 'hold_released',
  activeReceipt: 'uncertain-hold-released',
  replyReceipt: 'released-hold-reply-reference'
});

function receiptTime(state, messageId, kind) {
  return state.db.prepare('SELECT created_at FROM receipts WHERE kind=? AND discord_id=? ORDER BY id DESC LIMIT 1')
    .get(kind, messageId)?.created_at ?? null;
}

function uncertainHoldReleasedAt(state, messageId) {
  return receiptTime(state, messageId, HOLD_RELEASE.activeReceipt);
}

function releaseUncertainHold(state, messageId, { MESSAGE_STATES, BindingError }) {
  return state.transaction(() => {
    const message = state.getMessage(messageId);
    if (!message) throw new BindingError('Message is unknown. Check the message ID.');
    if (message.state !== MESSAGE_STATES.UNCERTAIN) {
      throw new BindingError(`Cannot release the hold because the message is in state ${message.state}.`);
    }
    const existing = uncertainHoldReleasedAt(state, messageId);
    if (existing) return { ...message, holdReleasedAt: existing, duplicate: true };

    // Older executables can settle this row too, so retire the release with the SQLite state transition.
    state.db.exec(`CREATE TRIGGER IF NOT EXISTS retire_uncertain_hold_release
      AFTER UPDATE OF state ON messages
      WHEN OLD.state='${MESSAGE_STATES.UNCERTAIN}' AND NEW.state<>OLD.state
      BEGIN
        UPDATE receipts SET kind='${HOLD_RELEASE.replyReceipt}'
          WHERE kind='${HOLD_RELEASE.activeReceipt}' AND discord_id=NEW.discord_id
          AND NEW.state='${MESSAGE_STATES.SUBMITTED}';
        DELETE FROM receipts WHERE kind='${HOLD_RELEASE.activeReceipt}' AND discord_id=NEW.discord_id;
      END`);
    state.receipt(messageId, HOLD_RELEASE.activeReceipt, {});
    return { ...message, holdReleasedAt: uncertainHoldReleasedAt(state, messageId), duplicate: false };
  });
}

function needsReleasedReplyReference(state, messageId) {
  return receiptTime(state, messageId, HOLD_RELEASE.replyReceipt) !== null;
}

module.exports = { HOLD_RELEASE, needsReleasedReplyReference, releaseUncertainHold, uncertainHoldReleasedAt };
