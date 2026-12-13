'use strict';

const { scheduleTimeout } = require('../scheduled-callback');
const { caughtReader, discordRateLimit, recoveryKind } = require('./recovery-fetch');
const { recoverThread } = require('./thread-enrollment');
const { createRefusedThreadRest, createRefusedThreadTransport } = require('./refused-thread-transport');
const { claimThreadRefusal, currentThreadRefusal, finishThreadRefusal, hasThreadRefusals, isReturningRefusal, listThreadRefusals, nextRefusalTry, refusalTick, REFUSAL_MINUTE_MS } =
  require('../../dist/state/thread-enrollment/refusals');

function createRefusedThreadRecovery(gateway, wait) {
  const { state } = gateway;
  const tick = () => state.refusalTick?.() ?? refusalTick();
  const nudged = new Set();
  let timer = null;
  let armedFor = Infinity;
  let running = null;
  let activeThread = null;
  let wakeRequested = false;
  let rest = null;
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
      if (!online() || !hasThreadRefusals(state)) return;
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

  function discover() {
    if (online() && !running && timer === null && hasThreadRefusals(state)) arm(Date.now());
  }

  async function attempt(claim, parentSignal) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    parentSignal.addEventListener('abort', stop, { once: true });
    const { signal } = controller;
    const remaining = Math.max(0, claim.deadlineTick - tick());
    const deadline = Date.now() + remaining;
    const timer = scheduleTimeout('refused thread request deadline', stop, remaining, gateway.logger);
    timer.unref?.();
    const epoch = gateway.lifecycleEpoch;
    let invalid = false;
    let outcomeUnknown = false;
    const owned = () => {
      const route = state.getMessageRoute(claim.enrollment.threadId);
      return Boolean(route?.enrollment && currentThreadRefusal(state, route.enrollment, route.binding)?.attemptId === claim.id);
    };
    const attemptState = {
      id: claim.id,
      ownsRefusal: owned,
      reconciled: false,
      recordError: error => {
        const fields = caughtReader(error);
        invalid ||= [401, 403, 429].includes(fields('status')) || Boolean(discordRateLimit(error));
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
      }, rest));
      recovered = await recoverThread(gateway, claim.enrollment, signal, epoch,
        (operation, requestSignal, end) => wait(operation, requestSignal, end, stop), false, deadline, false, attemptState);
    } catch (error) {
      outcomeUnknown = true;
      throw error;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', stop);
      try {
        if (!signal.aborted && !outcomeUnknown) finishThreadRefusal(state, claim.id, tick(), invalid);
      } finally { controller.abort(); }
    }
    if (recovered && online() && !parentSignal.aborted) {
      await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: [claim.enrollment.threadId] });
    }
  }

  async function drain(signal) {
    let next = Date.now() + REFUSAL_MINUTE_MS;
    const records = listThreadRefusals(state, { checkReceipts: false });
    if (!records.length) return Infinity;
    const currentIds = new Set(records.map(record => record.threadId));
    for (const id of nudged) if (!currentIds.has(id)) nudged.delete(id);
    const now = Date.now();
    const elapsed = tick();
    const due = record => nextRefusalTry(record, now, nudged.has(record.threadId), elapsed);
    records.sort((a, b) => due(a) - due(b));
    for (const record of records) {
      if (!online() || signal.aborted) break;
      const { threadId } = record;
      if (due(record) > Date.now()) {
        next = Math.min(next, due(record));
        continue;
      }
      const claim = claimThreadRefusal(state, threadId, Date.now(), nudged.has(threadId), gateway.recoveryTimeoutMs, tick());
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
    nudged.add(threadId);
    arm(Date.now());
  }

  return { transportChanged, discover, nudge, returning: id => isReturningRefusal(state, id), refresh: () => arm(Date.now()) };
}

module.exports = { createRefusedThreadRecovery };
