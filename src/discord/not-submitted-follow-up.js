'use strict';

const { MESSAGE_STATES, PROVIDERS } = require('../state');
const { printedCommand } = require('../cli/printed-command');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { caughtError, caughtReader, discordRateLimit } = require('./recovery-fetch');
const { classifyTransportReceiptError, rateLimitFields } = require('./transport-receipts');
const { guardListener } = require('../scheduled-callback');
const { createNoticeRetrySchedule } = require('./notice-retry-schedule');
const { deletedDecisionThread } = require('../state/decision-failure-notice');
const { FAILED_NOTICE_TRIES } = require('../state/notice-retries');
const { TranscriptSearchTimeout } = require('../../dist/native/transcript-search');

const NOTICE_REASON_LIMIT = 300;
const SQLITE_BUSY = 5;
const SQLITE_PRIMARY_CODE_MASK = 0xff;
// Only these providers' not-submitted attempts get the notice and the timer. A provider is added once both texts are true
// for it: a Claude session that is not listening is demoted and waits for its listener, which neither text says.
const FOLLOW_UP_PROVIDERS = Object.freeze([PROVIDERS.CODEX]);
// The failure text says only that the message was not delivered and will not be tried again, which holds for every provider.
const FAILURE_NOTICE_PROVIDERS = Object.freeze([PROVIDERS.CODEX, PROVIDERS.CLAUDE]);

function reasonText(error) {
  try {
    return String(caughtError(error).message || 'unknown error').slice(0, NOTICE_REASON_LIMIT).replace(/[\s.]+$/, '');
  } catch {
    return 'an error that cannot be printed';
  }
}

// Copy that stays true however the later attempts end and names no cause beyond the error itself.
function notSubmittedNoticeText(error, retrying) {
  const reason = reasonText(error);
  return retrying
    ? `A delivery attempt for this message got no answer: ${reason}. The Gateway will retry it on its own.`
    : `A delivery attempt for this message did not go through: ${reason}. It will be tried again when the Gateway restarts or its connection recovers.`;
}

function dispatchFailedNoticeText(error) {
  return `This message was not delivered: ${reasonText(error)}. It will not be tried again. Send it again to retry.`;
}

// A button answer stays on record when it is not delivered, so its reply says so instead of asking for it again.
function decisionFailedNoticeText(decision, error, provider) {
  const text = `Your answer "${decision.answer}" is recorded, but the session did not receive it: ${reasonText(error)}. ` +
    'It will not be sent again, and you do not need to click or type it again: the session can read the recorded answer.';
  return provider === PROVIDERS.CLAUDE
    ? `${text} If the session's listener is older than the Gateway, relaunch the session on the current release so later answers reach it.`
    : text;
}

// A read that throws falls back to the row the outcome's own transition wrote, and the timer re-reads before it delivers.
function notSubmittedRow(state, messageId, outcome) {
  try {
    return state.getMessage(messageId);
  } catch {
    return outcome.message;
  }
}

function uncertainNoticeText(messageId) {
  return 'This message may or may not have reached the session. Later messages wait while this delivery holds the session.\n' +
    `\`${printedCommand(`recover --message-id ${messageId} --resolution submitted`)}\` if the session shows it received the message.\n` +
    `\`${printedCommand(`recover --message-id ${messageId} --resolution not_submitted`)}\` to resend only if you can confirm it never reached the session. ` +
    'A wrong choice can deliver it twice.\n' +
    `\`${printedCommand(`recover --message-id ${messageId} --resolution hold_released`)}\` to let later messages through while this delivery stays uncertain.\n` +
    `Check \`${printedCommand(`status --message-id ${messageId}`)}\` for the current state.`;
}

function createNotSubmittedFollowUp({
  state, recoveryHandoff, send, readNoticeHistory, deliver, stopping, canSendNotice, track, logger = () => {}
}) {
  // One entry per message with a timed retry queued. A refusal on any path marks it, so the retry stands down, and a
  // later attempt with no answer starts a fresh entry. Memory only, as the queued retry is.
  const queuedRetries = new Map();
  const retryKey = messageId => `not-submitted ${messageId}`;
  // A lasting launch failure repeats until someone fixes it, so such a message waits for a trigger to release it.
  const lastingFailures = new Set();

  // Held only while the row is still accepted: a mark an unreported exit left is dropped here. An unreadable row stays held.
  function heldAfterLaunchFailure(messageId) {
    if (!lastingFailures.has(messageId)) return false;
    let current;
    try {
      current = state.getMessage(messageId);
    } catch {
      return true;
    }
    if (current?.state === MESSAGE_STATES.ACCEPTED) return true;
    lastingFailures.delete(messageId);
    return false;
  }
  const noticesInFlight = new Set();
  const destinationWork = new Map();
  const loggedUnreadableNoticeIds = new Set();
  const schedule = createNoticeRetrySchedule({ drain: drainNotices, logger, available: canSendNotice });

  function readNoticeRows(read) {
    const unreadable = [];
    let loaded = false;
    try {
      const messages = read(unreadable);
      loaded = true;
      return messages;
    } finally {
      if (!loaded) schedule.retryRead();
      for (const { messageId, error } of unreadable) {
        if (loggedUnreadableNoticeIds.has(messageId)) continue;
        loggedUnreadableNoticeIds.add(messageId);
        logger(`Could not read delivery notice for ${messageId}: ${error}`);
      }
    }
  }

  const readFailureNotices = scope => readNoticeRows(unreadable => state.listOwedFailureNotices(scope, unreadable));
  const readUncertainNotices = () => readNoticeRows(unreadable => state.listOwedUncertainNotices(unreadable));

  function drainNotices() {
    const cleaned = guardListener('delivery notice retry cleanup', () => {
      state.closeSettledNoticeRetries();
      return true;
    }, logger)();
    if (!cleaned) schedule.retryRead();
    const failed = guardListener('delivery notice retry failure read', readFailureNotices, logger)();
    for (const message of failed ?? []) {
      const attempted = guardListener(`delivery notice retry failure ${message.id}`, () => {
        resendFailureNotice(message);
        return true;
      }, logger)();
      if (!attempted) schedule.retryRead();
    }
    const uncertain = guardListener('delivery notice retry uncertain read', readUncertainNotices, logger)();
    for (const message of uncertain ?? []) {
      const attempted = guardListener(`delivery notice retry uncertain ${message.id}`, () => {
        noteUncertain(message);
        return true;
      }, logger)();
      if (!attempted) schedule.retryRead();
    }
  }

  function sendNotice(message, outcome, { failed = false, uncertain = false, decision = null, parentOnly = false } = {}) {
    const durable = failed || uncertain;
    if (durable && !schedule.available()) return;
    const retrying = outcome.noAnswer === true;
    let attempt = { retrying };
    if (failed) attempt = { failed, ...(parentOnly ? { parentOnly } : {}) };
    let noticeKey;
    let destination;
    let historyAttempt;
    try {
      if (uncertain) {
        const [hold] = state.listUncertainHolds(message.id, true);
        if (!hold) return;
        attempt = { uncertain, holdId: hold.holdId };
        if (hold.attemptId !== undefined && hold.noticeAttempts < FAILED_NOTICE_TRIES) {
          historyAttempt = { ...attempt, attemptId: hold.attemptId };
        }
        noticeKey = `hold:${message.id}:${hold.holdId}`;
      } else if (failed) {
        noticeKey = `failed:${message.id}`;
      }
      if (noticesInFlight.has(noticeKey)) return;
      if (durable) {
        let target;
        if (failed && state.readFailureNoticeTarget) {
          try {
            target = state.readFailureNoticeTarget(message.id);
          } catch (error) {
            const sqliteCode = caughtReader(error)('errcode');
            if (typeof sqliteCode === 'number' && (sqliteCode & SQLITE_PRIMARY_CODE_MASK) === SQLITE_BUSY) throw error;
          }
        }
        const stored = target ? target.stored : state.getMessage(message.id);
        if (!stored) return;
        const parent = failed && deletedDecisionThread(state, stored, MESSAGE_STATES);
        if (parentOnly && !parent) return;
        destination = parent ? stored.channelId : stored.deliveryChannelId || stored.channelId;
        const attemptId = parent ? target?.parentAttemptId : target?.localAttemptId;
        if (attemptId != null) {
          historyAttempt = { failed, attemptId, ...(parent ? { parent: true } : {}) };
        }
        noticesInFlight.add(noticeKey);
      }
    } catch {
      if (durable) schedule.retryRead();
      return;
    }
    const run = async () => {
      let fallback = false;
      try {
        if (durable && !schedule.available()) return;
        if (historyAttempt && readNoticeHistory) {
          const content = uncertain ? uncertainNoticeText(message.id) : decision ?
            decisionFailedNoticeText(decision, outcome.error, message.provider) : dispatchFailedNoticeText(outcome.error);
          if (await readNoticeHistory(message.id, { ...historyAttempt, destination }, content,
            decision?.questionMessageId ?? message.id)) return;
          if (!schedule.available()) return;
        }
        const started = state.beginNotSubmittedNotice(message.id, durable ? { ...attempt, expectedDestination: destination } : attempt);
        if (started.reason === 'notice-destination-changed') schedule.arm(Date.now());
        if (started.dueAt && !started.started) schedule.arm(started.dueAt);
        if (!started.started) return;
        fallback = await postNotice(message, outcome, { started, failed, uncertain, decision, retrying, durable });
      } catch {
        if (durable) schedule.retryRead();
      } finally {
        noticesInFlight.delete(noticeKey);
      }
      if (fallback && !parentOnly && schedule.available()) {
        await sendNotice(message, outcome, { failed, decision, parentOnly: true });
      }
    };
    const previous = durable && destinationWork.get(destination);
    const work = previous ? previous.then(run) : run();
    if (durable) {
      destinationWork.set(destination, work);
      work.finally(() => {
        if (destinationWork.get(destination) === work) destinationWork.delete(destination);
      });
    }
    track(work);
    return work;
  }

  async function postNotice(message, outcome, { started, failed, uncertain, decision, retrying, durable }) {
    let kind = {};
    if (failed) kind = { failed, try: started.try, ...(started.parent ? { parent: true } : {}) };
    if (uncertain) kind = { uncertain, holdId: started.holdId, try: started.try };
    if (durable) Object.assign(kind, { attemptId: started.attemptId, destination: started.destination });
    let content = notSubmittedNoticeText(outcome.error, retrying);
    if (failed) content = decision ? decisionFailedNoticeText(decision, outcome.error, message.provider) : dispatchFailedNoticeText(outcome.error);
    if (uncertain) content = uncertainNoticeText(message.id);
    let sentToDiscord = false;
    let recorded;
    try {
      const sent = await send(message, {
        content,
        nonce: started.nonce,
        reaction: null,
        ...(failed && decision ? { decisionFailure: true, decisionParent: started.parent === true } : {}),
        ...(uncertain ? { uncertain: true, holdId: started.holdId } : {}),
        ...(durable ? { canSendNotice: schedule.available, wait: { notice: started.destination } } : {}),
        allowedMentions: { parse: [], repliedUser: false },
        // An answer's id is the click's, which is no message, so its reply goes under the question.
        reply: { messageReference: decision?.questionMessageId ?? message.id, failIfNotExists: false }
      });
      const noticeMessageId = sent?.id || sent?.messageId;
      sentToDiscord = Boolean(noticeMessageId);
      recorded = state.recordNotSubmittedNoticeOutcome(message.id, sentToDiscord ? 'sent' : 'unknown',
        { ...kind, ...(noticeMessageId ? { noticeMessageId } : { error: 'Discord did not return a notice message id' }) });
    } catch (error) {
      const read = caughtReader(error);
      const rateLimit = durable && discordRateLimit(error, read);
      const skipped = durable && read('noticeSkipped') === true;
      const status = rateLimit ? 'rate_limited' : classifyTransportReceiptError(error, read);
      const detail = reasonText(error).slice(0, 200);
      recorded = state.recordNotSubmittedNoticeOutcome(message.id, status, {
        ...kind, ...(rateLimit ? { rateLimit: { ...rateLimitFields(read), retryAfterMs: rateLimit.retryAfterMs },
          globalRateLimit: read('globalRateLimit') === true } : {}),
        ...(skipped ? { skipped, deferredUntil: read('noticeDeferredUntil') } : {}),
        ...(status === 'stale' ? { reason: detail } : {}),
        error: detail
      });
      if (skipped && !recorded?.dueAt) schedule.arm(Date.now());
    }
    if (recorded?.dueAt) schedule.arm(recorded.dueAt);
    return failed && decision && !started.parent && !sentToDiscord;
  }

  // The stored reason gives the same text as the first try, so with the same nonce a post that already landed shows once.
  function resendFailureNotice(message) {
    if (stopping() || !FAILURE_NOTICE_PROVIDERS.includes(message?.provider)) return;
    sendNotice(message, { error: new Error(message.error || 'unknown error') }, { failed: true, decision: message.decisionResult });
  }

  function noteUncertain(message) {
    lastingFailures.delete(message.id);
    if (stopping()) return;
    sendNotice(message, {}, { uncertain: true });
  }

  async function deliverHeld(messageId) {
    const held = state.getMessage(messageId);
    if (held?.state !== MESSAGE_STATES.ACCEPTED) return HANDOFF_NOT_RUN;
    const binding = state.currentMessageBinding(held);
    if (!binding.current || !binding.ready) return HANDOFF_NOT_RUN;
    const outcome = await deliver(held);
    // Any real dispatch of the message that again gets no answer, this one or work already in flight, queues this key
    // from its own outcome, so only a submission counts as recovered.
    return outcome?.status === 'submitted' ? outcome : HANDOFF_NOT_RUN;
  }

  // A thrown run keeps its entry for the requeued run, and an entry written since is not this run's to remove.
  async function retryHeld(messageId) {
    const queued = queuedRetries.get(messageId);
    const result = queued?.refused ? HANDOFF_NOT_RUN : await deliverHeld(messageId);
    if (queuedRetries.get(messageId) === queued) queuedRetries.delete(messageId);
    return result;
  }

  function noteNotSubmitted(message, outcome) {
    // Marked before any store read, so a read that throws cannot lose the refusal.
    const searchTimedOut = outcome.error instanceof TranscriptSearchTimeout;
    const lasting = outcome.appServerStartFailed === true;
    if (lasting) {
      lastingFailures.add(message.id);
      queuedRetries.delete(message.id);
      recoveryHandoff.cancel(retryKey(message.id));
    } else lastingFailures.delete(message.id);
    const queued = !searchTimedOut && outcome.noAnswer !== true && queuedRetries.get(message.id);
    if (queued) queued.refused = true;
    const held = notSubmittedRow(state, message.id, outcome);
    if (held && held.state !== MESSAGE_STATES.ACCEPTED) lastingFailures.delete(message.id);
    if (stopping()) return;
    if (held?.state === MESSAGE_STATES.DISPATCH_FAILED) {
      if (FAILURE_NOTICE_PROVIDERS.includes(held.provider)) sendNotice(message, outcome, { failed: true, decision: held.decisionResult });
      return;
    }
    if (held?.state !== MESSAGE_STATES.ACCEPTED || lasting) return;
    // A listener refusal below its limit is tried again on the timer, with no notice until it ends the message.
    if (searchTimedOut || outcome.retryRefusal === true) return queueRetry(message, outcome);
    if (!FOLLOW_UP_PROVIDERS.includes(held.provider)) return;
    sendNotice(message, outcome);
    if (outcome.noAnswer === true) queueRetry(message, outcome);
  }

  function queueRetry(message, outcome) {
    queuedRetries.set(message.id, { refused: false, refusalWait: outcome.retryRefusal === true });
    recoveryHandoff.retry(retryKey(message.id), () => retryHeld(message.id), outcome.error);
  }

  const waitingForRefusalRetry = messageId => queuedRetries.get(messageId)?.refusalWait === true &&
    recoveryHandoff.isPending(retryKey(messageId));

  return {
    heldAfterLaunchFailure, noteLaunched: messageId => lastingFailures.delete(messageId), noteNotSubmitted, noteUncertain, readFailureNotices, readUncertainNotices, resendFailureNotice, waitingForRefusalRetry, schedule,
    resetUnreadableNoticeLog: () => loggedUnreadableNoticeIds.clear()
  };
}

module.exports = { createNotSubmittedFollowUp, FAILURE_NOTICE_PROVIDERS, FOLLOW_UP_PROVIDERS, notSubmittedNoticeText, notSubmittedRow };
