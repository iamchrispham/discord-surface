'use strict';

const { scheduleTimeout } = require('../scheduled-callback');
const { printedCommand } = require('../cli/printed-command');
const { classifyDiscordRecoveryResponse, recoveryKind } = require('./recovery-fetch');
const { recoverThread } = require('./thread-enrollment');
const { createRefusedThreadRest, createRefusedThreadTransport } = require('./refused-thread-transport');
const { THREAD_STATES } = require('../state/thread-enrollment');
const { claimThreadRefusal, currentThreadRefusal, finishThreadRefusal, globalRefusalPause, hasThreadRefusals,
  isReturningRefusal, listThreadRefusals, nextRefusalTry, recordRefusedReturnDeadline, refusalTick,
  REFUSAL_MINUTE_MS, REFUSAL_RETURN_DEADLINE_LIMIT } =
  require('../../dist/state/thread-enrollment/refusals');

function createRefusedThreadRecovery(gateway, wait) {
  const { state } = gateway;
  const tick = () => state.refusalTick?.() ?? refusalTick();
  const nudged = new Map();
  let timer = null;
  let armedFor = Infinity;
  let running = null;
  let activeThread = null;
  let wakeRequested = false;
  let rest = null;
  let unsavedDeadline = null;
  let emptyVersion;
  const online = () => gateway.started && gateway.transportReady && !gateway.stopping;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    armedFor = Infinity;
  }

  function arm(at) {
    if (!online() || at >= armedFor) return;
    if (running) {
      wakeRequested = true;
      return;
    }
    clearTimer();
    armedFor = at;
    timer = scheduleTimeout('refused thread return', () => {
      clearTimer();
      if (!online() || (!unsavedDeadline && !hasThreadRefusals(state))) return;
      const controller = new AbortController();
      running = controller;
      wakeRequested = false;
      let next = Date.now() + REFUSAL_MINUTE_MS;
      const work = Promise.resolve().then(() => drain(controller.signal)).then(value => { next = value; }).finally(() => {
        running = null;
        gateway.inFlight.delete(work);
        arm(wakeRequested ? Date.now() : next);
      });
      gateway.inFlight.add(work);
      return work;
    }, Math.max(0, at - Date.now()), gateway.logger);
    timer.unref?.();
  }

  function transportChanged() {
    emptyVersion = undefined;
    if (online()) arm(Date.now());
    else {
      clearTimer();
      nudged.clear();
      running?.abort();
      rest?.clearHashSweeper();
      rest?.clearHandlerSweeper();
      rest = null;
    }
  }

  function discover(version) {
    if (!online() || running || timer !== null) return;
    if (unsavedDeadline) {
      arm(Date.now());
      return;
    }
    if (version !== undefined && version === emptyVersion) return;
    if (hasThreadRefusals(state)) arm(Date.now());
    else emptyVersion = version;
  }

  function saveDeadline() {
    if (!unsavedDeadline) return;
    const { threadId, id } = unsavedDeadline;
    const record = recordRefusedReturnDeadline(state, threadId, id);
    unsavedDeadline = null;
    if (!record) return;
    const tries = `${record.returnDeadlineAttempts}/${REFUSAL_RETURN_DEADLINE_LIMIT}`;
    if (record.returnDeadlineAttempts >= REFUSAL_RETURN_DEADLINE_LIMIT) {
      const command = printedCommand(`recover --intake-channel-id ${threadId}`);
      gateway.logger(`Refused thread ${threadId} return deadline (${tries}). Automatic retries ended. Run ${command}.`);
      return;
    }
    const now = Date.now();
    const elapsed = tick();
    const next = Math.max(nextRefusalTry(record, now, false, elapsed), globalRefusalPause(state, now, elapsed));
    gateway.logger(`Refused thread ${threadId} return deadline (${tries}). Next try at ${new Date(next).toISOString()}.`);
  }

  async function attempt(claim, parentSignal) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    let deadlineExpired = false;
    const expire = () => {
      if (controller.signal.aborted) return;
      deadlineExpired = true;
      stop();
    };
    parentSignal.addEventListener('abort', stop, { once: true });
    const { signal } = controller;
    const remaining = Math.max(0, claim.deadlineTick - tick());
    const deadline = Date.now() + remaining;
    const timer = scheduleTimeout('refused thread request deadline', expire, remaining, gateway.logger);
    timer.unref?.();
    const epoch = gateway.lifecycleEpoch;
    let invalid = false;
    let outcomeUnknown = false;
    let rateLimit;
    const owned = () => {
      const route = state.getMessageRoute(claim.enrollment.threadId);
      if (attemptState.reconciled) {
        return route?.enrollment?.state === THREAD_STATES.PENDING && isReturningRefusal(state, claim.enrollment.threadId, claim.id);
      }
      return Boolean(route?.enrollment && currentThreadRefusal(state, route.enrollment, route.binding)?.attemptId === claim.id);
    };
    const attemptState = {
      id: claim.id,
      ownsRefusal: owned,
      reconciled: claim.enrollment.state === THREAD_STATES.PENDING,
      recordError: (error, response) => {
        invalid ||= response.invalidRequest;
        if (response.rateLimit) {
          rateLimit = { ...response.rateLimit, previous: claim.previous, now: Date.now(),
            retryAfterMs: response.rateLimit.retryAfterMs ?? REFUSAL_MINUTE_MS };
        }
        outcomeUnknown ||= ['deadline', 'stopped'].includes(recoveryKind(error));
      }
    };
    let recovered = false;
    try {
      if (parentSignal.aborted || !remaining) return;
      rest ??= createRefusedThreadRest(gateway);
      Object.assign(attemptState, createRefusedThreadTransport(gateway, claim.binding, signal, () => {
        if (signal.aborted || tick() >= claim.deadlineTick || !online() || !gateway.isCurrentBinding(claim.binding) || (!attemptState.reconciled && !owned())) {
          throw Object.assign(new Error('Thread refusal attempt lost custody'), { recoveryKind: 'stale' });
        }
        if (invalid || globalRefusalPause(state, Date.now(), tick()) > Date.now()) throw new Error('Discord refusal postponed the thread request');
      }, rest, error => attemptState.recordError(error, classifyDiscordRecoveryResponse(error))));
      recovered = await recoverThread(gateway, claim.enrollment, signal, epoch,
        (operation, requestSignal, end) => wait(operation, requestSignal, end, expire), false, deadline, false, attemptState);
    } catch (error) {
      outcomeUnknown = true;
      throw error;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', stop);
      try {
        if (!recovered && attemptState.reconciled &&
            (deadlineExpired || (!parentSignal.aborted && tick() >= claim.deadlineTick))) {
          unsavedDeadline = { threadId: claim.enrollment.threadId, id: claim.id };
          saveDeadline();
        } else if (invalid || (!signal.aborted && !outcomeUnknown)) {
          finishThreadRefusal(state, claim.id, tick(), invalid, rateLimit);
        }
      } finally { controller.abort(); }
    }
    if (recovered && online() && !parentSignal.aborted) {
      const threadId = claim.enrollment.threadId;
      const channel = await attemptState.fetchChannel(threadId);
      await gateway.reconcilePending(undefined, {
        allowPaused: true, readyOnly: true, channelIds: [threadId],
        qualifiedThread: { channel, binding: claim.binding }
      });
    }
  }

  async function drain(signal) {
    let next = Date.now() + REFUSAL_MINUTE_MS;
    saveDeadline();
    const records = listThreadRefusals(state, { checkReceipts: false });
    if (!records.length) return Infinity;
    const currentIds = new Set(records.map(record => record.threadId));
    for (const id of nudged.keys()) if (!currentIds.has(id)) nudged.delete(id);
    const now = Date.now();
    const elapsed = tick();
    const due = record => nextRefusalTry(record, now, nudged.get(record.threadId) ?? false, elapsed);
    records.sort((a, b) => due(a) - due(b) || Number(a.lastTryTick !== null) - Number(b.lastTryTick !== null));
    for (const record of records) {
      if (!online() || signal.aborted) break;
      const { threadId } = record;
      if (due(record) > Date.now()) {
        next = Math.min(next, due(record));
        continue;
      }
      if (record.pendingReturn && gateway.recoveryPromise) continue;
      const claim = claimThreadRefusal(state, threadId, Date.now(), nudged.get(threadId) ?? false, gateway.recoveryTimeoutMs, tick());
      if (!claim) continue;
      if (!claim.id) {
        next = Math.min(next, claim.next);
        if (claim.limited) break;
        continue;
      }
      nudged.delete(threadId);
      activeThread = threadId;
      try { await attempt(claim, signal); }
      finally { activeThread = null; }
    }
    return next;
  }

  function nudge(threadId) {
    if (!online() || activeThread === threadId || nudged.has(threadId)) return;
    const route = state.getMessageRoute(threadId);
    if (!route?.enrollment || !currentThreadRefusal(state, route.enrollment, route.binding)) return;
    nudged.set(threadId, tick());
    arm(Date.now());
  }

  return { transportChanged, discover, nudge, returning: id => isReturningRefusal(state, id), refresh: () => arm(Date.now()) };
}

module.exports = { createRefusedThreadRecovery };
