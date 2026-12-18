const { loadRuntimeBuild } = require('../runtime-build');

const { AGENT_PRESENTATIONS } = loadRuntimeBuild(require, __filename, '../../dist/agent-presentation');
const { AGENT_ROUTING_VERSION } = require('./agent-routing');
const { TOWN_HALL_CHILD_CONTRACT } = require('../town-hall-child');
const { deserializeForwardedMessage } = require('../forwarded-message');
const { hydrateVoiceMessage } = require('../voice-transcript/store');

// Every other messages column is TEXT. SQLite still stores a blob in a TEXT column, and text, a real or a blob in an INTEGER one.
const INTEGER_COLUMNS = ['generation', 'reply_next_part'];

function wrongType(column, value) {
  if (value === null) return false;
  return INTEGER_COLUMNS.includes(column) ? !Number.isInteger(value) : value instanceof Uint8Array;
}

function createMessageReadHandlers({
  parseJson,
  deserializeReplyContext,
  normalizeAttachments,
  StateCorruptError,
  WATCHER_NOTICE_RECEIPTS,
  WATCHER_NOTICE_JOURNAL,
  validateWatcherNotice,
  AGENT_PREFIX,
  legacyAgentRequestRoute,
  WATCHER_NOTICE_PREFIX,
  interactionHandlers
}) {
function rowMessage(row) {
  if (!row) return null;
  const column = Object.keys(row).find(name => wrongType(name, row[name]));
  if (column) throw new StateCorruptError(`message ${column} has the wrong type`);
  let attachments;
  try {
    const parsed = JSON.parse(row.attachments);
    if (!Array.isArray(parsed)) throw new TypeError('attachments must be an array');
    attachments = normalizeAttachments(parsed);
  } catch (error) {
    throw new StateCorruptError(`message attachments are invalid: ${error.message}`);
  }
  return {
    id: row.discord_id,
    guildId: row.guild_id,
    channelId: row.channel_id,
    deliveryChannelId: row.delivery_channel_id || row.channel_id,
    authorId: row.author_id,
    content: row.content,
    attachments,
    provider: row.provider,
    nativeId: row.native_id,
    workspace: row.workspace,
    endpoint: row.endpoint,
    conductorId: row.conductor_id || null,
    repoKey: row.repo_key || null,
    generation: Number(row.generation),
    state: row.state,
    replyText: row.reply_text,
    replyNonce: row.reply_nonce,
    replyMessageId: row.reply_message_id,
    replyNextPart: Number(row.reply_next_part || 0),
    observerCursor: parseJson(row.observer_cursor, null),
    observerMarker: row.observer_marker,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// Attach the persisted reply context to an ordinary human message. The first
// accepted receipt wins permanently; later accepted receipts are never
// consulted. A stored context whose channel does not match the message's own
// channel is out of scope and is omitted, as is a malformed blob. Hydration
// never throws into getMessage.
function hydrateReplyContext(state, message) {
  const row = state.db.prepare("SELECT id, detail FROM receipts WHERE discord_id=? AND kind='accepted' ORDER BY id LIMIT 1").get(message.id);
  if (!row) return;
  const detail = parseJson(row.detail, null);
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return;
  if (detail.channelId !== message.channelId) return;
  const replyContext = deserializeReplyContext(detail.replyContext);
  if (replyContext) message.replyContext = replyContext;
  const forwarded = deserializeForwardedMessage(detail.forwarded);
  if (forwarded) message.forwarded = forwarded;
  hydrateVoiceMessage(state, message, detail.voiceMessage);
  const townHall = detail.operatorTownHall;
  if (typeof townHall?.channelId === 'string' && /^\d+$/.test(townHall.channelId) &&
      typeof townHall.messageId === 'string' && /^\d+$/.test(townHall.messageId)) {
    message.operatorTownHall = { channelId: townHall.channelId, messageId: townHall.messageId };
  }
}

  return {
getAgentMessage(messageId) {
    const row = this.db.prepare("SELECT detail FROM receipts WHERE discord_id=? AND kind='agent-message' ORDER BY id LIMIT 1").get(messageId);
    return row ? parseJson(row.detail, null) : null;
  },

getWatcherNotice(messageId) {
    const row = this.db.prepare(`SELECT id, detail, created_at FROM receipts
      WHERE discord_id=? AND kind=? ORDER BY id LIMIT 1`).get(messageId, WATCHER_NOTICE_RECEIPTS.PROVENANCE);
    if (!row) return null;
    const detail = parseJson(row.detail, null);
    if (!detail || detail.journal !== WATCHER_NOTICE_JOURNAL || !detail.packet || typeof detail.authorId !== 'string') {
      throw new StateCorruptError('watcher notice provenance is malformed');
    }
    try { validateWatcherNotice(detail.packet); }
    catch (error) { throw new StateCorruptError(`watcher notice provenance is malformed: ${error.message}`); }
    return {
      packet: detail.packet,
      authorId: detail.authorId,
      receiptId: Number(row.id),
      recordedAt: row.created_at
    };
  },

getMessage(messageId, selectRow) {
    let message;
    try {
      const row = selectRow ? selectRow(this.db, messageId) : this.db.prepare('SELECT * FROM messages WHERE discord_id=?').get(messageId);
      message = rowMessage(row);
      if (message) {
        message.replyParts = this.listReplyParts(messageId);
        const agentShaped = message.content.startsWith(AGENT_PREFIX) || message.content.startsWith(TOWN_HALL_CHILD_CONTRACT.PREFIX);
        const agent = agentShaped ? this.getAgentMessage(messageId) : null;
        if (agent) {
          message.agentMessage = agent.packet;
          message.agentRoute = legacyAgentRequestRoute.frozenRoute(this, message);
          if (agent.packet?.kind === 'request' && agent.routingVersion === AGENT_ROUTING_VERSION &&
              agent.agentPresentation === AGENT_PRESENTATIONS.ATTACHMENT) {
            message.agentPresentation = agent.agentPresentation;
          }
        }
        const notice = message.content.startsWith(WATCHER_NOTICE_PREFIX) ? this.getWatcherNotice(messageId) : null;
        if (notice) {
          message.watcherNotice = notice.packet;
          message.watcherNoticeProvenance = notice;
        }
        const decisionResult = interactionHandlers.decisionResult(this, message);
        if (decisionResult) message.decisionResult = decisionResult;
        else if (!agent && !notice) hydrateReplyContext(this, message);
      }
    } catch (error) {
      // The driver refuses an integer past 2^53 inside its own read of the row, its reply parts or its receipts, and no retry clears it.
      if (error?.code !== 'ERR_OUT_OF_RANGE') throw error;
      throw new StateCorruptError(`message holds an integer outside the safe range: ${error.message}`);
    }
    return message;
  },

// A row the decoder refuses is left as it is for the operator, so it never stops the others. Any other error throws.
readMessages(ids, unreadable = []) {
    return ids.flatMap(id => {
      try {
        const message = this.getMessage(id);
        // getMessage looks a row up by its id, so a row whose id is NULL reads as no message.
        if (!message) throw new StateCorruptError('message row has no id');
        return [message];
      } catch (error) {
        if (!(error instanceof StateCorruptError)) throw error;
        unreadable.push({ read: 'message', messageId: id, error: error.message });
        return [];
      }
    });
  },

getMessageRowId(messageId) {
    const row = this.db.prepare('SELECT rowid FROM messages WHERE discord_id=?').get(messageId);
    return row ? Number(row.rowid) : null;
  },

listMessageIds() {
    return this.db.prepare('SELECT discord_id FROM messages ORDER BY created_at, rowid').all().map(row => row.discord_id);
  },

listMessages() {
    return this.listMessageIds().map(id => this.getMessage(id));
  },

countMessagesByState() {
    return Object.fromEntries(this.db.prepare('SELECT state, COUNT(*) AS count FROM messages GROUP BY state').all()
      .map(row => [row.state, Number(row.count)]));
  },

listMessagesInStates(states, includeMessageId, owner) {
    const placeholders = states.map(() => '?').join(', ');
    const ownerFilter = owner ? ' AND provider=? AND native_id=?' : '';
    const ownerArgs = owner ? [owner.provider, owner.nativeId] : [];
    return this.readMessages(this.db.prepare(`SELECT discord_id FROM messages WHERE (state IN (${placeholders})${ownerFilter})
      OR discord_id=? ORDER BY created_at, rowid`).all(...states, ...ownerArgs, includeMessageId).map(row => row.discord_id));
  }
  };
}

module.exports = { createMessageReadHandlers };
