'use strict';

const { BindingError, StateCorruptError, discordNonce } = require('../state');
const { assertRecoveryMessageId } = require('../../dist/state/recovery-message-id');
const { TownHallChildPosts } = require('../../dist/state/town-hall-journal/child-posts');
const { settleUnknownTownHallRoomPartInTransaction } =
  require('../../dist/state/town-hall-publication/repository');

function recoverTownHall(state, mode, args, required) {
  const broadcastId = required(args, 'town-hall-broadcast-id');
  const journalKey = required(args, 'town-hall-journal-key');
  const attemptId = required(args, 'town-hall-attempt-id');
  const resolution = required(args, 'resolution');
  if (resolution !== 'sent' && resolution !== 'not_sent') throw new Error('--resolution must be sent or not_sent for town-hall recovery');
  if (resolution === 'not_sent' && ('town-hall-message-id' in args || 'town-hall-nonce' in args)) {
    throw new Error('message id and nonce are only used with --resolution sent');
  }
  const evidence = resolution === 'sent' ? { messageId: required(args, 'town-hall-message-id'), nonce: required(args, 'town-hall-nonce') } : null;
  const broadcast = state.getTownHallBroadcast(journalKey);
  if (!broadcast || broadcast.plan.broadcastId !== broadcastId) throw new Error('town-hall broadcast not found');
  const deps = { BindingError, StateCorruptError, discordNonce };
  const posts = new TownHallChildPosts(deps, state, broadcast);
  const room = mode === 'townHallRoom';
  const postId = required(args, room ? 'town-hall-part-id' : 'town-hall-recipient-id');
  return state.transaction(() => {
    if (evidence) {
      assertRecoveryMessageId(state.db, BindingError, evidence.messageId, { kind: mode, journalKey, postId, attemptId });
    }
    if (room) {
      const publication = settleUnknownTownHallRoomPartInTransaction(deps, state, broadcast, postId, attemptId, evidence);
      return { broadcastId, partId: postId, state: publication.status, messageId: publication.messageId };
    }
    const post = posts.settleInTransaction(postId, attemptId, evidence);
    return { broadcastId, packetId: postId, state: post.state, messageId: post.messageId ?? null };
  });
}

module.exports = { recoverTownHall };
