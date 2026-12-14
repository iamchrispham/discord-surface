'use strict';

const MESSAGE_RECOVERY_RESOLUTIONS = Object.freeze({
  SUBMITTED: 'submitted',
  NOT_SUBMITTED: 'not_submitted',
  FAILED: 'failed',
  NOT_EXECUTED: 'not_executed',
  REPLY_SENT: 'reply_sent',
  REPLY_NOT_SENT: 'reply_not_sent'
});

module.exports = { MESSAGE_RECOVERY_RESOLUTIONS };
