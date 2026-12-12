const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DiscordGateway, RECOVERY_POLICIES } = require('../discord');
const { createClaudeSubmittedReoffer } = require('./claude-submitted-reoffer');

// Owns the long-running Gateway runtime lifecycle: transport wake/recovery, the
// foreground run loop, and the start/stop process contract.
function createRuntimeLifecycle({ openState, pathsFor, SurfaceState, resolveCourierRoute, print, pidMatches, waitForExit, acquireHeldLockUntilAvailable, writePid, cliPath }) {
  function createBindingWakeController({ getGateway, isReady, isTransportReady = isReady, isStopping, probeClaudeChannel = require('../native').probeClaudeChannel,
    logger = error => process.stderr.write(`discord-surface: ordinary binding recovery failed: ${error.message}\n`) } = {}) {
    let wakePromise = null;
    let wakeRequested = false;
    let wakePaused = false;
    let startupReofferPending = true;
    let retryTargets = new Set();
    let stopped = false;
    const stopping = () => stopped || isStopping?.();
    const transportReady = () => Boolean(isTransportReady?.());
    const wakePending = () => !wakePaused && (wakeRequested || startupReofferPending);
    const hasWork = () => retryTargets.size > 0 || (transportReady() && wakePending());
    const reoffer = createClaudeSubmittedReoffer({
      probeClaudeChannel,
      requestRetry(retry) {
        retryTargets.add(retry);
        drain();
      },
      logger: error => logger(new Error(`Claude re-offer failed: ${error.message}`, { cause: error }))
    });
    async function runOrdinaryWake(gateway) {
      wakeRequested = false;
      let joinedRecovery = false;
      let reachedReoffer = false;
      let handedOver = gateway.providers?.claude ? new Map() : null;
      const deliveryOptions = handedOver ? {
        onClaudeHandover: (messageId, listenerInstanceId) => handedOver?.set(messageId, listenerInstanceId)
      } : undefined;
      try {
        const joining = Boolean(gateway.recoveryPromise);
        const recovery = await gateway.recoverTransport('ordinary-bind', undefined, undefined, undefined, {
          recoveryPolicy: RECOVERY_POLICIES.UNRESOLVED
        });
        joinedRecovery = joining;
        if (joinedRecovery) return;
        if (recovery?.error) {
          gateway.handOffFailedRecovery('ordinary-bind', gateway.lifecycleEpoch, null, RECOVERY_POLICIES.UNRESOLVED);
        }
        if (stopping() || !transportReady()) return;
        if (isReady?.() && recovery?.ready) {
          await gateway.reconcilePending(undefined, deliveryOptions);
        } else if (isReady?.() || ['gap', 'unavailable'].includes(recovery?.state)) {
          await gateway.reconcilePending(undefined, { ...deliveryOptions, allowPaused: true, readyOnly: true });
        }
        if (stopping() || !transportReady()) return;
        reachedReoffer = true;
        startupReofferPending = false;
        await reoffer.run({ gateway, isStopping: stopping, isTransportReady: transportReady, handedOver }).catch(logger);
      } catch (error) {
        // A failed reconciliation must not spin while the transport still reports ready.
        wakePaused = !wakeRequested;
        logger(error);
      } finally {
        handedOver = null;
        if (!reachedReoffer && !stopping()) {
          wakeRequested = true;
          if (!joinedRecovery || !transportReady()) {
            await reoffer.run({ gateway, isStopping: stopping, isTransportReady: () => false }).catch(logger);
          }
        }
      }
    }
    const drain = () => {
      const gateway = getGateway?.();
      if (!hasWork() || stopping() || !gateway || wakePromise) return;
      wakePromise = (async () => {
        while (hasWork() && !stopping()) {
          const currentGateway = getGateway?.();
          if (!currentGateway) return;
          const ready = transportReady();
          if (retryTargets.size && (!ready || !wakePending())) {
            const due = retryTargets;
            retryTargets = new Set();
            await reoffer.run({
              gateway: currentGateway, isStopping: stopping, isTransportReady: transportReady, retryTargets: due
            }).catch(logger);
            continue;
          }
          if (!ready) return;
          if (!wakeRequested) {
            startupReofferPending = false;
            await reoffer.run({ gateway: currentGateway, isStopping: stopping, isTransportReady: transportReady, startup: true }).catch(logger);
            continue;
          }
          await runOrdinaryWake(currentGateway);
        }
      })().catch(logger).finally(() => {
        wakePromise = null;
        if (hasWork()) drain();
      });
    };
    const start = () => {
      wakePaused = false;
      drain();
    };
    const request = () => {
      wakeRequested = true;
      start();
    };
    const wait = async () => {
      while (wakePromise) {
        const current = wakePromise;
        await current;
      }
    };
    const stop = () => {
      stopped = true;
      retryTargets.clear();
      reoffer.stop();
      return wait();
    };
    return { request, start, wait, stop };
  }

  async function runRuntime(args) {
    const { paths, state } = openState(args);
    const config = state.requireConfig();
    let gateway;
    let gatewayReady = false;
    let stopping = false;
    let startupLock = null;
    const bindingWake = createBindingWakeController({
      getGateway: () => gateway,
      isReady: () => gatewayReady && gateway?.ready === true,
      isTransportReady: () => gatewayReady && gateway?.transportReady === true,
      isStopping: () => stopping
    });
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      const pendingBindingWake = bindingWake.stop();
      try { await gateway?.stop(); } finally {
        await pendingBindingWake;
        await startupLock?.release();
        startupLock = null;
        try { fs.unlinkSync(paths.pid); } catch {}
        process.removeListener('SIGUSR2', bindingWake.request);
        state.close();
      }
    };
    process.once('SIGINT', () => stop().then(() => process.exit(0)));
    process.once('SIGTERM', () => stop().then(() => process.exit(0)));
    process.on('SIGUSR2', bindingWake.request);
    try {
      startupLock = await acquireHeldLockUntilAvailable(paths.bindLock, () => stopping);
      if (stopping || !startupLock) return;
      const courierRoute = resolveCourierRoute(state, args);
      state.recoverAfterRestart();
      writePid(paths.pid, config.guildId, paths.stateDir, paths.db, courierRoute?.routeId || null);
      gateway = new DiscordGateway({
        state,
        stateDir: paths.stateDir,
        observeOptions: { timeoutMs: Number(args['reply-timeout-ms'] || 120000) },
        logger: message => process.stderr.write(`discord-surface: ${message}\n`),
        onReady: () => bindingWake.start(),
        courierRoute
      });
      await gateway.start(config.secretFile);
      const recoveryCutoff = new Date().toISOString();
      // Ready-only reconciliation still drains durable submitted and reply-ready custody.
      await gateway.reconcilePending(recoveryCutoff, { allowPaused: true, readyOnly: true });
      gatewayReady = true;
      bindingWake.start();
    } catch (error) {
      await stop();
      throw error;
    } finally {
      await startupLock?.release();
      startupLock = null;
    }
    await new Promise(() => {});
  }

  function start(args, dependencies = {}) {
    const { stateDir, lock } = pathsFor(args);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const state = new SurfaceState(pathsFor(args).db);
    let config;
    let courierRoute;
    try {
      config = state.requireConfig();
      courierRoute = resolveCourierRoute(state, args);
    } finally { state.close(); }
    const runtimeDir = path.join(os.tmpdir(), 'discord-surface-runtime');
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(runtimeDir, 0o700); } catch {}
    const guildLock = path.join(runtimeDir, `guild-${config.guildId}.lock`);
    const runArgs = [process.execPath, cliPath, 'run', '--state-dir', stateDir,
      ...(args.db ? ['--db', path.resolve(args.db)] : []),
      ...(courierRoute ? [`--courier-route-id=${courierRoute.routeId}`] : [])];
    const result = (dependencies.spawnSync || spawnSync)('lockf', ['-t', '0', '-k', guildLock, 'lockf', '-t', '0', '-k', lock, ...runArgs], {
      stdio: 'inherit',
      env: { ...process.env, DISCORD_SURFACE_LOCK_HELD: '1' }
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }

  function stop(args) {
    const { stateDir, db, pid } = pathsFor(args);
    if (!fs.existsSync(pid)) return print({ stopped: false, reason: 'not-running' });
    let value;
    try { value = JSON.parse(fs.readFileSync(pid, 'utf8')); } catch { throw new Error('runtime pid file is corrupt'); }
    const runtimePid = Number(value.pid);
    if (!Number.isInteger(runtimePid) || runtimePid < 1) throw new Error('runtime pid file has an invalid owner');
    if (!pidMatches(value, stateDir, db)) {
      try { process.kill(runtimePid, 0); } catch (error) {
        if (error.code === 'ESRCH') { fs.unlinkSync(pid); print({ stopped: false, reason: 'stale-pid' }); return; }
      }
      throw new Error('runtime pid owner does not match this state directory');
    }
    process.kill(runtimePid, 'SIGTERM');
    if (!waitForExit(runtimePid)) throw new Error('runtime did not exit after SIGTERM');
    try { fs.unlinkSync(pid); } catch {}
    print({ stopped: true, pid: runtimePid });
  }

  return { createBindingWakeController, runRuntime, start, stop };
}

module.exports = { createRuntimeLifecycle };
