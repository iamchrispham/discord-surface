'use strict';

const {
  DELETED_ANSWER_FAILURE_PREFIX, FIRST_ANSWER_NOTICE_PREFIX, FIRST_ANSWER_NOTICE_STATE, decisionAnswerWindowEnded,
  FIRST_ANSWER_NOTICE_TRIES, UNRECORDED_ANSWER_NOTICE_DELAY_MS, isReadableFirstAnswerNotice
} = require('../../../dist/state/decision/deleted-answer-failures');
const {
  ENDING_ANSWER_NOTICE_PREFIX, ENDING_ANSWER_NOTICE_STATE, ENDING_ANSWER_NOTICE_TRIES, isReadableEndingAnswerNotice
} = require('../../../dist/state/decision/ended-answer-notice');
const { DECISION_ANSWER_EXPIRY_REASON } = require('../../../dist/state/decision/ended-answer-notice');
const { recordedAnswerIds, recordedQuestionAnswers } = require('../../../dist/state/decision/journal-reads');
const { GLOBAL_WAIT_KEY, WAIT_PREFIX } = require('../notice-retries');

const ANSWER_NOTICE_KIND = Object.freeze({ FIRST: 'unrecorded', ENDING: 'ended' });
const noticeKey = (kind, id) => `${kind}:${id}`;
const registeredReaders = new WeakSet();

function nextAnswerNoticeTry(state, now, available, checkHeldAt, activeKeys) {
  const { db } = state;
  if (!registeredReaders.has(db)) {
    db.function('first_answer_notice_readable', { deterministic: true, directOnly: true },
      (id, now, failure, hasPrevious, previous) => Number(!decisionAnswerWindowEnded(id, now) &&
        isReadableFirstAnswerNotice(failure, Boolean(hasPrevious), previous)));
    db.function('ending_answer_notice_readable', { deterministic: true, directOnly: true },
      (id, ending) => Number(isReadableEndingAnswerNotice(id, ending)));
    registeredReaders.add(db);
  }
  const rows = db.prepare(`
    WITH first_notices AS (
      SELECT substr(f.key, :failureOffset) AS id,
        CASE WHEN json_valid(f.value) THEN f.value END AS failure,
        CASE WHEN json_valid(n.value) THEN n.value END AS previous,
        n.key AS previousKey
      FROM meta f LEFT JOIN meta n ON n.key = :firstPrefix || substr(f.key, :failureOffset)
      WHERE f.key GLOB :failurePattern
        AND NOT EXISTS (SELECT 1 FROM meta e WHERE e.key = :endingPrefix || substr(f.key, :failureOffset))
    ), ending_notices AS (
      SELECT substr(key, :endingOffset) AS id, CASE WHEN json_valid(value) THEN value END AS ending
      FROM meta WHERE key GLOB :endingPattern
    ), notice_candidates AS (
      SELECT :firstKind AS kind, f.id, failure AS detail, b.readiness = 'ready' AS ready,
        MAX(json_extract(failure, '$.firstFailedAt') + :firstDelay,
          COALESCE(json_extract(previous, '$.retryAt'), 0),
          COALESCE(json_extract(previous, '$.attemptedAt') + 1, 0)) AS ownDue
      FROM first_notices f JOIN bindings b ON b.channel_id = json_extract(failure, '$.parentChannelId')
        AND b.active = 1 AND json_extract(failure, '$.binding.active') = 1
        AND b.channel_id = json_extract(failure, '$.binding.channelId')
        AND b.guild_id = json_extract(failure, '$.binding.guildId')
        AND b.provider = json_extract(failure, '$.binding.provider')
        AND b.native_id = json_extract(failure, '$.binding.nativeId')
        AND b.generation = json_extract(failure, '$.binding.generation')
        AND nullif(b.session_root, '') IS nullif(json_extract(failure, '$.binding.sessionRoot'), '')
        AND nullif(b.conductor_id, '') IS nullif(json_extract(failure, '$.binding.conductorId'), '')
        AND nullif(b.repo_key, '') IS nullif(json_extract(failure, '$.binding.repoKey'), '')
      WHERE json_type(failure, '$.firstFailedAt') IN ('integer', 'real')
        AND (previousKey IS NULL OR (json_extract(previous, '$.state') = :firstRetrying
          AND json_extract(previous, '$.tries') BETWEEN 0 AND :firstMax - 1
          AND json_type(previous, '$.attemptedAt') IN ('integer', 'real')))
        AND first_answer_notice_readable(f.id, :now, failure, previousKey IS NOT NULL, previous)
      UNION ALL
      SELECT :endingKind, id, ending, 1, COALESCE(json_extract(ending, '$.retryAt'), 0)
      FROM ending_notices
      WHERE json_extract(ending, '$.notice') IN (:endingPending, :endingRetrying)
        AND json_extract(ending, '$.tries') BETWEEN 0 AND :endingMax - 1
        AND ending_answer_notice_readable(id, ending)
    ), candidates AS MATERIALIZED (
      SELECT * FROM notice_candidates c
      WHERE NOT EXISTS (SELECT 1 FROM json_each(:activeKeys) WHERE value = c.kind || ':' || c.id)
    ), ${recordedQuestionAnswers('SELECT DISTINCT id FROM candidates')},
    scheduled AS MATERIALIZED (
      SELECT c.kind, c.id, c.detail, c.ready, MAX(c.ownDue,
        COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = :globalWait), 0),
        COALESCE((SELECT CAST(value AS INTEGER) FROM meta
          WHERE key = :waitPrefix || json_extract(c.detail, '$.parentChannelId')), 0)) AS due
      FROM candidates c
      WHERE c.id NOT IN (${recordedAnswerIds})
    )
    SELECT kind, id, detail, due, NULL AS nextFuture FROM scheduled WHERE :available AND ready AND due <= :now
    UNION ALL
    SELECT NULL, NULL, NULL, MIN(CASE WHEN NOT :available OR NOT ready THEN :checkHeldAt ELSE due END),
      MIN(CASE WHEN NOT :available OR NOT ready THEN :checkHeldAt WHEN due > :now THEN due END)
      FROM scheduled HAVING count(*) > 0`).all({
    failureOffset: DELETED_ANSWER_FAILURE_PREFIX.length + 1,
    failurePattern: DELETED_ANSWER_FAILURE_PREFIX + '*',
    firstPrefix: FIRST_ANSWER_NOTICE_PREFIX,
    endingPrefix: ENDING_ANSWER_NOTICE_PREFIX,
    endingOffset: ENDING_ANSWER_NOTICE_PREFIX.length + 1,
    endingPattern: ENDING_ANSWER_NOTICE_PREFIX + '*',
    firstKind: ANSWER_NOTICE_KIND.FIRST,
    firstDelay: UNRECORDED_ANSWER_NOTICE_DELAY_MS,
    firstRetrying: FIRST_ANSWER_NOTICE_STATE.RETRYING,
    firstMax: FIRST_ANSWER_NOTICE_TRIES,
    endingKind: ANSWER_NOTICE_KIND.ENDING,
    endingPending: ENDING_ANSWER_NOTICE_STATE.PENDING,
    endingRetrying: ENDING_ANSWER_NOTICE_STATE.RETRYING,
    endingMax: ENDING_ANSWER_NOTICE_TRIES,
    globalWait: GLOBAL_WAIT_KEY,
    waitPrefix: WAIT_PREFIX,
    activeKeys: JSON.stringify(activeKeys),
    available: Number(available), now, checkHeldAt
  });
  if (!rows.length) return { dueAt: Infinity, nextFutureAt: Infinity, targets: [], owed: false };
  const { due, nextFuture } = rows.pop();
  return {
    dueAt: due ?? Infinity,
    nextFutureAt: nextFuture ?? Infinity,
    owed: true,
    targets: rows.map(({ id, kind, detail }) => {
      const { threadId, parentChannelId, guildId, binding, threadDeletedAt, reason } = JSON.parse(detail);
      return { kind, interactionId: id, threadId, parentChannelId, guildId: guildId ?? binding?.guildId, binding,
        ...(kind === ANSWER_NOTICE_KIND.ENDING && reason === DECISION_ANSWER_EXPIRY_REASON ? { reason } : {}),
        ...(threadDeletedAt === null ? { threadDeletedAt } : {}) };
    })
  };
}

module.exports = { ANSWER_NOTICE_KIND, nextAnswerNoticeTry, noticeKey };
