'use strict';

const NOT_EXECUTED_RECEIPT = 'accepted-not-executed';

function recordAcceptedNotExecuted(state, messageId, detail, { MESSAGE_STATES, now }) {
  state.db.prepare('UPDATE messages SET state=?, updated_at=? WHERE discord_id=? AND state=?')
    .run(MESSAGE_STATES.REJECTED, now(), messageId, MESSAGE_STATES.ACCEPTED);
  state.receipt(messageId, NOT_EXECUTED_RECEIPT, detail);
}

module.exports = { NOT_EXECUTED_RECEIPT, recordAcceptedNotExecuted };
