const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DiscordGateway, RECOVERY_POLICIES } = require('../discord');
const { GatewayFinalCloseError, hasStartupFinalClose } = require('../discord/lifecycle');
const { caughtError } = require('../discord/recovery-fetch');
const { createClaudeSubmittedReoffer } = require('./claude-submitted-reoffer');
const { publishThreadDeadlineRetries } = require('./thread-deadline-status');

// Owns the long-running Gateway runtime lifecycle: transport wake/recovery, the
// foreground run loop, and the start/stop process contract.
function createRuntimeLifecycle({ openState, pathsFor, SurfaceState, resolveCourierRoute, print, pidMatches, waitForExit, acquireHeldLockUntilAvailable, writePid, cliPath }) {
  function createBindingWakeController({ getGateway, isReady, isTransportReady = isReady, isStopping,
    probeClaudeChannel = require('../native').probeClaudeChannel, elapsed,
    logger = error => process.stderr.write(`discord-surface: ordinary binding recovery failed: ${error.message}\n`) } = {}) {
    let ordinaryWork;
    let ordinaryRequested = false;
    let stopped = false;
    const stopping = () => stopped || isStopping?.();
    const transportReady = () => Boolean(isTransportReady?.());
    const reoffer = createClaudeSubmittedReoffer({
      getGateway, probeClaudeChannel, elapsed,
      logger: error => logger(new Error(`Claude re-offer failed: ${error.message}`, { cause: error }))
    });
    function scan(gateway, options) {
      if (gateway) reoffer.run({ gateway, isStopping: stopping, isTransportReady: transportReady, ...options });
    }

    async function runOrdinaryWakes() {
      try {
        while (ordinaryRequested && !stopping() && transportReady()) {
          const gateway = getGateway?.();
          if (!gateway) return;
          ordinaryRequested = false;
          const handedOver = new Map();
          const deliveryOptions = gateway.providers?.claude ? {
            onClaudeHandover: (messageId, listenerInstanceId) => handedOver.set(messageId, listenerInstanceId)
          } : undefined;
          try {
            const joining = Boolean(gateway.recoveryPromise);
            const recovery = await gateway.recoverTransport('ordinary-bind', undefined, undefined, undefined, {
              recoveryPolicy: RECOVERY_POLICIES.UNRESOLVED
            });
            if (joining) {
              ordinaryRequested = true;
              continue;
            }
            if (recovery?.error) {
              gateway.handOffFailedRecovery('ordinary-bind', gateway.lifecycleEpoch, null, RECOVERY_POLICIES.UNRESOLVED);
            }
            if (!stopping() && transportReady()) {
              if (isReady?.() && recovery?.ready) {
                await gateway.reconcilePending(undefined, { ...deliveryOptions, launchRelease: true });
              } else if (isReady?.() || ['gap', 'unavailable'].includes(recovery?.state)) {
                await gateway.reconcilePending(undefined, { ...deliveryOptions, allowPaused: true, readyOnly: true, launchRelease: true });
              }
              if (!stopping() && transportReady()) {
                scan(gateway, { handedOver });
                await reoffer.wait();
                continue;
              }
            }
            ordinaryRequested = true;
            scan(gateway, { handedOver });
            return;
          } catch (error) {
            scan(gateway, { handedOver });
            logger(error);
            if (!ordinaryRequested) {
              ordinaryRequested = true;
              return;
            }
          }
        }
      } finally {
        ordinaryWork = undefined;
      }
    }

    function drainOrdinary() {
      if (ordinaryRequested && !ordinaryWork && !stopping() && transportReady() && getGateway?.()) {
        ordinaryWork = Promise.resolve().then(runOrdinaryWakes);
      }
    }

    const start = () => {
      scan(getGateway?.());
      drainOrdinary();
    };
    const request = () => {
      if (stopping()) return;
      getGateway?.()?.answerNotices?.changed();
      ordinaryRequested = true;
      if (!transportReady() || reoffer.wait()) scan(getGateway?.());
      drainOrdinary();
    };
    const wait = async () => {
      do {
        await ordinaryWork;
        await reoffer.wait();
      } while (ordinaryWork);
    };
    const stop = () => {
      stopped = true;
      ordinaryRequested = false;
      reoffer.stop();
      return wait();
    };
    return { request, start, wait, stop };
  }

  async function runRuntime(args, { storeChecked = false } = {}) {
    // Before anything is written and before recovery, unless `start` already scanned for this start: no ordinary open scans the whole store.
    const { paths, state } = openState(args, { fullCheck: !storeChecked });
    const config = state.requireConfig();
    let gateway;
    let gatewayReady = false;
    let stopping = false;
    let stopPromise;
    let finalClose;
    let startupLock = null;
    const closed = Promise.withResolvers();
    const bindingWake = createBindingWakeController({
      getGateway: () => gateway,
      isReady: () => gatewayReady && gateway?.ready === true,
      isTransportReady: () => gatewayReady && gateway?.transportReady === true,
      isStopping: () => stopping
    });
    const stop = () => {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopPromise = (async () => {
        const pendingBindingWake = bindingWake.stop();
        try { await gateway?.stop(); } finally {
          try {
            await pendingBindingWake;
          } finally {
            try { await startupLock?.release(); } finally {
              startupLock = null;
              try { fs.unlinkSync(paths.pid); } catch {}
              process.removeListener('SIGUSR2', bindingWake.request);
              state.close();
            }
          }
        }
      })();
      return stopPromise;
    };
    const stopAfterFinalClose = error => stop().then(() => error, cause =>
      new GatewayFinalCloseError(`${error.message}. Gateway stop failed: ${caughtError(cause).message}`, { cause }));
    const stopOnSignal = () => {
      if (!stopping && !hasStartupFinalClose(gateway)) stop().then(() => process.exit(0), closed.resolve);
    };
    process.once('SIGINT', () => stopOnSignal());
    process.once('SIGTERM', () => stopOnSignal());
    process.on('SIGUSR2', bindingWake.request);
    try {
      startupLock = await acquireHeldLockUntilAvailable(paths.bindLock, () => stopping);
      if (stopping || !startupLock) return;
      const courierRoute = resolveCourierRoute(state, args);
      state.recoverAfterRestart();
      const runtimeIdentity = writePid(paths.pid, config.guildId, paths.stateDir, paths.db, courierRoute?.routeId || null);
      gateway = new DiscordGateway({
        state,
        stateDir: paths.stateDir,
        runtimeIdentity,
        onThreadDeadlineRetries: retries => {
          try { publishThreadDeadlineRetries(paths.pid, runtimeIdentity, retries); }
          catch (error) { process.stderr.write(`discord-surface: thread deadline status update failed: ${caughtError(error).message}\n`); }
        },
        observeOptions: { timeoutMs: Number(args['reply-timeout-ms'] || 120000) },
        logger: message => process.stderr.write(`discord-surface: ${message}\n`),
        onReady: () => bindingWake.start(),
        onFinalClose: error => {
          if (stopping) return;
          finalClose = error;
          closed.resolve(stopAfterFinalClose(error));
        },
        courierRoute
      });
      await gateway.start(config.secretFile);
      const recoveryCutoff = new Date().toISOString();
      // Ready-only reconciliation still drains durable submitted and reply-ready custody.
      await gateway.reconcilePending(recoveryCutoff, { allowPaused: true, readyOnly: true, launchRelease: true });
      if (!stopping) {
        gatewayReady = true;
        bindingWake.start();
      }
    } catch (error) {
      if (!finalClose) {
        if (error instanceof GatewayFinalCloseError) throw await stopAfterFinalClose(error);
        await stop();
        throw error;
      }
    } finally {
      await startupLock?.release();
      startupLock = null;
    }
    throw await closed.promise;
  }

  function start(args, dependencies = {}) {
    const { stateDir, lock } = pathsFor(args);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // This open's migration step is a start's first write, so the scan for the whole start runs here, before it.
    const state = new SurfaceState(pathsFor(args).db, { fullCheck: true });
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
      env: { ...process.env, DISCORD_SURFACE_LOCK_HELD: '1', DISCORD_SURFACE_STORE_CHECKED: '1' }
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
