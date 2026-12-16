'use strict';

const { guardListener, scheduleTimeout } = require('../scheduled-callback');
const { caughtError } = require('./recovery-fetch');
const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { REFUSAL_MINUTE_MS } = require('../../dist/state/thread-enrollment/refusals');
const { readRetryMachineId } = require('../../dist/state/town-hall-journal/machine-tag');
const { hasTownHallHolds, listTownHallHolds, postponeTownHallHold, TOWN_HALL_RETRY_BATCH } =
  require('../../dist/state/town-hall-journal/held-children');

function oldestDue(a, b) {
  const byTime = a.record.nextTryAt - b.record.nextTryAt || a.record.firstRefusedAt - b.record.firstRefusedAt;
  if (byTime || a.record.messageId === b.record.messageId) return byTime;
  return BigInt(a.record.messageId) < BigInt(b.record.messageId) ? -1 : 1;
}

function createTownHallHoldRecovery(gateway) {
  const { state } = gateway;
  let timer = null;
  let running = false;
  let startupEpoch = null;
  let startup = null;
  let nextDiscoveryAt = 0;
  const online = () => gateway.started && gateway.transportReady && !gateway.stopping && Boolean(gateway.discordToken);

  function arm(delay = 0) {
    if (!online() || running || timer !== null) return;
    timer = scheduleTimeout('town hall hold retry', () => {
      timer = null;
      if (!online()) return;
      running = true;
      let next = REFUSAL_MINUTE_MS;
      const work = drain().then(delay => { next = delay; }).finally(() => {
        running = false;
        gateway.inFlight.delete(work);
        if (next !== null) arm(next);
      });
      gateway.inFlight.add(work);
      return work;
    }, delay, gateway.logger);
    timer.unref?.();
  }

  async function drain() {
    const { lifecycleEpoch, connectionEpoch } = gateway;
    const current = () => online() && gateway.lifecycleEpoch === lifecycleEpoch && gateway.connectionEpoch === connectionEpoch;
    if (startupEpoch !== lifecycleEpoch) {
      startupEpoch = lifecycleEpoch;
      startup = { attempted: new Set(), retryWriteFailed: false };
    }
    const owesStartupTry = ({ key, record }) => startup !== null && !record.startupTried && !startup.attempted.has(key);
    const startedAt = Date.now();
    nextDiscoveryAt = startedAt + REFUSAL_MINUTE_MS;
    const holds = listTownHallHolds(state, key => gateway.logger(`Skipped unreadable town hall hold at key ${JSON.stringify(key)}`));
    const ended = state.expireTownHallHolds(holds);
    const candidates = holds.filter(hold => !ended.has(hold.key))
      .filter(saved => !startup?.attempted.has(saved.key) && (saved.record.nextTryAt <= startedAt || owesStartupTry(saved)))
      .sort(oldestDue).slice(0, TOWN_HALL_RETRY_BATCH);
    const accepted = [];
    let retryWriteFailed = false;
    if (candidates.length) {
      const machineId = await readRetryMachineId(state);
      if (!current()) return 0;
      const endedDuringRead = state.expireTownHallHolds(holds.filter(hold => !ended.has(hold.key)));
      for (const saved of candidates) {
        if (endedDuringRead.has(saved.key)) continue;
        startup?.attempted.add(saved.key);
        try {
          const result = gateway.consumer.retryTownHallChild(saved, machineId);
          if (result.accepted) accepted.push(result.message);
        } catch (error) {
          guardListener(`town hall hold retry diagnostic ${saved.record.messageId}`, () => {
            gateway.logger(`Town hall hold retry failed for ${saved.record.messageId}: ${caughtError(error).message}`);
          }, gateway.logger)();
          try { state.transaction(() => postponeTownHallHold(state, saved, Date.now())); }
          catch (retryError) {
            if (startup) startup.retryWriteFailed = true;
            else retryWriteFailed = true;
            guardListener(`town hall hold reschedule diagnostic ${saved.record.messageId}`, () => {
              gateway.logger(`Could not reschedule town hall hold ${saved.record.messageId}: ${caughtError(retryError).message}`);
            }, gateway.logger)();
          }
        }
      }
    }
    if (accepted.length) {
      const messageIds = accepted.map(message => message.id);
      const channelIds = [...new Set(accepted.map(message => message.deliveryChannelId))];
      const key = `town hall accepted ${messageIds.join(' ')}`;
      const reconcile = () => online()
        ? gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds, messageIds })
        : HANDOFF_NOT_RUN;
      Promise.resolve(gateway.recoveryHandoff.attempt(key, reconcile)).catch(error => {
        try { gateway.logger(`Town hall reconciliation failed for ${messageIds.join(' ')}: ${caughtError(error).message}`); } catch {}
        gateway.recoveryHandoff.retry(key, reconcile);
      });
    }
    if (retryWriteFailed) return REFUSAL_MINUTE_MS;
    const now = Date.now();
    const remaining = listTownHallHolds(state);
    if (remaining.some(owesStartupTry)) return 0;
    const startupRetryWriteFailed = startup?.retryWriteFailed;
    startup = null;
    if (startupRetryWriteFailed) return REFUSAL_MINUTE_MS;
    if (remaining.length === 0) return null;
    const dueAt = Math.min(now + REFUSAL_MINUTE_MS, ...remaining.map(({ record }) => record.nextTryAt));
    return Math.max(0, dueAt - now);
  }

  function transportChanged() {
    if (online()) {
      nextDiscoveryAt = 0;
      try { discover(); } catch { arm(REFUSAL_MINUTE_MS); }
    } else {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    }
  }

  function discover() {
    if (!online() || running || timer !== null || Date.now() < nextDiscoveryAt) return;
    nextDiscoveryAt = Date.now() + REFUSAL_MINUTE_MS;
    if (hasTownHallHolds(state)) arm();
    else {
      startupEpoch = gateway.lifecycleEpoch;
      startup = null;
    }
  }

  return { transportChanged, discover };
}

module.exports = { createTownHallHoldRecovery };
