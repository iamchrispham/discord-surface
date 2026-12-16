const { readIntakeRecoveryExpectation } = require('./intake-recovery-expectation');
const { MESSAGE_RECOVERY_RESOLUTIONS } = require('../state/message-recovery-resolutions');
const { HOLD_RELEASE } = require('../state/uncertain-hold-release');

function createRecoveryCommands({ required, openState, print, gatewayProcessStatus, requestGatewayRecovery, GATEWAY_CAPABILITIES }) {
  // An expiry caught at read time or inside the write transaction gives scripts the same line and exit code.
  function printGuardedOutcome(recovered, channelId, requestId) {
    print({ status: recovered ? 'pending' : 'refused', channelId, requestId });
    if (!recovered) process.exitCode = 1;
  }

  // Refuses before any store change, so a recovery never lands while the Gateway that must act on it is unidentified.
  function knownGatewayRuntime(paths, unchanged) {
    const runtime = gatewayProcessStatus(paths);
    if (!runtime || !['running', 'stopped', 'stale'].includes(runtime.state) ||
        (runtime.state === 'running' && (!Number.isSafeInteger(runtime.pid) || runtime.pid < 1 ||
          !Array.isArray(runtime.capabilities)))) {
      throw new Error(`Gateway status is unknown; ${unchanged} was not changed`);
    }
    return runtime;
  }

  function recoverCourier(args, dependencies = {}) {
    const messageId = required(args, 'courier-message-id');
    const attemptId = required(args, 'courier-attempt-id');
    const { paths, state } = openState(args);
    try {
      const gatewayStatus = dependencies.gatewayProcessStatus || gatewayProcessStatus;
      const runtime = gatewayStatus(paths);
      const requiredCapability = GATEWAY_CAPABILITIES.courierRecovery;
      // Unknown or malformed runtime evidence refuses before any mutation. A
      // running Gateway must name a safe-integer positive pid and a string-only
      // capability list; a boolean or string pid, or a non-array/mixed-type
      // capabilities container, is malformed rather than "supported".
      const malformedPid = runtime?.state === 'running' &&
        !(typeof runtime.pid === 'number' && Number.isSafeInteger(runtime.pid) && runtime.pid > 0);
      const malformedCapabilities = runtime?.state === 'running' &&
        !(Array.isArray(runtime.capabilities) && runtime.capabilities.every(capability => typeof capability === 'string'));
      if (!runtime || !['running', 'stopped', 'stale'].includes(runtime.state) || malformedPid || malformedCapabilities) {
        throw new Error('Gateway status is unknown; stop or restart it before courier recovery');
      }
      const live = runtime.state === 'running';
      if (live && !runtime.capabilities.includes(requiredCapability)) {
        throw new Error('running Gateway does not support courier recovery; stop or restart it before recovery');
      }
      // The retirement transaction is authoritative. The wake below never rolls it
      // back and never claims a retry happened.
      const result = state.recoverCourierAttempt(messageId, attemptId);
      const gatewayWake = (dependencies.requestGatewayRecovery || requestGatewayRecovery)(paths, {
        status: gatewayStatus, kill: dependencies.killProcess || process.kill,
        ...(live ? { expectedPid: runtime.pid } : {}), requiredCapability
      });
      const response = { ...result, gatewayWake };
      (dependencies.print || print)(response);
      return response;
    } finally { state.close(); }
  }

  function recover(args) {
    const mode = require('./flag-policy').recoverMode(args);
    const hasExpectation = Object.hasOwn(args, 'intake-expectation-file');
    if (hasExpectation && mode !== 'intake') throw new Error('a guarded recovery requires --intake-channel-id');
    // Courier mode is exclusive and owns its own Gateway preflight before mutation.
    if (mode === 'courier') return recoverCourier(args);
    let expectation = null;
    if (hasExpectation) {
      const file = required(args, 'intake-expectation-file');
      const channelId = required(args, 'intake-channel-id');
      try {
        expectation = readIntakeRecoveryExpectation(file, channelId);
      } catch (error) {
        if (error.code !== 'INTAKE_RECOVERY_EXPIRED') throw error;
        return printGuardedOutcome(null, channelId, error.requestId);
      }
    }
    const releasingHold = mode === 'message' && args.resolution === HOLD_RELEASE.resolution;
    let openOptions;
    if (releasingHold) openOptions = { existingOnly: true };
    else if (expectation) openOptions = { requireCurrentSchema: true };
    const { paths, state } = openState(args, openOptions);
    try {
      if (mode === 'board') {
        const boardTarget = {
          guildId: required(args, 'board-guild-id'),
          channelId: required(args, 'board-channel-id'),
          messageId: required(args, 'board-message-id')
        };
        const boardAttemptId = required(args, 'board-attempt-id');
        state.recoverBoardRefreshAttempt(boardTarget, boardAttemptId);
        print(state.reconcileBoardRefresh(
          boardTarget,
          boardAttemptId,
          required(args, 'board-resolution'),
          {
            evidenceScope: required(args, 'board-evidence-scope'),
            observedAt: required(args, 'board-readback-at'),
            readbackContent: required(args, 'board-readback'),
            soleWriter: args['board-sole-writer'] === true || args['board-sole-writer'] === 'true',
            singleAttempt: args['board-single-attempt'] === true || args['board-single-attempt'] === 'true',
            noHiddenRetry: args['board-no-hidden-retry'] === true || args['board-no-hidden-retry'] === 'true'
          }
        ));
      } else if (mode === 'topic') {
        const resolution = required(args, 'resolution');
        if (!['published', 'not_published'].includes(resolution)) throw new Error('--resolution must be published or not_published for topic reconciliation');
        print(state.reconcileTopicPublication(
          required(args, 'topic-channel-id'),
          required(args, 'topic-request-id'),
          resolution,
          required(args, 'evidence-scope'),
          { topic: required(args, 'topic-readback'), observedAt: required(args, 'topic-readback-at') }
        ));
      } else if (mode === 'intake') {
        const channelId = required(args, 'intake-channel-id');
        if (expectation) {
          const { watermark, requestId } = expectation;
          let recovered;
          try {
            recovered = state.markIntakeBoundary(channelId, 'pending', 'explicit intake reconciliation requested',
              watermark.gap_from, watermark.gap_to, null, null, watermark, 'unavailable', expectation);
          } catch (error) {
            if (error.code !== 'INTAKE_RECOVERY_EXPIRED') throw error;
          }
          return printGuardedOutcome(recovered, channelId, requestId);
        }
        const thread = state.getThreadEnrollment(channelId);
        const activeThread = thread?.active ? thread : null;
        const recovered = state.reconcileIntake(channelId);
        if (activeThread && !recovered) throw new Error('Thread recovery requires the current active parent binding');
        if (activeThread) {
          print({
            enrollment: recovered,
            gatewayWake: requestGatewayRecovery(paths, {
              requiredCapability: GATEWAY_CAPABILITIES.threadEnrollmentRecoveryWake
            })
          });
        } else print(recovered && { ...recovered, gatewayWake: requestGatewayRecovery(paths) });
      } else if (mode === 'reply') {
        const resolution = args.resolution === MESSAGE_RECOVERY_RESOLUTIONS.REPLY_SENT ? 'sent' : 'not_sent';
        print(state.reconcileReplyDelivery(required(args, 'message-id'), resolution, {
          partIndex: args['part-index'] === undefined ? null : Number(args['part-index']),
          replyMessageId: args['reply-message-id'],
          typedMessageId: true
        }));
      } else if (mode === 'townHallRoom' || mode === 'townHallChild') {
        print(require('./town-hall-recovery').recoverTownHall(state, mode, args, required));
      } else if (mode === 'directPost') {
        const resolution = required(args, 'resolution');
        if (!['sent', 'not_sent'].includes(resolution)) throw new Error('--resolution must be sent or not_sent for direct-post reconciliation');
        print(state.reconcileDirectPostOutcome(
          required(args, 'direct-post-request-id'),
          required(args, 'direct-post-attempt-id'),
          resolution,
          {
            evidenceScope: required(args, 'evidence-scope'),
            messageId: args['direct-post-message-id'],
            nonce: args['direct-post-nonce']
          }
        ));
      } else if (mode === 'accepted') {
        const runtime = knownGatewayRuntime(paths, 'accepted custody');
        const requiredCapability = GATEWAY_CAPABILITIES.acceptedCustodyReconciliation;
        const live = runtime.state === 'running';
        if (live && !runtime.capabilities.includes(requiredCapability)) {
          throw new Error('running Gateway does not support accepted custody reconciliation');
        }
        const result = state.reconcileAcceptedNotExecuted({
          messageId: required(args, 'message-id'),
          nativeId: required(args, 'native-id'),
          generation: Number(required(args, 'generation')),
          evidenceScope: required(args, 'evidence-scope')
        });
        const gatewayWake = requestGatewayRecovery(paths, {
          ...(live ? { expectedPid: runtime.pid } : {}), requiredCapability
        });
        print({ messageId: result.message.id, state: result.message.state, duplicate: result.duplicate, gatewayWake });
      } else if (mode === 'message' || mode === 'refusedDispatch') {
        const messageId = required(args, 'message-id');
        const message = mode === 'refusedDispatch'
          ? state.approveRefusedDispatchResend(messageId, Number(required(args, 'dispatch-number')))
          : state.reconcileUncertain(messageId, args.resolution);
        if (releasingHold && message.duplicate) return print({ ...message, detail: 'This hold was already released.' });
        const requiredCapability = releasingHold ? GATEWAY_CAPABILITIES.messageHoldReleaseWake : GATEWAY_CAPABILITIES.messageSettlementWake;
        const wake = requestGatewayRecovery(paths, { requiredCapability });
        if (releasingHold) {
          const gatewayWake = wake.requested ? wake : { ...wake,
            detail: 'A Gateway that supports hold release rechecks within 60 seconds or on startup. Upgrade and restart an earlier Gateway to apply the release.' };
          return print({ ...message, gatewayWake });
        }
        if (mode === 'refusedDispatch') {
          const gatewayWake = wake.requested ? wake : { ...wake,
            detail: 'A stopped Gateway reads this resend approval at startup. Restart a running Gateway that lacks message settlement wake support.' };
          return print({ ...message, gatewayWake });
        }
        const gatewayWake = wake.requested ? wake : { ...wake,
          detail: 'A running Gateway with message settlement wake support rechecks waiting messages within 60 seconds, and a stopped Gateway reads the resolution at startup. ' +
            'Restart a running Gateway without message settlement wake support to move messages waiting after a not_submitted resolution.' };
        print({ ...message, gatewayWake });
      }
      else print(state.recoverAfterRestart());
    }
    finally { state.close(); }
  }

  return { recoverCourier, recover };
}

module.exports = { createRecoveryCommands };
