const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BindingError, PROVIDERS, validateNativeId } = require('../state');
const { requireInstalled, readSecret } = require('../discord');
const { staticConductorMarker } = require('../topic');
const { validateLegacyMetadata, migrateLegacyTopic, adoptEmptyTopicChannel, planProvisionedChannel, applyProvisionedChannel, unresolvedProvisionIntent, topicPatchOutcome } = require('../discord/channel-provisioning');
const { ADOPTION_REFUSAL_DETAILS, readAdoptionCutoff } = require('../discord/history-access');
const { caughtError } = require('../discord/recovery-fetch');
const { withRateLimitWait } = require('../discord/rate-limit-wait');
const { completeCommandCleanup } = require('./command-cleanup');
const { printedCommand } = require('./printed-command');

function matchesProvisionIdentity(binding, { provider, nativeId, conductorId, repoKey, workspace, endpoint }) {
  return binding.provider === provider && binding.nativeId === nativeId && binding.conductorId === conductorId &&
    binding.repoKey === repoKey && binding.workspace === workspace && binding.endpoint === (endpoint || null);
}

function assertUnusedProvisionSession(state, { provider, nativeId }) {
  const earlierBinding = state.findNativeBinding(nativeId, provider);
  if (earlierBinding) {
    throw new BindingError(`native session has an earlier binding on channel ${earlierBinding.channelId} and cannot be bound by this request. Pick another native session.`);
  }
}

function createProvisionCommands({ required, openState, pathsFor, print, cliPath }) {
function migrationRequested(args) {
  return args['migrate-legacy-topic'] === true || args['migrate-legacy-topic'] === 'true';
}

function categoryFor(provider, args, config) {
  const configured = config[`${provider}CategoryId`];
  if (configured) {
    if (args['category-id'] && args['category-id'] !== configured) throw new Error(`--category-id does not match configured ${provider} category`);
    return configured;
  }
  return required(args, 'category-id');
}

async function provisionInternal(args) {
  const provider = required(args, 'provider');
  const nativeId = required(args, 'native-id');
  validateNativeId(nativeId);
  const conductorId = required(args, 'conductor-id');
  const repoKey = required(args, 'repo-key');
  const migrate = migrationRequested(args);
  if (migrate && !args['channel-id']) throw new Error('--migrate-legacy-topic requires --channel-id');
  if (provider === PROVIDERS.CLAUDE && !args.endpoint) throw new Error('Claude provisioning requires --endpoint');
  const workspace = path.resolve(required(args, 'workspace'));
  const endpoint = args.endpoint ? path.resolve(args.endpoint) : undefined;
  const identity = { provider, nativeId, conductorId, repoKey, workspace, endpoint };
  const { state } = openState(args);
  let client;
  let hadBodyFailure = false;
  try {
    const config = state.requireConfig();
    const categoryId = categoryFor(provider, args, config);
    const taskName = args['task-name'];
    if (taskName !== undefined && (typeof taskName !== 'string' || !taskName || taskName.length > 100)) throw new Error('--task-name must be 1 to 100 characters');
    const existingBinding = state.findConductorBinding(conductorId, provider);
    if (existingBinding) {
      if (!matchesProvisionIdentity(existingBinding, identity)) {
        throw new Error(`existing conductor binding does not match requested identity; use explicit ${printedCommand('handoff')} for a successor`);
      }
      const channelFlag = `--channel-id ${existingBinding.channelId}`;
      if (!existingBinding.active) {
        throw new BindingError(`native session has an earlier binding that is inactive. Run ${printedCommand('rebind')} with ${channelFlag} and the existing binding identity, then retry ${printedCommand('provision')} with that ID.`);
      }
      if (args['channel-id'] && args['channel-id'] !== existingBinding.channelId) {
        throw new BindingError(`native session has an earlier binding on another channel. Rerun with ${channelFlag}.`);
      }
      const marker = staticConductorMarker({ provider, conductorId, repoKey });
      const { Client, GatewayIntentBits } = requireInstalled('discord.js');
      client = withRateLimitWait(new Client({ intents: [GatewayIntentBits.Guilds] }));
      const token = readSecret(config.secretFile);
      await client.login(token);
      const guild = await client.guilds.fetch(config.guildId);
      let boundChannel = await guild.channels.fetch(existingBinding.channelId);
      let adopted = false;
      if (!migrate && args['channel-id'] === existingBinding.channelId && boundChannel?.parentId === categoryId) {
        const updatedChannel = await adoptEmptyTopicChannel(boundChannel, marker, channelId => {
          const owner = state.getBinding(channelId);
          if (!owner?.active || !matchesProvisionIdentity(owner, identity)) {
            throw new BindingError('channel no longer has this active binding. It cannot be bound by this request. Pick another channel.');
          }
        });
        if (updatedChannel) {
          boundChannel = updatedChannel;
          adopted = true;
        }
      }
      const markerMatches = boundChannel && boundChannel.topic === marker;
      let legacyMetadata = null;
      if (boundChannel && !markerMatches) {
        try {
          legacyMetadata = validateLegacyMetadata(boundChannel.topic, { provider, nativeId, conductorId, repoKey, generation: existingBinding.generation });
        } catch {
          legacyMetadata = null;
        }
      }
      if (!boundChannel || boundChannel.parentId !== categoryId || (!markerMatches && !legacyMetadata)) {
        throw new Error('existing conductor channel does not match requested metadata');
      }
      if (legacyMetadata) {
        if (!migrate) throw new Error('legacy channel topic requires explicit --migrate-legacy-topic --channel-id');
        state.assertLegacyMigrationSafe(existingBinding.channelId);
        await migrateLegacyTopic({ state, channel: boundChannel, binding: existingBinding, token });
      }
      print({ created: false, adopted, legacy: Boolean(legacyMetadata), migrated: Boolean(legacyMetadata), bound: true, marker: boundChannel.topic, conductorId, repoKey, channelId: existingBinding.channelId, url: `https://discord.com/channels/${config.guildId}/${existingBinding.channelId}`, binding: state.getBinding(existingBinding.channelId) });
      return;
    }
    assertUnusedProvisionSession(state, identity);
    const marker = staticConductorMarker({ provider, conductorId, repoKey });
    const previousIntent = state.readProvisionIntent(identity);
    const bindingBase = { ...identity, guildId: config.guildId, categoryId };
    function channelRefusal(channelId, generation, intakeCutoff) {
      try {
        state.assertBindEligible({ ...bindingBase, channelId, generation }, { intakeCutoff });
      } catch (error) {
        if (!(error instanceof BindingError)) throw error;
        return new BindingError(`${caughtError(error).message}. This channel cannot be bound by this request. Pick another channel.`, { cause: error });
      }
      return null;
    }
    const { Client, GatewayIntentBits } = requireInstalled('discord.js');
    client = withRateLimitWait(new Client({ intents: [GatewayIntentBits.Guilds] }));
    const token = readSecret(config.secretFile);
    await client.login(token);
    const guild = await client.guilds.fetch(config.guildId);
    const plan = await planProvisionedChannel({
      guild, provider, nativeId, categoryId, taskName, conductorId, repoKey,
      channelId: args['channel-id'] || previousIntent?.channel_id,
      allowCreate: !previousIntent, pendingCreate: previousIntent?.state === 'pending', allowLegacy: migrate, channelRefusal
    });
    let legacyMetadata = null;
    if (plan.legacy) {
      legacyMetadata = validateLegacyMetadata(plan.channel.topic, { provider, nativeId, conductorId, repoKey, generation: plan.legacyMetadata?.generation ?? null });
      state.assertLegacyMigrationSafe(plan.channel.id);
    }
    let intakeCutoff;
    if (plan.channel) {
      try {
        intakeCutoff = await readAdoptionCutoff(plan.channel, plan.channel.id, client.user);
      } catch (error) {
        if (error?.detail !== ADOPTION_REFUSAL_DETAILS.DENIED_PERMISSION) throw error;
        throw new Error(`${caughtError(error).message}. Grant the bot View Channel and Read Message History or pick another channel.`, { cause: error });
      }
    }
    assertUnusedProvisionSession(state, identity);
    const generation = legacyMetadata?.generation ?? undefined;
    if (plan.channel) {
      const refusal = channelRefusal(plan.channel.id, generation, intakeCutoff);
      if (refusal) throw refusal;
    } else {
      state.assertBindEligible(bindingBase, { beforeCreate: true });
    }
    const intent = state.beginProvisionIntent({ ...bindingBase, marker, taskName });
    if (plan.created && !intent.fresh) throw unresolvedProvisionIntent();
    let result;
    try {
      result = await applyProvisionedChannel(guild, plan);
    } catch (error) {
      if (plan.needsTopic && intent.fresh && topicPatchOutcome(error) === 'rejected') {
        state.clearRefusedProvisionIntent(intent);
      }
      throw error;
    }
    // A newly created channel can only supply a qualified cutoff after Discord returns its ID.
    if (result.created) intakeCutoff = await readAdoptionCutoff(result.channel, result.channel.id, client.user);
    const binding = state.bind({ ...bindingBase, channelId: result.channel.id, generation }, { intakeCutoff, intakeCutoffDetail: 'provisioned binding adoption cutoff' });
    state.completeProvisionIntent(provider, nativeId, result.channel.id, conductorId);
    if (legacyMetadata) await migrateLegacyTopic({ state, channel: result.channel, binding, token });
    print({ created: result.created, adopted: result.adopted, legacy: Boolean(legacyMetadata), migrated: Boolean(legacyMetadata), bound: true, marker: result.channel.topic, conductorId, repoKey, channelId: result.channel.id,
      url: `https://discord.com/channels/${config.guildId}/${result.channel.id}`, binding: state.getBinding(result.channel.id), intent });
  } catch (error) {
    hadBodyFailure = true;
    throw error;
  } finally {
    await completeCommandCleanup([
      () => client?.destroy(),
      () => state.close()
    ], hadBodyFailure);
  }
}

function provision(args) {
  const { stateDir, provisionLock } = pathsFor(args);
  if (process.env.DISCORD_SURFACE_PROVISION_LOCK_HELD === '1') return provisionInternal(args);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const forwarded = Object.entries(args).flatMap(([key, value]) => value === true ? [`--${key}`] : [`--${key}`, String(value)]);
  const result = spawnSync('lockf', ['-t', '0', '-k', provisionLock, process.execPath, cliPath, 'provision-run', ...forwarded], {
    stdio: 'inherit',
    env: { ...process.env, DISCORD_SURFACE_PROVISION_LOCK_HELD: '1' }
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
return { migrationRequested, categoryFor, provisionInternal, provision };
}

module.exports = { createProvisionCommands };
