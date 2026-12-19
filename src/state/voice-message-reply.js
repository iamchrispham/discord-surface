'use strict';

const { discordNonce } = require('../state');
const { VOICE_MESSAGE_INTAKE_REASON, VOICE_NO_TRANSCRIPT } = require('../voice-message');
const { VOICE_RESULTS, VOICE_TRANSCRIPT_RECEIPT } = require('../voice-transcript/types');
const { INTAKE_REJECTED } = require('./intake-rejection');

// Five tries a minute apart inside ten minutes of the refusal, the pickup overdue reply's bounds.
const VOICE_REPLY_WINDOW_MS = 10 * 60_000;
const VOICE_REPLY_TRIES = 5;
const VOICE_REPLY_RECEIPTS = Object.freeze({
  TOWN_HALL: 'voice-message-town-hall',
  ATTEMPT: 'voice-message-reply-attempt',
  OUTCOME: 'voice-message-reply-outcome'
});
// Only these outcomes prove the reply was not posted, so only they allow another try.
const NOT_POSTED_OUTCOMES = Object.freeze(['not_sent', 'rejected', 'rate_limited']);

function detailOf(row) {
  try { return JSON.parse(row.detail); } catch { return null; }
}

// Voice refusals, intake's and Town Hall's, and final transcription results, saved after the cursor and inside the window,
// with the newest receipt id as the next cursor. The first read, with no cursor, is the only one that scans the whole table.
function readVoiceRefusals(state, after, now = Date.now()) {
  const latest = Number(state.db.prepare('SELECT MAX(id) AS latest FROM receipts').get().latest ?? 0);
  const refusals = state.db.prepare(`SELECT detail, created_at FROM receipts WHERE id>? AND id<=? AND kind IN (?, ?, ?)
    AND json_valid(detail) AND (kind<>? OR json_extract(detail, '$.reason')=?) AND created_at>? ORDER BY id`)
    .all(after ?? 0, latest, INTAKE_REJECTED, VOICE_REPLY_RECEIPTS.TOWN_HALL, VOICE_TRANSCRIPT_RECEIPT, INTAKE_REJECTED,
      VOICE_MESSAGE_INTAKE_REASON, new Date(now - VOICE_REPLY_WINDOW_MS).toISOString())
    .map(row => ({ ...detailOf(row), refusedAt: Date.parse(row.created_at) }))
    .filter(refusal => typeof refusal.discordId === 'string' && typeof refusal.channelId === 'string');
  return { latest, refusals };
}

function replyReceipts(state, discordId) {
  return state.db.prepare(`SELECT id, kind, detail, created_at FROM receipts WHERE kind IN (?, ?) AND json_valid(detail)
    AND json_extract(detail, '$.discordId')=? ORDER BY id`).all(VOICE_REPLY_RECEIPTS.ATTEMPT, VOICE_REPLY_RECEIPTS.OUTCOME, discordId);
}

function notPosted(receipt) {
  return receipt.kind === VOICE_REPLY_RECEIPTS.OUTCOME && NOT_POSTED_OUTCOMES.includes(detailOf(receipt)?.outcome);
}

const posted = receipt => receipt.kind === VOICE_REPLY_RECEIPTS.OUTCOME && detailOf(receipt)?.outcome === 'sent';

const attempted = receipt => receipt.kind === VOICE_REPLY_RECEIPTS.ATTEMPT;

// A quote's attempts carry its number of parts. Once a quote with a part posted stops short of its last part, because the
// note ended with no text or a later part ran out of tries, a plain line counts only the receipts after the quote's, with
// nonces after the quote's. After a whole quote, or one with nothing posted, nothing changes. Only confirmed refusals run a
// later part out of tries: a try still pending or with an unknown outcome may have posted, so it ends the quote with no line.
function plainAfterQuote(replies, refusal) {
  const last = replies.findLastIndex(receipt => attempted(receipt) && Number.isInteger(detailOf(receipt)?.parts));
  if (last < 0) return null;
  const end = replies[last + 1]?.kind === VOICE_REPLY_RECEIPTS.OUTCOME ? last + 2 : last + 1;
  const quote = replies.slice(0, end);
  const sent = quote.filter(posted).length;
  const { parts } = detailOf(replies[last]);
  const rest = refusal.result === VOICE_RESULTS.TEXT;
  if (sent === 0 || sent >= parts) return null;
  if (rest && (!notPosted(quote.at(-1)) || quote.filter(notPosted).length < VOICE_REPLY_TRIES)) return null;
  return { own: replies.slice(end), offset: parts, rest };
}

// Town Hall is not an intake channel, so its voice message gets its own record with the facts intake keeps. Town Hall
// transcribes nothing, which the reply says when a speech engine is set up.
function recordTownHallVoiceMessage(state, { id, channelId, voiceMessage }) {
  state.receipt(null, VOICE_REPLY_RECEIPTS.TOWN_HALL, { discordId: id, channelId, townHall: true,
    voiceMessage: state.speechEngine ? { ...voiceMessage, noTranscript: VOICE_NO_TRANSCRIPT.TOWN_HALL } : voiceMessage });
}

// The reply is about the note, not a session: any active binding of its channel may post it, and Town Hall while it stays
// the configured Town Hall channel.
function voiceReplyOwed(state, refusal) {
  if (refusal.townHall === true) return state.getConfig()?.townHallChannelId === refusal.channelId;
  return Boolean(state.getBinding(refusal.channelId)?.active);
}

// The earlier tries are read in the transaction that saves the attempt, and the attempt is saved before any post. A reply
// in several parts posts them in order, one nonce each, and five failed tries end it.
function beginVoiceMessageReply(state, refusal, { now = Date.now(), retryGapMs, parts = 1 }) {
  return state.transaction(() => {
    if (now - refusal.refusedAt >= VOICE_REPLY_WINDOW_MS || !voiceReplyOwed(state, refusal)) return { started: false };
    const all = replyReceipts(state, refusal.discordId);
    const plain = plainAfterQuote(all, refusal);
    const { own: replies, offset, rest } = plain ?? { own: all, offset: 0, rest: false };
    const previous = replies.at(-1);
    const part = replies.filter(posted).length;
    if (part >= (plain ? 1 : parts) || (previous && !notPosted(previous) && !posted(previous))) return { started: false };
    if (replies.filter(attempted).length - part >= VOICE_REPLY_TRIES) return { started: false };
    const retryAt = previous && notPosted(previous) ? Date.parse(previous.created_at) + retryGapMs : now;
    if (now < retryAt) return { started: false, dueAt: retryAt };
    const nonce = discordNonce(`voice-message:${refusal.discordId}${part + offset ? `:${part + offset}` : ''}`);
    state.receipt(null, VOICE_REPLY_RECEIPTS.ATTEMPT, {
      discordId: refusal.discordId, channelId: refusal.channelId,
      ...(refusal.deliveryChannelId ? { deliveryChannelId: refusal.deliveryChannelId } : {}), nonce, ...(part ? { part } : {}),
      ...(refusal.result === VOICE_RESULTS.TEXT && !plain ? { parts } : {})
    });
    const attemptId = Number(state.db.prepare('SELECT last_insert_rowid() AS id').get().id);
    return { started: true, attemptId, nonce, part, ...(rest ? { rest } : {}) };
  });
}

function recordVoiceMessageReplyOutcome(state, discordId, attemptId, outcome, detail = {}) {
  return state.transaction(() => {
    if (Number(replyReceipts(state, discordId).at(-1)?.id) !== attemptId) return false;
    state.receipt(null, VOICE_REPLY_RECEIPTS.OUTCOME, { ...detail, discordId, attemptId, outcome });
    return true;
  });
}

module.exports = {
  VOICE_REPLY_RECEIPTS, beginVoiceMessageReply, readVoiceRefusals, recordTownHallVoiceMessage, recordVoiceMessageReplyOutcome,
  voiceReplyOwed
};
