'use strict';

const { printedCommand } = require('../cli/printed-command');

function createReadinessHandlers({ parseJson, THREAD_STATES, MESSAGE_STATES, RECOVERY_LIMITS }) {
  function getReadiness(unreadable) {
    const { listMissingTranscripts } = require('./missing-transcripts');
    const { globalRefusalPause, listThreadRefusals, nextRefusalTry, REFUSAL_RETURN_DEADLINE_LIMIT } =
      require('../../dist/state/thread-enrollment/refusals');
    const { townHallHoldStatus } = require('../../dist/state/town-hall-journal/held-children');
    const { refusedMessageStatus } = require('./thread-enrollment/refused-messages');
    const config = this.getConfig();
    const bindings = this.listBindings(unreadable);
    const messageCounts = this.countMessagesByState();
    const missingTranscripts = listMissingTranscripts(this, bindings, MESSAGE_STATES.SUBMITTED, unreadable);
    const watermarks = this.listIntakeWatermarks();
    const threadEnrollments = this.listThreadEnrollments();
    const now = Date.now();
    const heldTownHallChildren = townHallHoldStatus(this, now, key => unreadable?.push({ read: 'town hall hold', key }));
    const keptRefusedMessages = refusedMessageStatus(this);
    const refusals = this.refusalTick ? listThreadRefusals(this, { enrollments: threadEnrollments, bindings }) : [];
    const tick = refusals.length ? this.refusalTick() : 0;
    const globalPause = refusals.length ? globalRefusalPause(this, now, tick) : -Infinity;
    const refusedThreads = refusals.map(record => {
      const exhausted = record.pendingReturn && record.returnDeadlineAttempts >= REFUSAL_RETURN_DEADLINE_LIMIT;
      return {
        threadId: record.threadId, reason: record.reason, refusedAt: new Date(record.refusedAt).toISOString(),
        attempts: record.attempts, nextTryAt: exhausted ? null :
          new Date(Math.max(globalPause, nextRefusalTry(record, now, false, tick))).toISOString(),
        recoverCommand: printedCommand(`recover --intake-channel-id ${record.threadId}`),
        ...(record.pendingReturn ? { returnDeadlineAttempts: record.returnDeadlineAttempts, returnRetriesExhausted: exhausted } : {})
      };
    });
    const topicCustody = this.listTopicPublications(null, unreadable);
    const topicPublications = new Map();
    const topicRows = [...this.listReceiptsOfKind('topic-publication', unreadable), ...this.listReceiptsOfKind('topic-publication-reconciled', unreadable)]
      .sort((left, right) => left.id - right.id);
    for (const row of topicRows) {
      const detail = parseJson(row.detail, {});
      if (detail.channelId) topicPublications.set(detail.channelId, { ...detail, recordedAt: row.created_at });
    }
    const watermarkGap = watermarks.find(row => row.state === 'gap' || row.state === 'unavailable');
    const watermarkPending = watermarks.some(row => row.state === 'pending');
    const activeThreadGap = threadEnrollments.find(row => row.active && [THREAD_STATES.GAP, THREAD_STATES.UNAVAILABLE].includes(row.state));
    const activeThreadPending = threadEnrollments.some(row => row.active && row.state === THREAD_STATES.PENDING);
    let connectionBackfill = watermarks.length ? 'bounded-by-discord-watermark' : 'pending';
    if (watermarkPending || activeThreadPending) connectionBackfill = 'pending';
    if (activeThreadGap) connectionBackfill = activeThreadGap.state === THREAD_STATES.GAP ? 'unrecoverable-gap' : 'unavailable';
    if (watermarkGap) connectionBackfill = watermarkGap.state === 'gap' ? 'unrecoverable-gap' : 'unavailable';
    const countIn = states => states.reduce((sum, state) => sum + (messageCounts[state] ?? 0), 0);
    return {
      configured: Boolean(config.operatorId && config.guildId && config.secretFile),
      activeBindings: bindings.filter(binding => binding.active).length,
      inactiveBindings: bindings.filter(binding => !binding.active).length,
      pending: countIn([MESSAGE_STATES.ACCEPTED, MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.REPLY_READY]),
      uncertain: countIn([MESSAGE_STATES.UNCERTAIN]),
      unknownDelivery: countIn([MESSAGE_STATES.REPLY_FAILED, MESSAGE_STATES.REPLY_UNKNOWN]),
      execution: bindings.some(binding => binding.active) ? 'unverified-live' : 'unavailable',
      limits: {
        permission: 'unverified-live',
        nativeApproval: 'unverified-live',
        quota: 'unverified-live',
        billing: 'unverified-live',
        connectionBackfill,
        recovery: RECOVERY_LIMITS
      },
      intakeWatermarks: watermarks.map(row => ({ channelId: row.channel_id, lastSeenId: row.last_seen_id, recoveredThroughId: row.recovered_through_id, state: row.state, gapFrom: row.gap_from, gapTo: row.gap_to, detail: row.detail })),
      threadEnrollments,
      ...(missingTranscripts.length ? { missingTranscripts } : {}),
      ...(refusedThreads?.length ? { refusedThreads } : {}),
      keptRefusedMessages,
      ...(heldTownHallChildren.length ? { heldTownHallChildren } : {}),
      legacyTopicPublications: [...topicPublications.values()],
      legacyTopicPublicationCustody: topicCustody
    };
  }
  return { getReadiness };
}

module.exports = { createReadinessHandlers };
