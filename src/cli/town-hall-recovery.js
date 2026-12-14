'use strict';

const { BindingError, StateCorruptError, discordNonce } = require('../state');
const { isSnowflakeId } = require('../reply-context');
const { TownHallChildPosts } = require('../../dist/state/town-hall-journal/child-posts');
const { readTownHallPublicationSetInTransaction, settleUnknownTownHallRoomPartInTransaction } =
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
  if (evidence && !isSnowflakeId(evidence.messageId)) throw new BindingError('town-hall recovery requires a Discord message id');
  const broadcast = state.getTownHallBroadcast(journalKey);
  if (!broadcast || broadcast.plan.broadcastId !== broadcastId) throw new Error('town-hall broadcast not found');
  const deps = { BindingError, StateCorruptError, discordNonce };
  const posts = new TownHallChildPosts(deps, state, broadcast);
  return state.transaction(() => {
    if (evidence) {
      const room = readTownHallPublicationSetInTransaction(deps, state, journalKey, broadcast.plan);
      if (room.parts.some(part => part.publication.messageId === evidence.messageId) || posts.hasSentMessageId(evidence.messageId)) {
        throw new BindingError('Discord message id already belongs to a post in this town-hall broadcast');
      }
    }
    if (mode === 'townHallRoom') {
      const partId = required(args, 'town-hall-part-id');
      const publication = settleUnknownTownHallRoomPartInTransaction(deps, state, broadcast, partId, attemptId, evidence);
      return { broadcastId, partId, state: publication.status, messageId: publication.messageId };
    }
    const packetId = required(args, 'town-hall-recipient-id');
    const post = posts.settleInTransaction(packetId, attemptId, evidence);
    return { broadcastId, packetId, state: post.state, messageId: post.messageId ?? null };
  });
}

module.exports = { recoverTownHall };
