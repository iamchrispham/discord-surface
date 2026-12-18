const { PREFIX: AGENT_PREFIX, decodeAgentMessage } = require('../agent-message');
const { AGENT_PRESENTATIONS } = require('../../dist/agent-presentation');
const { currentPeerDestination } = require('../../dist/peer/resolution');
const { AGENT_ROUTING_VERSION } = require('./agent-routing');
const { WATCHER_NOTICE_PREFIX, decodeWatcherNotice, sameWatcherNotice } = require('../watcher-notice');
const { normalizeAttachments } = require('../attachments');
const { serializeReplyContext } = require('../reply-context');
const { hasForwardedMaterial, normalizeForwardedMessage, serializeForwardedMessage } = require('../forwarded-message');
const { voiceMessageRecord } = require('../voice-message');
const { earlierVoiceRefusal } = require('../voice-transcript/store');
const { THREAD_STATES, THREAD_INTAKE_REASONS, THREAD_RECEIPT_KINDS } = require('./thread-enrollment');
const { intakeCutoffDecision } = require('./intake');
const { MESSAGE_SET_ASIDE, readMessageForWork } = require('./unreadable-message');
const { heldMessageRejection, recordIntakeRejection } = require('./intake-rejection');
const { currentThreadRefusal, isReturningRefusal, recoveringThreadRefusal } = require('../../dist/state/thread-enrollment/refusals');
const { hasStagedRefusedMessages, stageRefusedMessage, stageLiveRefusedMessage } = require('./thread-enrollment/refused-messages');
const { WATCHER_NOTICE_RECEIPTS, WATCHER_NOTICE_JOURNAL, WATCHER_NOTICE_AUTHORITY, WATCHER_NOTICE_PUBLICATION_SOURCE } = require('./watcher-notice');
const { TOWN_HALL_CHILD_CONTRACT, decodeTownHallChild, townHallChildAgentRequest } = require('../town-hall-child');
const { TOWN_HALL_CHILD_INTAKE_REASON } = require('./town-hall-journal');
const { TOWN_HALL_HOLD_END, endTownHallHold, getTownHallHold, getTownHallHoldForMessage, isClearableTownHallRefusal,
  keepTownHallChild, ownsTownHallHold, postponeTownHallHold, townHallChildEndedWithoutIntake } = require('../../dist/state/town-hall-journal/held-children');

// Discord types 0 (default) and 19 (reply). An absent type is a test double, since Discord sets it on every message.
const ORDINARY_MESSAGE_TYPES = new Set([0, 19]);
const isOrdinaryMessageType = type => type === undefined || type === null || ORDINARY_MESSAGE_TYPES.has(type);

function ownsPendingRefusedMessages(state, enrollment, binding) {
  return isReturningRefusal(state, enrollment.threadId) ||
    hasStagedRefusedMessages(state, enrollment.threadId, binding.generation) ||
    recoveringThreadRefusal(state, enrollment, binding);
}

function alreadyAcceptedAgentPacket(state, { id, source, target }, canonicalize = false) {
  return state.db.prepare(`SELECT 1 FROM receipts WHERE kind='agent-message'
    AND json_extract(detail, '$.packet.id')=?
    AND json_extract(detail, '$.packet.source.guildId')=?
    AND json_extract(detail, '$.packet.source.channelId')=?
    AND json_extract(detail, '$.packet.source.provider')=?
    AND json_extract(detail, '$.packet.source.nativeId')=?
    AND json_extract(detail, '$.packet.source.generation')=?
    AND json_extract(detail, '$.packet.target.guildId')=?
    AND json_extract(detail, '$.packet.target.channelId')=?
    AND json_extract(detail, '$.packet.target.provider')=?
    AND json_extract(detail, '$.packet.target.nativeId')=?
    AND json_extract(detail, '$.packet.target.generation')=? LIMIT 1`)
    .get(id, source.guildId, source.channelId, source.provider, canonicalize ? source.nativeId.toLowerCase() : source.nativeId, source.generation,
      target.guildId, target.channelId, target.provider, canonicalize ? target.nativeId.toLowerCase() : target.nativeId, target.generation);
}

function replayRouteEnding(state, saved, route) {
  const { parentChannelId, generation } = saved.record;
  const parent = state.getBinding(parentChannelId);
  if (!parent?.active) return TOWN_HALL_HOLD_END.UNBOUND;
  if (parent.generation !== generation) return TOWN_HALL_HOLD_END.REBOUND;
  if (!route?.enrollment?.active || route.binding.channelId !== parentChannelId) return TOWN_HALL_HOLD_END.DELETED;
  return null;
}

function firstRefusedMessageLimit(state, enrollment, binding) {
  return !state.db.prepare(`SELECT 1 FROM receipts WHERE kind='intake-rejected' AND json_valid(detail)
    AND json_extract(detail, '$.channelId')=? AND json_extract(detail, '$.deliveryChannelId')=?
    AND json_type(detail, '$.refusedMessageLimit')='text' AND id > COALESCE((
      SELECT id FROM receipts WHERE json_valid(detail)
      AND json_extract(detail, '$.parentChannelId')=? AND json_extract(detail, '$.threadId')=?
      AND (kind=? OR (kind=? AND json_extract(detail, '$.state')=?))
      ORDER BY id DESC LIMIT 1
    ), 0) ORDER BY id DESC LIMIT 1`)
    .get(binding.channelId, enrollment.threadId, binding.channelId, enrollment.threadId,
      THREAD_RECEIPT_KINDS.ENROLLED, THREAD_RECEIPT_KINDS.BOUNDARY, THREAD_STATES.READY);
}

function createMessageIntakeHandlers({
  assertText, bindingMatchesExpected, INTAKE_BOUNDARY_DETAILS,
  compareDiscordIds, watcherNoticeHandlers, townHallJournalHandlers, BindingError, MESSAGE_STATES, now
}) {
  return {
    acceptDiscordMessage(event, { ready = true, coverageId = null, expectedBinding = null, agentToken = null,
      replayRefused = false, townHallReplay = null, machineId, threadParentId = null, operatorTownHall = false } = {}) {
    const config = this.requireConfig();
    const transact = operation => replayRefused ? operation() : this.transaction(operation);
    if (coverageId !== null) assertText(coverageId, 'coverageId', 128);
    const routeHint = typeof event?.channelId === 'string' && event.channelId.length > 0
      ? this.getMessageRoute(event.channelId)
      : null;
    const authorityHint = routeHint?.binding?.channelId || event?.channelId;
    if (!replayRefused && !townHallReplay && !operatorTownHall && typeof authorityHint === 'string') this.recoverInterruptedOrdinaryHandoffIntake(authorityHint, expectedBinding);
    if (!replayRefused && !townHallReplay && coverageId && routeHint?.enrollment?.state === THREAD_STATES.PENDING) {
      const { binding, enrollment } = routeHint;
      if (ownsPendingRefusedMessages(this, enrollment, binding)) {
        return this.transaction(() => {
          const route = this.getMessageRoute(event.channelId);
          if (!route?.enrollment || route.enrollment.state !== THREAD_STATES.PENDING ||
              !bindingMatchesExpected(route.binding, expectedBinding)) return { stale: true };
          const heldRejection = heldMessageRejection(this, route.binding.channelId, event.channelId, event.id);
          if (heldRejection) return this.reject(heldRejection);
          stageRefusedMessage(this, route.enrollment, route.binding, event);
          return { accepted: false };
        });
      }
    }
    let attachments;
    try { attachments = normalizeAttachments(event?.attachments); } catch { attachments = null; }
    let forwarded;
    try { forwarded = normalizeForwardedMessage(event?.forwarded); } catch { forwarded = undefined; }
    const hasReceiptIdentity = event && [event.id, event.guildId, event.channelId].every(value => typeof value === 'string' && value.length > 0);
    if (!hasReceiptIdentity) return this.reject('invalid-event');
    const withinLimits = typeof event.content === 'string' && event.content.length <= 10000 && attachments !== null && forwarded !== undefined;
    const hasMaterial = withinLimits && (event.content.length > 0 || attachments.length > 0 || hasForwardedMaterial(forwarded));
    const validEvent = typeof event.authorId === 'string' && event.authorId.length > 0 && hasMaterial;
    const isWatcherNotice = Boolean(validEvent && event.isBot && event.content.startsWith(WATCHER_NOTICE_PREFIX));
    const directPost = validEvent && !isWatcherNotice && this.excludeDirectPost(event);
    return transact(() => {
      const route = this.getMessageRoute(event.channelId);
      const binding = route?.binding || this.getBinding(event.channelId);
      const enrollment = route?.enrollment || null;
      const authorityChannelId = binding?.channelId || event.channelId;
      if (validEvent && townHallReplay) {
        if (event !== townHallReplay.record.event || !ownsTownHallHold(this, townHallReplay)) return { accepted: false, stale: true };
        const ending = replayRouteEnding(this, townHallReplay, route);
        if (ending) {
          endTownHallHold(this, townHallReplay, ending);
          return { accepted: false, stale: true };
        }
        if (!ready || binding.readiness !== THREAD_STATES.READY || enrollment.state !== THREAD_STATES.READY ||
            this.ordinaryHandoffPauses.has(authorityChannelId) ||
            this.getIntakeWatermark(authorityChannelId)?.detail === INTAKE_BOUNDARY_DETAILS.ORDINARY_HANDOFF) {
          postponeTownHallHold(this, townHallReplay, Date.now());
          return { accepted: false };
        }
      }
      if (!bindingMatchesExpected(binding, expectedBinding)) return { accepted: false, stale: true, reason: 'stale-binding' };
      const handoffPaused = this.ordinaryHandoffPauses.has(authorityChannelId) ||
        this.getIntakeWatermark(authorityChannelId)?.detail === INTAKE_BOUNDARY_DETAILS.ORDINARY_HANDOFF;
      let townHallSource;
      if (operatorTownHall) {
        const { operatorTownHallSource } = require('../discord/operator-town-hall');
        townHallSource = operatorTownHallSource(this, event, expectedBinding);
        if (!townHallSource || handoffPaused || enrollment || binding?.readiness !== THREAD_STATES.READY) {
          return { accepted: false, stale: true };
        }
      }
      const heldParentId = enrollment?.parentChannelId || threadParentId ||
        (!route && this.getThreadEnrollment(event.channelId)?.parentChannelId);
      if (heldParentId) {
        const heldRejection = heldMessageRejection(this, heldParentId, event.channelId, event.id);
        if (heldRejection) {
          if (enrollment) this.noteThreadMessage(enrollment.threadId, event.id, false, handoffPaused ? null : coverageId);
          return this.reject(heldRejection);
        }
      }
      if (handoffPaused && (!enrollment || !validEvent)) {
        if (enrollment) this.noteThreadMessage(enrollment.threadId, event.id, false);
        else this.upsertIntakeWatermark(event, false, null);
        this.receipt(null, 'intake-rejected', {
          discordId: event.id, channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
          reason: 'handoff-intake-paused', ready
        });
        return this.reject(validEvent ? 'handoff-intake-paused' : 'invalid-event');
      }
      if (handoffPaused) {
        ready = false;
        coverageId = null;
      }
      const parentCutoff = route?.handoffCutoffId || null;
      let intakeCutoff = null;
      if (validEvent && !operatorTownHall) {
        intakeCutoff = enrollment ? enrollment.recoveredThroughId : this.getIntakeWatermark(authorityChannelId)?.recovered_through_id || null;
        if (enrollment && parentCutoff && (!intakeCutoff || compareDiscordIds(intakeCutoff, parentCutoff) < 0)) {
          intakeCutoff = parentCutoff;
        }
      }
      if (enrollment) this.noteThreadMessage(enrollment.threadId, event.id, false, coverageId);
      else if (!operatorTownHall) this.upsertIntakeWatermark(event, ready, coverageId);
      if (!validEvent) {
        this.receipt(null, 'intake-rejected', {
          discordId: event.id, channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
          reason: 'invalid-event', ready
        });
        return this.reject('invalid-event');
      }
      const cutoffReason = intakeCutoffDecision(event.id, intakeCutoff, compareDiscordIds);
      let agent = null;
      let invalidAgent = false;
      let notice = null;
      let invalidNotice = false;
      let townHall = null;
      let invalidTownHall = false;
      const deliveryTarget = binding && Object.fromEntries(['guildId', 'channelId', 'provider', 'nativeId', 'generation']
        .map(key => [key, key === 'channelId' ? event.channelId : binding[key]]));
      if (event.isBot && event.content.startsWith(AGENT_PREFIX)) {
        try {
          agent = decodeAgentMessage(event.content, agentToken, deliveryTarget);
          if (attachments.length) throw new BindingError('agent attachments are not supported');
        } catch { invalidAgent = true; }
      }
      if (isWatcherNotice) {
        try {
          notice = decodeWatcherNotice(event.content, agentToken, deliveryTarget);
          if (!notice) throw new BindingError('watcher notice is missing');
          watcherNoticeHandlers.authorizeWatcherNoticePublication(this, notice, event);
          if (attachments.length) throw new BindingError('watcher notice attachments are not supported');
        } catch { invalidNotice = true; }
      }
      if (event.isBot && event.content.startsWith(TOWN_HALL_CHILD_CONTRACT.PREFIX)) {
        try {
          townHall = decodeTownHallChild(event.content, agentToken, deliveryTarget);
          if (attachments.length) throw new BindingError('town-hall child attachments are not supported');
        } catch { invalidTownHall = true; }
      }
      const signed = Boolean(agent || notice || townHall);
      let reason = invalidAgent || invalidNotice || invalidTownHall ? 'invalid-event' : null;
      if (!hasMaterial) reason = 'invalid-event';
      else if (!isOrdinaryMessageType(event.type)) reason = 'system-message';
      else if (enrollment && event.isBot && !signed) reason = 'bot-source';
      else if (!signed && directPost) reason = 'automatic-publication';
      else if (!signed && event.isBot) reason = 'bot-source';
      else if (event.guildId !== config.guildId || (!signed && event.authorId !== config.operatorId)) reason = 'unauthorized-sender';
      if (!reason && (!binding || !binding.active || binding.guildId !== event.guildId)) reason = 'unknown-binding';
      if (!reason && enrollment && [THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(enrollment.state)) {
        reason = enrollment.state === THREAD_STATES.GAP ? THREAD_INTAKE_REASONS.GAP : THREAD_INTAKE_REASONS.UNAVAILABLE;
      }
      if (!reason && coverageId === null && enrollment?.state === THREAD_STATES.PENDING &&
          ownsPendingRefusedMessages(this, enrollment, binding)) {
        reason = THREAD_INTAKE_REASONS.UNAVAILABLE;
      }
      let refusedMessageLimit;
      let logRefusedMessageLimit = false;
      const checkRefusedMessage = reason === THREAD_INTAKE_REASONS.UNAVAILABLE && !handoffPaused &&
        /^\d+$/.test(event.id) && !cutoffReason;
      const stored = !reason || checkRefusedMessage
        ? readMessageForWork(this, event.id, { offeredChannelId: event.channelId })
        : null;
      if (stored?.setAside) {
        if (townHallReplay) endTownHallHold(this, townHallReplay, TOWN_HALL_HOLD_END.REFUSED, MESSAGE_SET_ASIDE);
        return { accepted: false, reason: MESSAGE_SET_ASIDE, newSetAside: stored.newSetAside };
      }
      if (checkRefusedMessage && !stored.message && (enrollment.state === THREAD_STATES.PENDING ||
          currentThreadRefusal(this, enrollment, binding))) {
        refusedMessageLimit = stageLiveRefusedMessage(this, enrollment, binding, { ...event, attachments });
        if (refusedMessageLimit) {
          logRefusedMessageLimit = firstRefusedMessageLimit(this, enrollment, binding);
        }
      }
      let townHallRefusal = null;
      let holdDisposition;
      let townHallReplayMatches = false;
      let townHallPacketAccepted = false;
      if (!reason && townHall) {
        const storedTownHallMessage = stored.message;
        const identity = { childId: townHall.id, channelId: event.channelId, parentChannelId: authorityChannelId,
          generation: binding.generation, messageId: event.id };
        const original = getTownHallHoldForMessage(this, event.channelId, binding.generation, event.id);
        townHallReplayMatches = Boolean(townHallReplay && original?.key === townHallReplay.key && original.record.childId === townHall.id);
        const existing = original || getTownHallHold(this, identity);
        if (townHallReplay && !townHallReplayMatches) reason = 'invalid-event';
        else if (!townHallReplay && (existing?.record?.messageId === event.id || townHallChildEndedWithoutIntake(this, identity))) {
          return this.reject(TOWN_HALL_CHILD_INTAKE_REASON);
        }
        else if (!townHallReplay && existing) {
          reason = TOWN_HALL_CHILD_INTAKE_REASON;
          townHallRefusal = existing.record?.cause;
          holdDisposition = 'duplicate';
        } else {
          townHallPacketAccepted = Boolean(alreadyAcceptedAgentPacket(this, townHall, true));
          if (cutoffReason && !townHallReplayMatches && !storedTownHallMessage) reason = cutoffReason;
          else if (townHallPacketAccepted && !townHallReplay && !storedTownHallMessage) reason = 'agent-message-duplicate';
          else {
            const authorization = townHallJournalHandlers.authorizeTownHallChild(this, townHall, machineId);
            townHallRefusal = authorization.refusal;
            if (townHallRefusal) reason = TOWN_HALL_CHILD_INTAKE_REASON;
            else agent = townHallChildAgentRequest(townHall, authorization.text);
            if (isClearableTownHallRefusal(townHallRefusal) && !townHallPacketAccepted && !storedTownHallMessage) {
              if (townHallReplayMatches) {
                postponeTownHallHold(this, townHallReplay, Date.now(), townHallRefusal);
                return this.reject(TOWN_HALL_CHILD_INTAKE_REASON);
              }
              if (enrollment && /^\d+$/.test(event.id)) {
                holdDisposition = keepTownHallChild(this, identity, townHallRefusal, { ...event, attachments }, Date.now(),
                  townHall.journalKey, authorization.deadlineAt ?? null);
              }
            }
          }
        }
      }
      if (reason) {
        const townHallEnded = townHallRefusal === TOWN_HALL_HOLD_END.EXPIRED || townHallRefusal === TOWN_HALL_HOLD_END.WITHDRAWN;
        if (townHallReplay) {
          if (townHallEnded) {
            endTownHallHold(this, townHallReplay, townHallRefusal, townHallRefusal);
            return this.reject(reason);
          }
          endTownHallHold(this, townHallReplay, TOWN_HALL_HOLD_END.REFUSED, townHallRefusal || reason);
        }
        this.receipt(null, 'intake-rejected', {
          discordId: event.id, channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
          reason, ready,
          ...(refusedMessageLimit ? { refusedMessageLimit } : {}),
          ...(townHallRefusal ? { townHallRefusal } : {}),
          ...(townHallEnded ? { endedTownHallChildId: townHall.id } : {}),
          ...(holdDisposition ? { townHallHold: holdDisposition } : {})
        });
        const rejection = this.reject(reason);
        return logRefusedMessageLimit ? { ...rejection, logRefusedMessageLimit: refusedMessageLimit } : rejection;
      }
      const committed = stored.message;
      if (committed) {
        if (townHallReplay) {
          if (townHallPacketAccepted) endTownHallHold(this, townHallReplay, TOWN_HALL_HOLD_END.DELIVERED);
          else endTownHallHold(this, townHallReplay, TOWN_HALL_HOLD_END.REFUSED, 'duplicate-message');
        }
        return { accepted: false, duplicate: true, reason: 'duplicate-message', message: committed };
      }
      if (agent && this.isAgentResultForWithdrawnRequest(agent)) {
        this.receipt(null, 'intake-rejected', {
          discordId: event.id, channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
          reason: 'agent-request-withdrawn', ready
        });
        return this.reject('agent-request-withdrawn');
      }
      if (cutoffReason && !townHallReplayMatches) {
        recordIntakeRejection(this, {
          id: event.id, channelId: authorityChannelId, deliveryChannelId: enrollment ? event.channelId : null,
          reason: cutoffReason, ready
        });
        return this.reject(cutoffReason);
      }
      let voiceMessage = voiceMessageRecord(event, attachments, this.speechEngine);
      const refusedBefore = voiceMessage && !voiceMessage.noTranscript && earlierVoiceRefusal(this, authorityChannelId, event.id);
      if (refusedBefore) voiceMessage = { ...voiceMessage, noTranscript: refusedBefore };
      if (voiceMessage?.noTranscript) {
        this.receipt(null, 'intake-rejected', {
          discordId: event.id, channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
          reason: 'voice-message', ready, voiceMessage
        });
        return this.reject('voice-message');
      }
      if (agent && (townHall ? townHallPacketAccepted : alreadyAcceptedAgentPacket(this, agent))) {
        if (townHallReplay) endTownHallHold(this, townHallReplay, TOWN_HALL_HOLD_END.DELIVERED);
        this.receipt(null, 'intake-rejected', {
          discordId: event.id,
          channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
          reason: 'agent-message-duplicate',
          ready
        });
        return this.reject('agent-message-duplicate');
      }
      if (notice) {
        const prior = watcherNoticeHandlers.findWatcherNotice(this, notice.armKey, notice.triggerKey);
        if (prior) {
          if (!sameWatcherNotice(prior.provenance.packet, notice)) {
            this.receipt(null, 'intake-rejected', {
              discordId: event.id, channelId: authorityChannelId,
              ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
              reason: 'watcher-notice-identity-conflict', ready
            });
            return this.reject('watcher-notice-identity-conflict');
          }
          this.receipt(null, 'intake-rejected', {
            discordId: event.id, channelId: authorityChannelId,
            ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
            reason: 'watcher-notice-duplicate', ready
          });
          const previous = readMessageForWork(this, prior.messageId);
          return { accepted: false, duplicate: true, reason: 'watcher-notice-duplicate',
            message: previous.message, ...(previous.newSetAside ? { newSetAside: previous.newSetAside } : {}) };
        }
      }
      const legacyCorrelatedResult = agent && agent.kind === 'result' && agent.routingVersion === AGENT_ROUTING_VERSION &&
        typeof agent.sourceParentChannelId === 'string' && !enrollment &&
        agent.target.channelId === authorityChannelId &&
        this.db.prepare(`SELECT 1 FROM receipts AS publication
          WHERE kind='direct-post-outcome'
            AND NOT EXISTS (SELECT 1 FROM receipts AS later
              WHERE later.kind='direct-post-outcome' AND later.id>publication.id
                AND json_extract(later.detail, '$.agentPacket.id')=json_extract(publication.detail, '$.agentPacket.id')
                AND json_extract(later.detail, '$.attemptId') IS json_extract(publication.detail, '$.attemptId'))
            AND COALESCE(json_extract(detail, '$.phase'), '')<>'preflight'
            AND json_extract(detail, '$.outcome') IN (?, ?)
            AND json_type(detail, '$.routingVersion') IS NULL
            AND json_type(detail, '$.agentPacket.routingVersion') IS NULL
            AND json_extract(detail, '$.agentPacket.id')=?
            AND json_extract(detail, '$.agentPacket.kind')='request'
            AND json_extract(detail, '$.agentPacket.source.guildId')=?
            AND json_extract(detail, '$.agentPacket.source.channelId')=?
            AND json_extract(detail, '$.agentPacket.source.provider')=?
            AND json_extract(detail, '$.agentPacket.source.nativeId')=?
            AND json_extract(detail, '$.agentPacket.source.generation')=?
            AND json_extract(detail, '$.agentPacket.target.guildId')=?
            AND (json_extract(detail, '$.agentPacket.target.channelId')=? OR json_extract(detail, '$.agentPacket.target.channelId')=?)
            AND json_extract(detail, '$.agentPacket.target.provider')=?
            AND json_extract(detail, '$.agentPacket.target.nativeId')=?
            AND json_extract(detail, '$.agentPacket.target.generation')=?
          LIMIT 1`).get(
            'sent', 'unknown', agent.replyTo,
            agent.target.guildId, agent.target.channelId, agent.target.provider, agent.target.nativeId, agent.target.generation,
            agent.source.guildId, agent.source.channelId, agent.sourceParentChannelId ?? null, agent.source.provider, agent.source.nativeId, agent.source.generation
          );
      if (agent && !enrollment && !legacyCorrelatedResult) {
        this.receipt(null, 'intake-rejected', {
          discordId: event.id, channelId: authorityChannelId,
          reason: 'agent-child-route-required', ready
        });
        return this.reject('agent-child-route-required');
      }
      if (this.failNextIntakeFlag) {
        this.failNextIntakeFlag = false;
        throw new Error('injected intake transaction failure');
      }
      const agentPresentation = agent?.kind === 'request' && currentPeerDestination(this, agent.source)
        ? AGENT_PRESENTATIONS.ATTACHMENT
        : null;
      const timestamp = now();
      this.db.prepare(`INSERT INTO messages(discord_id, guild_id, channel_id, delivery_channel_id, author_id, content, attachments, provider, native_id, workspace, endpoint, conductor_id, repo_key, generation, state, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        event.id, event.guildId, authorityChannelId, event.channelId, event.authorId, event.content, JSON.stringify(attachments), binding.provider, binding.nativeId,
        binding.workspace, binding.endpoint, binding.conductorId, binding.repoKey, binding.generation, MESSAGE_STATES.ACCEPTED, timestamp, timestamp
      );
      if (enrollment) this.noteThreadMessage(enrollment.threadId, event.id, true);
      else if (!operatorTownHall) {
        const watermark = this.getIntakeWatermark(authorityChannelId);
        if (!watermark?.last_accepted_id || compareDiscordIds(watermark.last_accepted_id, event.id) < 0) {
          this.db.prepare('UPDATE intake_watermarks SET last_accepted_id=?, updated_at=? WHERE channel_id=?')
            .run(event.id, timestamp, authorityChannelId);
        }
      }
      if (agent) this.receipt(event.id, 'agent-message', {
        packet: agent, authorId: event.authorId, routingVersion: AGENT_ROUTING_VERSION,
        ...(agentPresentation ? { agentPresentation } : {}),
        ...(townHall ? { townHallChild: townHallCustody(townHall) } : {})
      });
      if (notice) {
        this.receipt(event.id, WATCHER_NOTICE_RECEIPTS.PROVENANCE, {
          journal: WATCHER_NOTICE_JOURNAL, packet: notice, authorId: event.authorId,
          authority: WATCHER_NOTICE_AUTHORITY.NOTICE_ONLY
        });
        this.receipt(event.id, WATCHER_NOTICE_RECEIPTS.PUBLICATION, {
          journal: WATCHER_NOTICE_JOURNAL, packet: notice, authorId: event.authorId,
          noticeId: notice.id, armKey: notice.armKey, triggerKey: notice.triggerKey,
          channelId: authorityChannelId, deliveryChannelId: event.channelId,
          provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation,
          source: WATCHER_NOTICE_PUBLICATION_SOURCE
        });
      }
      this.receipt(event.id, 'accepted', {
        channelId: authorityChannelId,
        ...(enrollment ? { deliveryChannelId: event.channelId } : {}),
        conductorId: binding.conductorId, generation: binding.generation,
        ...(!event.isBot && !agent && !notice ? { ...acceptedReplyContext(event), ...acceptedForwarded(forwarded) } : {}),
        ...(voiceMessage ? { voiceMessage: { ...voiceMessage, deadlineAt: Date.now() + this.speechEngine.timeLimitSecs * 1000 } } : {}),
        ...(townHallSource ? { operatorTownHall: townHallSource } : {}),
        readiness: ready && (!enrollment || enrollment.state === THREAD_STATES.READY) ? 'ready' : 'pending'
      });
      if (!ready || (enrollment && enrollment.state !== THREAD_STATES.READY)) {
        this.receipt(event.id, 'intake-held-not-ready', {
          channelId: authorityChannelId,
          ...(enrollment ? { deliveryChannelId: event.channelId } : {})
        });
      }
      if (townHallReplay) endTownHallHold(this, townHallReplay, TOWN_HALL_HOLD_END.DELIVERED);
      return { accepted: true, message: this.getMessage(event.id) };
    });
  }
  };
}

function townHallCustody(child) {
  return {
    journalKey: child.journalKey, broadcastId: child.broadcastId, scope: child.scope,
    planFingerprint: child.planFingerprint, roomMessageId: child.roomMessageId
  };
}

// Reply context is persisted only for a plain human ordinary message. The
// accepted-receipt detail carries the serialized string, or the property is
// omitted entirely (no null/empty placeholder) when there is no valid context.
function acceptedReplyContext(event) {
  const serialized = serializeReplyContext(event?.replyContext);
  return serialized === null ? {} : { replyContext: serialized };
}

function acceptedForwarded(forwarded) {
  const serialized = serializeForwardedMessage(forwarded);
  return serialized === null ? {} : { forwarded: serialized };
}

module.exports = { createMessageIntakeHandlers };
