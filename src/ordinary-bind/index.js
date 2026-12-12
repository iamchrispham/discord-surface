const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { PROVIDERS, READINESS } = require('../state');
const { requireInstalled, readSecret } = require('../discord');
const {
  createOrdinaryClaudeRequest,
  ordinaryBindingDecision,
  ORDINARY_BINDING_DECISIONS
} = require('../ordinary-codex');
const { validateClaudeSessionIdentity } = require('../native');
const { assertSameChannelSelection, resolveDiscordChannel } = require('./channel-resolution');
const { assertGatewayWakeCompatible } = require('./gateway-capability');
const { GATEWAY_CAPABILITIES } = require('./constants');
const { CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX } = require('../ordinary/constants');
const { readAdoptionCutoff } = require('../discord/history-access');
const { createFenceCommand } = require('../cli/handoff-fence-command');
const { caughtMessage } = require('../discord/recovery-fetch');
const { reconcileProofUnavailableIntake } = require('./proof-recovery');
const { ordinaryBind } = require('./codex');
const { completeCommandCleanup } = require('../cli/command-cleanup');

const ORDINARY_CLAUDE_RUNTIME_PID_ENV = 'DISCORD_SURFACE_ORDINARY_CLAUDE_RUNTIME_PID';

function required(args, key) {
  if (!args[key] || typeof args[key] !== 'string') throw new Error(`missing --${key}`);
  return args[key];
}

function openState(args) {
  return require('../cli').openState(args);
}

function gatewayProcessStatus(paths) {
  return require('../cli').gatewayProcessStatus(paths);
}

function requestGatewayRecovery(paths, options) {
  return require('../cli').requestGatewayRecovery(paths, options);
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function resolveCurrentClaudeCaller(dependencies = {}) {
  if (typeof dependencies.resolveClaudeCaller === 'function') return dependencies.resolveClaudeCaller();
  const resolverPath = path.join(os.homedir(), '.claude', 'hooks', 'session-chat-binding.mjs');
  let resolver;
  try { resolver = await import(pathToFileURL(resolverPath).href); }
  catch (error) { throw new Error(`Claude caller resolver is unavailable: ${caughtMessage(error)}`); }
  if (typeof resolver.resolveCurrentCallerSessionChatBinding !== 'function') {
    throw new Error('Claude caller resolver does not expose resolveCurrentCallerSessionChatBinding');
  }
  return resolver.resolveCurrentCallerSessionChatBinding();
}

async function ordinaryClaudeBind(args, dependencies = {}) {
  const { paths, state } = openState(args);
  const environment = dependencies.environment || process.env;
  const install = dependencies.requireInstalled || requireInstalled;
  const read = dependencies.readSecret || readSecret;
  const resolveCaller = dependencies.resolveClaudeCaller || (() => resolveCurrentClaudeCaller(dependencies));
  const validate = dependencies.validateClaudeSessionIdentity || validateClaudeSessionIdentity;
  const output = dependencies.print || print;
  let client;
  let fenceCommand;
  let hadBodyFailure = false;
  try {
    const config = state.requireConfig();
    const channelSelection = args.channel || args['channel-id'];
    if (!channelSelection || typeof channelSelection !== 'string') throw new Error('missing --channel or --channel-id');
    const endpoint = required(args, args.endpoint !== undefined ? 'endpoint' : 'socket');
    const socketAlias = args.socket === undefined ? undefined : required(args, 'socket');
    const transcript = required(args, 'transcript');
    if (!path.isAbsolute(endpoint)) throw new Error('Claude endpoint must be an absolute Unix socket path');
    if (socketAlias !== undefined && path.resolve(endpoint) !== path.resolve(socketAlias)) {
      throw new Error('--endpoint and --socket must identify the same socket');
    }
    if (!path.isAbsolute(transcript)) throw new Error('Claude transcript path must be absolute');
    const resolvedEndpoint = path.resolve(endpoint);
    const caller = await resolveCaller();
    if (!caller || caller.harness !== 'claude-code' || typeof caller.sessionId !== 'string') {
      throw new Error('ordinary Claude caller identity is unavailable or uses the wrong harness');
    }
    const sessionId = caller.sessionId;
    const requestedWorkspace = args.workspace === undefined ? undefined : required(args, 'workspace');
    if (requestedWorkspace !== undefined && !path.isAbsolute(requestedWorkspace)) throw new Error('Claude workspace must be absolute');
    const identityProof = validate(sessionId, transcript, requestedWorkspace);
    const request = createOrdinaryClaudeRequest({
      channelId: channelSelection,
      guildId: config.guildId,
      nativeId: args['native-id'],
      workspace: identityProof.workspace,
      endpoint: resolvedEndpoint,
      identity: { sessionId, threadId: sessionId, harness: 'claude-code' }
    });
    fenceCommand = createFenceCommand('ordinary Claude binding', 'ordinary-claude-bind', { requireInstalled: install, readSecret: read });
    client = fenceCommand.client;
    await fenceCommand.login(config);
    const guild = await fenceCommand.wait('fetching the Discord guild', () => client.guilds.fetch(config.guildId));
    const resolved = await fenceCommand.wait('fetching the Discord channel', () => resolveDiscordChannel(guild, channelSelection, config.guildId));
    const channel = resolved.channel;
    assertSameChannelSelection(channel, args['channel-id'], config.guildId, resolved.fetchedChannels);
    const discordChannel = resolved.discordChannel;
    const boundRequest = { ...request, channelId: channel.id };
    const gatewayStatus = dependencies.gatewayProcessStatus || gatewayProcessStatus;
    const expectedRuntimePid = environment[ORDINARY_CLAUDE_RUNTIME_PID_ENV];
    const assertGatewayCompatible = runtime => {
      const snapshot = assertGatewayWakeCompatible(paths, gatewayStatus, runtime);
      if (snapshot?.state === 'running' && !snapshot.capabilities?.includes(GATEWAY_CAPABILITIES.ordinaryClaudeBind)) {
        throw new Error('running Gateway changed while binding ordinary Claude session');
      }
      if (expectedRuntimePid !== undefined &&
        (snapshot?.state !== 'running' || String(snapshot.pid) !== expectedRuntimePid ||
          !snapshot.capabilities?.includes(GATEWAY_CAPABILITIES.runtimeBindLock))) {
        throw new Error('running Gateway changed while binding ordinary Claude session');
      }
      return snapshot;
    };
    assertGatewayCompatible();
    const existing = state.getBinding(channel.id);
    let decision = ordinaryBindingDecision(existing, boundRequest, existing ? state.isOrdinaryBindingRecord(existing) : false);
    let adoptionCutoff = null;
    if (decision === ORDINARY_BINDING_DECISIONS.REBIND) {
      const adoptionFence = await fenceCommand.post(discordChannel);
      adoptionCutoff = adoptionFence.id;
    } else if (decision === ORDINARY_BINDING_DECISIONS.BIND) {
      // Acquire the coverage boundary from a permission-qualified history read before
      // the active binding is inserted. Never infer it from the channel id, a cached
      // newest message, or any other non-history value.
      adoptionCutoff = await fenceCommand.readCoverage(() => readAdoptionCutoff(discordChannel, channel.id, client.user));
    }
    let binding;
    if (decision === ORDINARY_BINDING_DECISIONS.REUSE) binding = existing;
    else if (decision === ORDINARY_BINDING_DECISIONS.REBIND) {
      try {
        binding = state.rebindOrdinaryClaude(boundRequest, boundRequest.identity, adoptionCutoff, {
          beforeMutation: assertGatewayCompatible
        });
      } catch (error) {
        const raced = state.getBinding(boundRequest.channelId);
        const racedDecision = raced ? ordinaryBindingDecision(raced, boundRequest, state.isOrdinaryBindingRecord(raced)) : null;
        if (racedDecision !== 'reuse') throw error;
        decision = ORDINARY_BINDING_DECISIONS.REUSE;
        binding = raced;
      }
    } else {
      try {
        binding = state.bindOrdinaryClaude(boundRequest, boundRequest.identity, adoptionCutoff, {
          beforeMutation: assertGatewayCompatible
        });
      } catch (error) {
        const raced = state.getBinding(boundRequest.channelId);
        const racedDecision = raced ? ordinaryBindingDecision(raced, boundRequest, state.isOrdinaryBindingRecord(raced)) : null;
        if (racedDecision !== 'reuse') throw error;
        decision = ORDINARY_BINDING_DECISIONS.REUSE;
        binding = raced;
      }
    }
    let nativeProof = { status: 'pending', reason: 'Claude Monitor capability is pending' };
    if (state.hasOrdinaryPreflight(binding)) {
      nativeProof = { status: 'verified', reason: 'Claude transcript proof already recorded' };
    } else {
      assertGatewayCompatible();
      const recorded = state.recordOrdinaryPreflight(binding, {
        file: identityProof.file,
        sessionId: identityProof.sessionId,
        threadId: identityProof.threadId,
        workspace: identityProof.workspace,
        endpoint: resolvedEndpoint,
        harness: 'claude-code'
      });
      if (!recorded) throw new Error('ordinary Claude binding changed before native proof was recorded');
      nativeProof = { status: 'verified', file: identityProof.file, workspace: identityProof.workspace };
    }
    if (decision === ORDINARY_BINDING_DECISIONS.REUSE && nativeProof.status === 'verified') {
      const watermark = state.getIntakeWatermark(binding.channelId);
      const endpointUnavailable = watermark?.state === READINESS.UNAVAILABLE &&
        typeof watermark.detail === 'string' && watermark.detail.startsWith(CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX);
      if (endpointUnavailable) {
        const reopened = state.reconcileIntake(binding.channelId, binding);
        if (reopened) binding = state.getBinding(binding.channelId);
      }
    }
    const gatewayWake = requestGatewayRecovery(paths, {
      status: gatewayStatus,
      kill: dependencies.killProcess || process.kill,
      expectedPid: expectedRuntimePid
    });
    output({ bound: true, reused: decision === ORDINARY_BINDING_DECISIONS.REUSE, binding: state.getBinding(binding.channelId), nativeProof, monitor: { status: 'pending' }, gatewayWake });
    return { binding: state.getBinding(binding.channelId), nativeProof, monitor: { status: 'pending' }, gatewayWake, reused: decision === ORDINARY_BINDING_DECISIONS.REUSE };
  } catch (error) {
    hadBodyFailure = true;
    throw error;
  } finally {
    await completeCommandCleanup([
      () => fenceCommand?.deleteFence(),
      () => client?.destroy(),
      () => state.close()
    ], hadBodyFailure);
  }
}

module.exports = { ordinaryBind, ordinaryClaudeBind, reconcileProofUnavailableIntake, resolveCurrentClaudeCaller };
