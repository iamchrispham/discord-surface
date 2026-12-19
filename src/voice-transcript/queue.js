'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Routes } = require('discord.js');
const { MESSAGE_STATES } = require('../state');
const { scheduleTimeout } = require('../scheduled-callback');
const { caughtText } = require('../discord/recovery-fetch');
const { withRequestSignal } = require('../discord/rate-limit-wait');
const { voiceMessageFromRawMessage } = require('../voice-message');
const { VOICE_RESULTS } = require('./types');
const { pendingVoiceMessages, recordVoiceTranscript } = require('./store');
const { downloadVoiceAudio } = require('./download');
const { transcribeFile } = require('./run');

const CHECK_RETRY_MS = 60_000;
const SAVE_TRIES = 3;
const SAVE_RETRY_MS = 2000;
const OUT_OF_TIME = Symbol('voice transcription deadline');
// Node runs a setTimeout longer than this after 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;
const errorText = error => caughtText(error).slice(0, 200);

// A stored audio link is signed and expires, so a recording taken in before this Gateway started is read again by id.
// The REST client's own rate-limit wait takes no signal, so the job stops waiting at its signal and the transport refuses the
// request that wait would make next.
async function readAudioAgain(rest, job, signal) {
  signal.throwIfAborted();
  let stop;
  const stopped = new Promise((_, reject) => { stop = () => reject(signal.reason); });
  signal.addEventListener('abort', stop, { once: true });
  let raw;
  try {
    raw = await Promise.race([withRequestSignal(signal, () => rest.get(Routes.channelMessage(job.deliveryChannelId, job.id))), stopped]);
  } finally { signal.removeEventListener('abort', stop); }
  const attachment = raw?.id === job.id && voiceMessageFromRawMessage(raw) ? raw.attachments[0] : null;
  if (!attachment) throw new Error('Discord did not return the voice message again');
  return { url: attachment.url, size: attachment.size };
}

// One recording at a time for the whole Gateway, in arrival order: a turn ends once its programs have, and the quote waits
// outside it. Each message's absolute deadline covers its wait, the read, the download and both programs, and a stop ends
// the job with no result, so the message stays waiting. A text is saved only once the first try of every part of its quote
// has ended, so the quote comes before the hand-over, and a session's earlier accepted message holds its later ones.
function createVoiceTranscriber({ state, rest, controllers, track, stopping, watching, canPost, quote, onResult,
  logger = () => {} }) {
  const queued = new Map();
  // A result whose save failed, with its retry timer, or with none once the tries are spent and a text waits for a check.
  const saving = new Map();
  const running = new Set();
  let stopped = false;
  let active = null;
  let firstCheck = true;
  let wake = null;
  let wakeAt = Infinity;
  const clearWake = () => { clearTimeout(wake); wake = null; wakeAt = Infinity; };
  // Intake and the timer below start work only while the acknowledgment watch, whose pass also checks, is running and
  // a quote can be posted, so a transcript they start is quoted before its hand-over.
  const nudge = () => { if (watching() && canPost() && !stopping()) check(); };

  // A note waiting its turn ends by its own deadline even when nothing else calls check.
  function wakeBy(at) {
    if (at === null || at >= wakeAt || stopping()) return;
    clearWake();
    wakeAt = at;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, at - Date.now()));
    wake = scheduleTimeout('voice queue deadline check', () => { clearWake(); nudge(); }, delay, logger);
    wake.unref?.();
  }

  // A save that fails, as when another process holds the store past its busy wait, is tried again a few times while
  // the next check leaves the note alone. After the last try a text waits here and each check tries it once more, so a
  // note whose text was made in time never ends out of time while the Gateway runs. Any other result is dropped, and the
  // next check finds the note with no result.
  function finish(job, result, tries = 1) {
    let saved = false;
    try { saved = recordVoiceTranscript(state, job.id, result, MESSAGE_STATES.ACCEPTED); }
    catch (error) {
      logger(`Voice message ${job.id} result was not saved: ${errorText(error)}`);
      if (!stopped && !stopping() && (tries < SAVE_TRIES || result.result === VOICE_RESULTS.TEXT)) {
        const retry = tries < SAVE_TRIES
          ? scheduleTimeout('voice result save retry', () => finish(job, result, tries + 1), SAVE_RETRY_MS, logger) : null;
        retry?.unref?.();
        saving.set(job.id, { job, result, retry });
        if (!retry) wakeBy(Date.now() + CHECK_RETRY_MS);
        return;
      }
    }
    saving.delete(job.id);
    if (saved) onResult(job);
  }

  async function run(job, endTurn) {
    const controller = new AbortController();
    controllers.add(controller);
    let folder = null;
    let result = null;
    let reachDeadline;
    const deadline = new Promise(resolve => { reachDeadline = resolve; });
    // At the deadline a job with no result yet is out of time, saved then, though it ends only once its program has
    // exited. A job holding a text stops waiting for its quote's first try and saves the text. One a stop ended saves nothing.
    const timer = scheduleTimeout('voice transcription deadline', () => {
      reachDeadline();
      if (result || controller.signal.aborted) return;
      controller.abort(OUT_OF_TIME);
      finish(job, { result: VOICE_RESULTS.OUT_OF_TIME });
    }, Math.max(0, job.deadlineAt - Date.now()), logger);
    try {
      if (!state.speechEngine) throw new Error('no speech engine is set up');
      const audio = job.taken ? await readAudioAgain(rest(), job, controller.signal) : job.audio;
      controller.signal.throwIfAborted();
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-voice-'));
      await downloadVoiceAudio(audio, path.join(folder, 'voice.ogg'), { signal: controller.signal });
      result = await transcribeFile(state.speechEngine, folder, controller.signal);
    } catch (error) {
      result = { result: VOICE_RESULTS.FAILED, cause: errorText(error) };
    } finally {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
      endTurn();
    }
    try {
      if (!controller.signal.aborted && result.result === VOICE_RESULTS.TEXT) await Promise.race([quote(job, result.text), deadline]);
    } catch (error) {
      logger(`Voice message ${job.id} quote was not started: ${errorText(error)}`);
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
    if (!controller.signal.aborted) finish(job, result);
  }

  function pump() {
    if (active || stopping()) return;
    const [job] = queued.values();
    if (!job) return;
    queued.delete(job.id);
    // A note that waited past its deadline ends out of time without a read, as a check would end it.
    if (Date.now() >= job.deadlineAt) {
      finish(job, { result: VOICE_RESULTS.OUT_OF_TIME });
      return pump();
    }
    active = job;
    running.add(job.id);
    const endTurn = () => {
      if (active !== job) return;
      active = null;
      pump();
    };
    const work = run(job, endTurn).catch(error => logger(`Voice message ${job.id} transcription failed: ${errorText(error)}`))
      .finally(() => {
        running.delete(job.id);
        endTurn();
      });
    track(work);
  }

  // Returns when the next check is due: the earliest deadline of a recording still waiting its turn.
  function check(now = Date.now()) {
    const due = nextDue(now);
    wakeBy(due);
    return due;
  }

  function nextDue(now) {
    if (!stopped) for (const { job, result, retry } of [...saving.values()]) if (!retry) finish(job, result, SAVE_TRIES);
    let pending;
    try { pending = pendingVoiceMessages(state, MESSAGE_STATES.ACCEPTED); }
    catch (error) {
      logger(`Voice message check failed: ${errorText(error)}`);
      return now + CHECK_RETRY_MS;
    }
    for (const message of pending) {
      if (!queued.has(message.id) && !running.has(message.id) && !saving.has(message.id)) {
        queued.set(message.id, { ...message, taken: firstCheck });
      }
    }
    firstCheck = false;
    let next = Infinity;
    for (const job of [...queued.values()]) {
      if (now < job.deadlineAt) next = Math.min(next, job.deadlineAt);
      else {
        queued.delete(job.id);
        finish(job, { result: VOICE_RESULTS.OUT_OF_TIME });
      }
    }
    if ([...saving.values()].some(({ retry }) => !retry)) next = Math.min(next, now + CHECK_RETRY_MS);
    pump();
    return Number.isFinite(next) ? next : null;
  }

  // A retry timer outlives the stop, and once the stop returns this queue reads the Gateway as running again.
  function stop() {
    stopped = true;
    clearWake();
    for (const { retry } of saving.values()) clearTimeout(retry);
  }

  return { check, nudge, stop };
}

module.exports = { createVoiceTranscriber };
