const fs = require('node:fs');
const { SurfaceState, MESSAGE_STATES } = require('../../src/state');
const { createReplyDelivery } = require('../../src/discord/reply-delivery');

setTimeout(() => process.exit(2), 5000);
const [, , database, id] = process.argv;
const state = new SurfaceState(database);
// A listener from the prior release records the reply but never updates the click.
state.settleDecisionAnswerInTransaction = () => {};
const { nativeId, generation, provider } = state.getMessage(id);
const result = state.recordNativeReply({ messageId: id, nativeId, generation, provider, text: 'reply to the click' });
const deliver = createReplyDelivery({
  state,
  MESSAGE_STATES,
  sendReply() {
    fs.writeSync(1, 'reply post started\n');
    process.exit(0);
  }
});
deliver(result.message, result).then(() => process.exit(3), error => {
  console.error(error);
  process.exit(4);
});
