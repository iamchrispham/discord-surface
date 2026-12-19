'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: waitFor } = require('node:timers/promises');
const { normalizeAttachments } = require('../attachments');
const { isForwardedMessage } = require('../forwarded-message');
const { scheduleTimeout } = require('../scheduled-callback');
const { TOWN_HALL_POSITION_KEY } = require('../state/configuration');
const { noticeWait } = require('../state/notice-retries');
const { rateLimitWaitEnd, storeRateLimitWait } = require('../state/transport-receipts');
const { holdAtHeaders } = require('./transport-receipts');
const { discordIdAt } = require('./thread-enrollment');
const { caughtField, classifyDiscordRecoveryResponse } = require('./recovery-fetch');
const { fetchNoticePage } = require('./notice-history');
const { withRequestSignal } = require('./rate-limit-wait');
const { readMessageForWork } = require('../state/unreadable-message');
const { voiceMessageRecord } = require('../voice-message');
const { recordTownHallVoiceMessage } = require('../state/voice-message-reply');
const { OPERATOR_TOWN_HALL_PREFIX, OPERATOR_TOWN_HALL_ORIGINAL_PREFIX: RECORD_PREFIX, OPERATOR_TOWN_HALL_POST_PREFIX,
  listTownHallMeta, readTownHallMeta, writeTownHallMeta } =
  require('../../dist/state/town-hall-journal/held-children');

const HOUR_MS = 60 * 60 * 1000;
const NONCE_PREFIX = OPERATOR_TOWN_HALL_PREFIX + 'nonce:';
const MESSAGE_LIMIT = 2000;
const ORIGINAL_LIMIT = 10000;
const HISTORY_JOB = 'operator town hall history';
const ORIGINAL_REFUSAL = Object.freeze({
  FORWARDED: 'This message was forwarded. Send the text and attachments in a new message.',
  EDITED: 'This message was edited. Send the revision in a new message.',
  ATTACHMENT: 'An attachment could not be read. Attach it again in a new message.',
  TOO_LONG: `This message is too long. Send up to ${ORIGINAL_LIMIT.toLocaleString('en-US')} characters in a new message.`,
  EMPTY: 'This message has no text or attachments to deliver. Send them in a new message.'
});
const STAGE = Object.freeze({
  PLANNED: 'planned',
  SENDING: 'sending',
  POSTED: 'posted',
  ADMITTED: 'admitted',
  NOT_READY: 'not ready',
  REFUSED: 'channel refused the post',
  NOT_SENT: 'post could not be sent',
  RATE_LIMITED: 'Discord rate limit exceeded the delivery window',
  EXPIRED: 'delivery window expired',
  UNKNOWN: 'outcome unknown',
  RETIRED: 'town hall changed',
  SENT: 'sent'
});
const PENDING = new Set([STAGE.PLANNED, STAGE.SENDING, STAGE.POSTED]);
const SNOWFLAKE = /^\d{1,20}$/;

function read(state, key) {
  const row = readTownHallMeta(state, key);
  return row ? JSON.parse(row.value) : null;
}

function write(state, key, value) {
  writeTownHallMeta(state, key, value, readTownHallMeta(state, key)?.value);
}

function nonce(id, destination) {
  return createHash('sha256').update(`operator-town-hall:${id}:${destination}`).digest('hex').slice(0, 25);
}

function position(state, config = state.getConfig()) {
  if (!config.townHallChannelId) return null;
  const saved = read(state, TOWN_HALL_POSITION_KEY);
  return saved?.channelId === config.townHallChannelId && saved.guildId === config.guildId &&
    saved.operatorId === config.operatorId ? saved : null;
}

function originalInput(message, active, eventToInput) {
  if (!SNOWFLAKE.test(message?.id ?? '') || message.channelId !== active.channelId || message.guildId !== active.guildId ||
      message.author?.id !== active.operatorId || message.author.bot || message.webhookId != null ||
      message.channel?.isThread?.() ||
      (message.type != null && message.type !== 0 && message.type !== 19)) return null;
  const createdAt = Number((BigInt(message.id) >> 22n) + 1420070400000n);
  if (createdAt < active.startedAt) return null;
  const original = { id: message.id, authorId: message.author.id, guildId: message.guildId, channelId: message.channelId, createdAt };
  if (isForwardedMessage(message)) {
    return { ...original, refusal: ORIGINAL_REFUSAL.FORWARDED };
  }
  if (message.editedTimestamp != null) return { ...original, refusal: ORIGINAL_REFUSAL.EDITED };
  const content = message.content;
  if (typeof content === 'string' && content.length > ORIGINAL_LIMIT) return { ...original, refusal: ORIGINAL_REFUSAL.TOO_LONG };
  let event;
  let attachments;
  try {
    event = eventToInput(message);
    attachments = normalizeAttachments(event.attachments);
  } catch { return { ...original, refusal: ORIGINAL_REFUSAL.ATTACHMENT }; }
  const voiceMessage = voiceMessageRecord(event, attachments);
  if (voiceMessage) return { ...original, voiceMessage };
  if (typeof content !== 'string' || (!content && !attachments.length)) return { ...original, refusal: ORIGINAL_REFUSAL.EMPTY };
  return { ...original, content, attachments };
}

function reserve(state, input, activation, now, readyBinding, deferReadiness) {
  return state.transaction(() => {
    if (position(state)?.activation !== activation) return null;
    const key = RECORD_PREFIX + input.id;
    if (read(state, key)) return key;
    const expired = now - input.createdAt >= HOUR_MS;
    const recipients = expired || input.refusal ? [] : state.listBindings()
      .filter(binding => binding.active && binding.conductorId && binding.guildId === input.guildId)
      .map(binding => ({
        channelId: binding.channelId, guildId: binding.guildId, provider: binding.provider, nativeId: binding.nativeId,
        conductorId: binding.conductorId, generation: binding.generation, repoKey: binding.repoKey,
        sessionRoot: binding.sessionRoot, active: true,
        nonce: nonce(input.id, binding.channelId),
        stage: deferReadiness || binding.readiness === readyBinding ? STAGE.PLANNED : STAGE.NOT_READY
      }));
    write(state, key, {
      ...input, activation, expired, recipients,
      reply: { channelId: input.channelId, nonce: nonce(input.id, 'reply'), stage: STAGE.PLANNED }
    });
    return key;
  });
}

function operatorTownHallSource(state, event, expectedBinding) {
  const receipt = read(state, OPERATOR_TOWN_HALL_POST_PREFIX + event.id);
  if (!receipt || receipt.index === null || receipt.channelId !== event.channelId || receipt.guildId !== event.guildId) return null;
  const record = read(state, receipt.key);
  const copy = record?.recipients[receipt.index];
  if (copy?.stage !== STAGE.POSTED || copy.messageId !== event.id ||
      copy.nativeId !== expectedBinding?.nativeId || copy.generation !== expectedBinding?.generation ||
      record.authorId !== event.authorId || position(state)?.activation !== record.activation) return null;
  return { channelId: record.channelId, messageId: record.id };
}

function copyText(record) {
  const header = `From Town Hall <#${record.channelId}> · https://discord.com/channels/${record.guildId}/${record.channelId}/${record.id}\n\n`;
  const limit = MESSAGE_LIMIT - header.length;
  if (record.content.length <= limit) return header + (record.content || '(attachments only)');
  return header + record.content.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function report(record, cachedChannel) {
  if (record.expired) return { content: 'Not delivered. This Town Hall message is at least one hour old.' };
  if (record.refusal) return { content: `Not delivered. ${record.refusal}` };
  const admitted = record.recipients.filter(copy => copy.stage === STAGE.ADMITTED);
  const missed = record.recipients.filter(copy => copy.stage !== STAGE.ADMITTED);
  const count = `Delivered to ${admitted.length} of ${record.recipients.length} conductors' inboxes.`;
  const lines = label => [
    count,
    ...(admitted.length ? [`Delivered: ${admitted.map(label).join(', ')}`] : []),
    ...(missed.length ? ['Not delivered:', ...missed.map(copy => `- ${label(copy)}: ${copy.stage}`)] : [])
  ];
  const content = lines(copy => `<#${copy.channelId}>`).join('\n');
  if (content.length <= MESSAGE_LIMIT) return { content };
  const label = copy => {
    const name = (cachedChannel(copy.channelId)?.name || copy.conductorId).replace(/[\r\n[\]\\]/g, ' ');
    return `[${name}](https://discord.com/channels/${record.guildId}/${copy.channelId})`;
  };
  return { content: `${count} See the attached delivery report.`,
    fileAttachments: [{ filename: 'town-hall-delivery.md', bytes: Buffer.from(lines(label).join('\n')) }] };
}

function createOperatorTownHall(gateway, { eventToInput, sendDiscordMessage, waitForRecoveryOperation, readyBinding }) {
  const { state } = gateway;
  const jobs = new Map();
  const pendingCopies = new Set();
  let postQueue = Promise.resolve();
  let wakeTimer;
  let wakeAt = Infinity;
  let historyJob;
  let unreadActivation;

  function trackCopies(key, record) {
    if (record.recipients.some(copy => PENDING.has(copy.stage))) pendingCopies.add(key);
    else pendingCopies.delete(key);
    if (!pendingCopies.size) clearWake();
  }

  function reserveRecord(input, activation) {
    // A message Town Hall already has a record of is finished the way that record says, voice message or not.
    if (input.voiceMessage && !read(state, RECORD_PREFIX + input.id)) {
      recordTownHallVoiceMessage(state, input);
      return null;
    }
    const key = reserve(state, input, activation, Date.now(), readyBinding, !gateway.canSendDeliveryNotice());
    if (key) trackCopies(key, read(state, key));
    return key;
  }

  function clearWake() {
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
    wakeAt = Infinity;
  }

  function holdsDispatch(message) {
    if (!pendingCopies.size || !SNOWFLAKE.test(message.id ?? '')) return false;
    const orderId = BigInt(message.operatorTownHall?.messageId || message.id);
    const destination = message.deliveryChannelId || message.channelId;
    const activation = position(state)?.activation;
    if (unreadActivation && unreadActivation === activation) return false;
    const now = Date.now();
    let deadline = Infinity;
    for (const key of pendingCopies) {
      const record = read(state, key);
      const expires = record.createdAt + HOUR_MS;
      if (record.activation !== activation || expires <= now || BigInt(record.id) >= orderId) continue;
      const copy = record.recipients.find(copy => copy.channelId === destination && copy.generation === message.generation);
      if (!copy || !PENDING.has(copy.stage) || !gateway.isCurrentBinding(copy)) continue;
      if (copy.stage === STAGE.POSTED && copy.messageId && state.getMessageRowId(copy.messageId)) continue;
      deadline = Math.min(deadline, expires);
    }
    if (deadline === Infinity) return false;
    if (deadline < wakeAt) {
      clearWake();
      wakeAt = deadline;
      wakeTimer = scheduleTimeout('operator Town Hall order deadline', () => {
        clearWake();
        gateway.consumer.recheckOwnerHolds();
      }, deadline - now, gateway.logger);
      wakeTimer.unref();
    }
    return true;
  }

  function change(key, index, stage, update, limit = null) {
    const record = state.transaction(() => {
      const record = read(state, key);
      const attempt = index === null ? record.reply : record.recipients[index];
      if (limit) storeRateLimitWait(state, limit.global ? { global: true } : { notice: attempt.channelId }, limit);
      const receipt = { key, index, guildId: record.guildId, channelId: attempt.channelId, botId: update.botId ?? attempt.botId };
      if (update.messageId) write(state, OPERATOR_TOWN_HALL_POST_PREFIX + update.messageId, receipt);
      if (attempt.stage !== stage) return false;
      Object.assign(attempt, update);
      if (update.stage === STAGE.SENDING) write(state, NONCE_PREFIX + attempt.nonce, receipt);
      write(state, key, record);
      return record;
    });
    if (record) trackCopies(key, record);
    return Boolean(record);
  }

  function observeEcho(message) {
    if (!message?.author?.bot || message.author.id !== gateway.client.user?.id || message.webhookId != null ||
        !SNOWFLAKE.test(message.id ?? '')) return false;
    const receipt = read(state, OPERATOR_TOWN_HALL_POST_PREFIX + message.id) ??
      (message.nonce == null ? null : read(state, NONCE_PREFIX + String(message.nonce)));
    if (!receipt || receipt.botId !== message.author.id || receipt.guildId !== message.guildId ||
        receipt.channelId !== message.channelId) return false;
    confirmPost(receipt.key, receipt.index, message.id, { echo: true });
    return true;
  }

  function confirmPost(key, index, id, { echo = false } = {}) {
    const update = { stage: index === null ? STAGE.SENT : STAGE.POSTED, messageId: id };
    const confirmed = change(key, index, STAGE.SENDING, update);
    if (!confirmed && echo && index !== null) {
      const record = read(state, key);
      const copy = record.recipients[index];
      if (copy.stage === STAGE.UNKNOWN && (!copy.messageId || copy.messageId === id) &&
          gateway.isCurrentBinding(copy) && position(state)?.activation === record.activation) {
        change(key, index, STAGE.UNKNOWN, update);
      }
    }
    if (index !== null && gateway.canSendDeliveryNotice()) {
      const record = read(state, key);
      const copy = record.recipients[index];
      if (copy.stage === STAGE.POSTED && copy.messageId === id && unreadActivation !== record.activation) {
        project(key, index, record, copy);
      }
    }
  }

  async function findPost(record, attempt, signal) {
    const deadline = Date.now() + gateway.recoveryTimeoutMs;
    const channel = await waitForRecoveryOperation(
      waitSignal => withRequestSignal(waitSignal, () => gateway.client.channels.fetch(attempt.channelId, { force: true })), signal, deadline);
    if (channel?.id !== attempt.channelId || channel.guildId !== record.guildId) return null;
    let before;
    for (let i = 0; i < gateway.historyMaxPages; i++) {
      const page = gateway.historyMessages(await waitForRecoveryOperation(waitSignal =>
        fetchNoticePage(gateway, channel, { limit: gateway.historyPageLimit, ...(before ? { before } : {}) }, waitSignal), signal, deadline));
      const ids = page.map(message => message.id);
      if (ids.some(id => !SNOWFLAKE.test(id ?? '') || (before && BigInt(id) >= BigInt(before)))) return null;
      const found = page.find(message => {
        const channelId = message.channelId ?? message.channel_id;
        const guildId = message.guildId ?? message.guild_id;
        return message.author?.id === attempt.botId && (message.webhookId ?? message.webhook_id) == null &&
          (channelId == null || channelId === attempt.channelId) && (guildId == null || guildId === record.guildId) &&
          message.nonce != null && String(message.nonce) === attempt.nonce;
      });
      if (found) return found.id;
      if (page.length < gateway.historyPageLimit) return null;
      before = ids.reduce((lowest, id) => BigInt(id) < BigInt(lowest) ? id : lowest);
      if (BigInt(before) < BigInt(discordIdAt(attempt.startedAt))) return null;
    }
    return null;
  }

  async function attemptPost(key, index, record, attempt, payload, signal, waited) {
    if (signal.aborted || position(state)?.activation !== record.activation) return 0;
    const botId = gateway.client.user?.id;
    if (!botId) return 0;
    const deadline = record.createdAt + HOUR_MS;
    const now = Date.now();
    const retryAt = Math.max(attempt.retryAt ?? 0, noticeWait(state, attempt.channelId));
    const firstExpiryAnswer = index === null && record.expired && attempt.startedAt == null;
    if (!firstExpiryAnswer && ((retryAt > now && retryAt >= deadline) || (waited && now >= deadline))) {
      change(key, index, STAGE.PLANNED, { stage: STAGE.RATE_LIMITED });
      return 0;
    }
    if (index !== null && (now >= deadline || !readyRecipient(attempt))) {
      change(key, index, STAGE.PLANNED, { stage: now >= deadline ? STAGE.EXPIRED : STAGE.NOT_READY });
      return 0;
    }
    if (retryAt > now) return retryAt;
    const body = payload();
    if (!change(key, index, STAGE.PLANNED, { stage: STAGE.SENDING, botId, startedAt: now })) return 0;
    let result;
    try {
      result = await sendDiscordMessage({
        token: gateway.discordToken, fetchImpl: gateway.interactionFetch, signal,
        timeoutMs: index === null ? gateway.recoveryTimeoutMs : Math.min(gateway.recoveryTimeoutMs, deadline - now),
        channelId: attempt.channelId, nonce: attempt.nonce, ...body,
        onRateLimit: (error, response) => holdAtHeaders(state, [{ notice: attempt.channelId }], error, response?.headers)
      });
    } catch (error) {
      const { rateLimit } = classifyDiscordRecoveryResponse(error);
      if (rateLimit) {
        const limit = { retryAfterMs: rateLimit.retryAfterMs, at: caughtField(error, 'rateLimitedAt') ?? Date.now(),
          global: rateLimit.global || caughtField(error, 'globalRateLimit') === true };
        const dueAt = rateLimitWaitEnd(limit);
        const stage = dueAt >= deadline ? STAGE.RATE_LIMITED : STAGE.PLANNED;
        const saved = change(key, index, STAGE.SENDING, { stage }, limit);
        return saved && stage === STAGE.PLANNED ? dueAt : 0;
      }
      if (caughtField(error, 'outcome') === 'not_sent') {
        const status = caughtField(error, 'status');
        let stage = STAGE.NOT_SENT;
        if ([400, 401, 403, 404].includes(status)) stage = STAGE.REFUSED;
        else if (signal.aborted) stage = STAGE.PLANNED;
        change(key, index, STAGE.SENDING, { stage });
      }
    }
    if (result && SNOWFLAKE.test(result.id ?? '')) confirmPost(key, index, result.id);
    return 0;
  }

  async function postPlanned(key, index, record, attempt, payload, signal) {
    let waited = attempt.retryAt != null;
    while (!signal.aborted) {
      const request = postQueue.then(() => attemptPost(key, index, record, attempt, payload, signal, waited));
      postQueue = request.catch(() => {});
      const dueAt = await request;
      if (!dueAt) return;
      waited = true;
      const delay = Math.min(dueAt - Date.now(), 2_147_483_647);
      if (delay <= 0) continue;
      try { await waitFor(delay, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }

  async function publish(key, index, record, attempt, payload, signal) {
    if (attempt.stage === STAGE.PLANNED) await postPlanned(key, index, record, attempt, payload, signal);
    if (signal.aborted || position(state)?.activation !== record.activation) return;
    const current = read(state, key);
    const pending = index === null ? current.reply : current.recipients[index];
    if (pending.stage !== STAGE.SENDING) return;
    let id;
    try { id = await findPost(record, pending, signal); }
    catch { if (signal.aborted) return; }
    if (signal.aborted) return;
    if (id) confirmPost(key, index, id);
    else change(key, index, STAGE.SENDING, { stage: STAGE.UNKNOWN });
  }

  function readyRecipient(copy) {
    return gateway.isCurrentBinding(copy) && state.getBinding(copy.channelId).readiness === readyBinding;
  }

  function deliver(message) {
    const controller = new AbortController();
    gateway.controllers.add(controller);
    const work = Promise.resolve().then(() => {
      if (!gateway.canSendDeliveryNotice()) return;
      return gateway.consumer.handleStoredMessage(message, controller.signal, { continueUntilFinal: true });
    }).catch(error => gateway.recoveryHandoff.retry(`town hall delivery ${message.id}`,
      () => gateway.reconcilePending(undefined, { readyOnly: true, messageIds: [message.id], channelIds: [message.channelId] }), error))
      .finally(() => {
        gateway.controllers.delete(controller);
        gateway.inFlight.delete(work);
      });
    gateway.inFlight.add(work);
  }

  function project(key, index, record, copy) {
    if (position(state)?.activation !== record.activation) {
      change(key, index, STAGE.POSTED, { stage: STAGE.RETIRED });
      return;
    }
    const id = copy.messageId;
    const { message: previous, setAside } = readMessageForWork(state, id, { logger: gateway.logger });
    if (setAside) {
      change(key, index, STAGE.POSTED, { stage: STAGE.UNKNOWN });
      return;
    }
    if (previous?.operatorTownHall?.messageId === record.id && previous.channelId === copy.channelId) {
      change(key, index, STAGE.POSTED, { stage: STAGE.ADMITTED });
      deliver(previous);
      return;
    }
    if (!readyRecipient(copy)) {
      change(key, index, STAGE.POSTED, { stage: STAGE.NOT_READY });
      return;
    }
    const result = state.acceptDiscordMessage({
      id, channelId: copy.channelId, guildId: record.guildId, authorId: record.authorId,
      isBot: false, content: record.content, attachments: record.attachments
    }, { ready: true, expectedBinding: copy, operatorTownHall: true });
    change(key, index, STAGE.POSTED, { stage: result.accepted ? STAGE.ADMITTED : STAGE.NOT_READY });
    if (result.accepted) deliver(result.message);
  }

  async function drainCopy(key, index, record, copy, signal) {
    if (signal.aborted || !PENDING.has(copy.stage)) return;
    if (position(state)?.activation !== record.activation) {
      change(key, index, copy.stage, { stage: STAGE.RETIRED });
      return;
    }
    if (copy.stage !== STAGE.POSTED) await publish(key, index, record, copy, () => ({ content: copyText(record) }), signal);
    if (signal.aborted) return;
    const saved = read(state, key).recipients[index];
    if (saved.stage === STAGE.POSTED) project(key, index, record, saved);
  }

  async function drainRecord(key, signal) {
    const record = read(state, key);
    if (!record) return;
    const copies = await Promise.allSettled(record.recipients.map((copy, index) => drainCopy(key, index, record, copy, signal)));
    const failed = copies.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    if (signal.aborted) return;
    const current = read(state, key);
    if (!PENDING.has(current.reply.stage) || current.recipients.some(copy => PENDING.has(copy.stage))) return;
    if (position(state)?.activation !== record.activation) {
      change(key, null, current.reply.stage, { stage: STAGE.RETIRED });
      return;
    }
    await publish(key, null, current, current.reply, () => ({
      ...report(read(state, key), id => gateway.client.channels.cache?.get(id)),
      messageReference: { type: 0, message_id: record.id, channel_id: record.channelId, guild_id: record.guildId,
        fail_if_not_exists: true }
    }), signal);
  }

  function run(key) {
    if (!gateway.canSendDeliveryNotice()) return;
    if (unreadActivation && unreadActivation === position(state)?.activation) return;
    const existing = jobs.get(key);
    if (existing) return existing.controller.signal.aborted ? existing.work.then(() => run(key), () => run(key)) : existing.work;
    const controller = new AbortController();
    const work = Promise.resolve().then(() => drainRecord(key, controller.signal)).finally(() => {
      jobs.delete(key);
      gateway.inFlight.delete(work);
    });
    jobs.set(key, { controller, work });
    gateway.inFlight.add(work);
    return work;
  }

  function queue(key) {
    run(key)?.catch(error => gateway.recoveryHandoff.retry(key, () => run(key), error));
  }

  function checkpoint(active, updates) {
    return state.transaction(() => {
      const saved = position(state);
      if (saved?.activation !== active.activation) return false;
      write(state, TOWN_HALL_POSITION_KEY, { ...saved, ...updates });
      return true;
    });
  }

  async function scanHistory(active, channel, signal, deadline) {
    const floor = BigInt(active.after ?? (BigInt(discordIdAt(active.startedAt)) - 1n));
    let before = active.scan?.before;
    let through = active.scan?.through ?? active.after;
    let remaining = gateway.historyMaxMessages;
    for (let i = 0; i < gateway.historyMaxPages && remaining > 0; i++) {
      const limit = Math.min(gateway.historyPageLimit, remaining);
      const response = await waitForRecoveryOperation(waitSignal =>
        fetchNoticePage(gateway, channel, { limit, ...(before ? { before } : {}) }, waitSignal, { useClientHistory: true }), signal, deadline);
      if (signal.aborted || position(state)?.activation !== active.activation) return false;
      if (typeof response?.values !== 'function') throw new Error('Town Hall history was unavailable');
      const page = gateway.historyMessages(response);
      if (page.length > limit || page.some(message => !SNOWFLAKE.test(message?.id ?? '') ||
          (before && BigInt(message.id) >= BigInt(before)))) throw new Error('Town Hall history did not advance');
      page.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
      const newest = page.at(-1)?.id;
      if (newest && (!through || BigInt(newest) > BigInt(through))) through = newest;
      for (const raw of page) {
        const event = { ...raw, guildId: raw.guildId ?? channel.guildId, channelId: raw.channelId ?? channel.id, channel };
        if (observeEcho(event) || BigInt(raw.id) <= floor) continue;
        const input = originalInput(event, active, eventToInput);
        if (input) reserveRecord(input, active.activation);
      }
      before = page[0]?.id;
      if (page.length < limit || BigInt(before) <= floor) {
        const after = through && BigInt(through) > floor ? through : active.after;
        return checkpoint(active, { after, scan: null });
      }
      if (!checkpoint(active, { scan: { before, through } })) return false;
      remaining -= page.length;
    }
    return false;
  }

  async function readHistory(active, signal) {
    const deadline = Date.now() + gateway.recoveryTimeoutMs;
    const channel = await waitForRecoveryOperation(
      waitSignal => withRequestSignal(waitSignal, () => gateway.client.channels.fetch(active.channelId, { force: true })), signal, deadline);
    if (channel?.id !== active.channelId || channel.guildId !== active.guildId || channel.isThread?.()) {
      throw new Error('configured Town Hall channel could not be read');
    }
    // A saved backward cursor covers an earlier snapshot. Read the head again after finishing it.
    let resuming = Boolean(active.scan);
    const { activation } = active;
    do {
      const complete = await scanHistory(active, channel, signal, deadline);
      active = position(state);
      if (signal.aborted || active?.activation !== activation) return;
      if (complete && !resuming) {
        unreadActivation = undefined;
        if (gateway.canSendDeliveryNotice()) resumeRecords();
        return;
      }
      if (complete) resuming = false;
    } while (Date.now() < deadline);
    throw new Error('Town Hall history recovery deadline exceeded');
  }

  function resumeRecords() {
    for (const { key, value } of listTownHallMeta(state, RECORD_PREFIX)) {
      if (pendingCopies.has(key) || PENDING.has(JSON.parse(value).reply.stage)) queue(key);
    }
  }

  function retryHistory() {
    if (gateway.canSendDeliveryNotice()) return recover();
  }

  function resume(config) {
    try {
      const active = position(state, config ?? state.getConfig?.() ?? {});
      if (!active) return;
      if (active.activation === unreadActivation) gateway.recoveryHandoff.retry(HISTORY_JOB, retryHistory);
      else resumeRecords();
    } catch (error) {
      gateway.recoveryHandoff.retry(HISTORY_JOB, retryHistory, error);
    }
  }

  function recover(config) {
    if (gateway.stopping) return;
    if (historyJob) {
      if (!historyJob.controller.signal.aborted) return historyJob.work;
      const { connectionEpoch } = gateway;
      return historyJob.work.then(() => {
        if (!gateway.stopping && connectionEpoch === gateway.connectionEpoch) return recover(config);
      });
    }
    let active;
    try {
      active = position(state, config ?? state.getConfig?.() ?? {});
      if (active) {
        unreadActivation = active.activation;
        for (const { key, value } of listTownHallMeta(state, RECORD_PREFIX)) trackCopies(key, JSON.parse(value));
      }
    }
    catch (error) {
      gateway.recoveryHandoff.retry(HISTORY_JOB, retryHistory, error);
      return;
    }
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    const work = Promise.resolve().then(() => {
      if (!signal.aborted) return readHistory(active, signal);
    }).catch(error => {
      if (!signal.aborted) gateway.recoveryHandoff.retry(HISTORY_JOB, retryHistory, error);
    }).finally(() => {
      historyJob = null;
      gateway.inFlight.delete(work);
    });
    historyJob = { controller, work };
    gateway.inFlight.add(work);
    return work;
  }

  function accept(message) {
    if (observeEcho(message)) return true;
    const active = position(state, state.getConfig?.() || {});
    if (!active || message?.channelId !== active.channelId) return false;
    if (message.channel?.isThread?.() && state.getThreadEnrollment(message.channelId)?.active) return false;
    const input = originalInput(message, active, eventToInput);
    if (input && gateway.readyConnection === gateway.connectionEpoch) {
      const key = reserveRecord(input, active.activation);
      if (key) queue(key);
    }
    return true;
  }

  function pause() {
    clearWake();
    historyJob?.controller.abort();
    for (const job of jobs.values()) job.controller.abort();
  }

  return { accept, holdsDispatch, observeEcho, pause, recover, resume };
}

module.exports = { createOperatorTownHall, operatorTownHallSource };
