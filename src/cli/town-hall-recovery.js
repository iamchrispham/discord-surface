'use strict';

const { BindingError, StateCorruptError, discordNonce } = require('../state');
const { DIRECT_POST_PART_STATUSES } = require('../../dist/direct-post/contracts');
const { TownHallChildPosts } = require('../../dist/state/town-hall-journal/child-posts');
const { settleUnknownTownHallRoomPart } = require('../../dist/state/town-hall-publication/repository');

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
  if (mode === 'townHallRoom') {
    const partId = required(args, 'town-hall-part-id');
    const part = state.getTownHallPublication(journalKey, partId);
    if (part.attemptId === attemptId && part.status === DIRECT_POST_PART_STATUSES.IN_FLIGHT) {
      state.recoverTownHallPublication(journalKey, partId);
    }
    const publication = settleUnknownTownHallRoomPart(deps, state, broadcast, partId, attemptId, evidence);
    return { broadcastId, partId, state: publication.status, messageId: publication.messageId };
  }
  const packetId = required(args, 'town-hall-recipient-id');
  const post = new TownHallChildPosts(deps, state, broadcast).settle(packetId, attemptId, evidence);
  return { broadcastId, packetId, state: post.state, messageId: post.messageId ?? null };
}

module.exports = { recoverTownHall };
