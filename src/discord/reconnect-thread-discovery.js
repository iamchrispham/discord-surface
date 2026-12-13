'use strict';

const { HANDOFF_NOT_RUN } = require('./recovery-handoff');
const { canDiscoverThreads, scanEnrollmentParents } = require('./startup-thread-enrollment');

function createReconnectThreadDiscovery(gateway, wait) {
  const guilds = new Map();
  let requestedConnection = 0;
  let queuedConnection = 0;
  const canRun = () => gateway.started && gateway.transportReady && !gateway.stopping;
  const activeBindings = () => gateway.state.listBindings().filter(binding => binding.active);
  const bindingRetryKey = 'reconnect thread discovery bindings';
  const canList = work => work.queued && !gateway.recoveryHandoff.isPending(work.key);
  const hasWork = work => work.threadIds.size > 0 || canList(work);

  async function discoverGuildThreads(guildId, epoch, signal, threadIds, listing) {
    const parents = [];
    for (const binding of activeBindings()) {
      if (binding.guildId !== guildId) continue;
      const marker = gateway.state.ensureAutoEnrollmentMarker(binding.channelId, gateway.autoEnrollmentSince);
      if (marker) parents.push({ binding, marker });
    }
    if (!parents.length) return;
    const discovered = [];
    const deadline = Date.now() + gateway.recoveryTimeoutMs;
    const failure = await scanEnrollmentParents(gateway, parents, epoch, signal, deadline, wait, discovered, listing);
    for (const enrollment of discovered) threadIds.add(enrollment.threadId);
    return failure;
  }

  async function recoverHistory(work, epoch) {
    const reason = 'reconnect thread history';
    const threadIds = [...work.threadIds];
    const connectionEpoch = gateway.connectionEpoch;
    const ownsConnection = () => canRun() && gateway.isCurrentLifecycle(epoch) && connectionEpoch === gateway.connectionEpoch;
    try {
      const result = await gateway.recoverTransport(reason, epoch, threadIds);
      if (!ownsConnection()) return;
      if (result.state !== 'stopped') {
        await gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true, channelIds: threadIds });
        if (result.error) throw result.error;
      }
    } catch (error) {
      if (!ownsConnection()) return;
      gateway.handOffFailedRecovery(reason, epoch, threadIds, undefined, error);
    }
    if (ownsConnection()) work.threadIds.clear();
  }

  function start(guildId, work) {
    if (!canRun()) return HANDOFF_NOT_RUN;
    if (work.running) return work.running;
    const list = canList(work);
    if (list) work.queued = false;
    const epoch = gateway.lifecycleEpoch;
    const controller = new AbortController();
    gateway.controllers.add(controller);
    let retryNotBefore = 0;
    const listing = { deferUntil: time => { retryNotBefore = time; } };
    const task = (async () => {
      const failure = list ? await discoverGuildThreads(guildId, epoch, controller.signal, work.threadIds, listing) : null;
      // A reconnect pass may have read its enrollment snapshot before the listing enrolled these threads.
      if (canRun() && !controller.signal.aborted && work.threadIds.size) await recoverHistory(work, epoch);
      if (failure) throw failure;
    })()
      .catch(error => {
        if (!gateway.isCurrentLifecycle(epoch)) return HANDOFF_NOT_RUN;
        work.queued = true;
        gateway.recoveryHandoff.retry(work.key, () => {
          if (Date.now() < retryNotBefore) throw error;
          return start(guildId, work);
        }, error);
      })
      .finally(() => {
        gateway.controllers.delete(controller);
        gateway.inFlight.delete(task);
        work.running = null;
        if (guilds.get(guildId) !== work) return;
        if (!work.queued && !work.threadIds.size) guilds.delete(guildId);
        else if (canRun() && hasWork(work)) start(guildId, work);
      });
    work.running = task;
    gateway.inFlight.add(task);
    return task;
  }

  function wake() {
    if (!canRun() || !canDiscoverThreads(gateway)) return HANDOFF_NOT_RUN;
    if (requestedConnection !== queuedConnection && !gateway.recoveryHandoff.isPending(bindingRetryKey)) {
      try {
        for (const binding of activeBindings()) {
          const { guildId } = binding;
          const work = guilds.get(guildId);
          if (work) work.queued = true;
          else guilds.set(guildId, {
            key: `reconnect thread discovery guild ${guildId}`, queued: true, running: null, threadIds: new Set()
          });
        }
        queuedConnection = requestedConnection;
      } catch (error) {
        gateway.recoveryHandoff.retry(bindingRetryKey, wake, error);
      }
    }
    for (const [guildId, work] of guilds) {
      if (hasWork(work)) start(guildId, work);
    }
  }

  return {
    request(connectionEpoch) { requestedConnection = connectionEpoch; },
    wake,
    clear() {
      queuedConnection = requestedConnection;
      guilds.clear();
    }
  };
}

module.exports = { createReconnectThreadDiscovery };
