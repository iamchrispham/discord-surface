const { RECOVERY_LIMITS } = require('../state');
const { readSecret, requireInstalled, waitForRecoveryOperation } = require('../discord');
const { enrollPublicThread } = require('../discord/thread-enrollment');
const { isDeletedChannelError } = require('../discord/recovery-fetch');
const { withRateLimitWait, withRequestSignal } = require('../discord/rate-limit-wait');
const { resolveDirectBinding } = require('../direct-post');
const { GATEWAY_CAPABILITIES } = require('../ordinary-bind/constants');
const { scheduleTimeout } = require('../scheduled-callback');
const { completeCommandCleanup } = require('./command-cleanup');
const { printedStoreFlags } = require('./printed-command');
const { archiveAfterDelivery } = require('./ticket-thread-archive');
const { OPERATOR_MEMBERSHIP, addTicketThreadOperator, sendWithAuthority } = require('./ticket-thread-operator');
const {
  assertTicketThreadBindingCurrent: assertStillBound, claimTicketOpen, findTicketThread, findTicketThreadById,
  readTicketThreadDelivery, recordTicketThreadArchived,
  recordTicketThreadOpened, releaseTicketOpen
} = require('../state/ticket-threads');

// Leave half of the one-second exit margin for output to drain.
const RETRY_DEADLINE_CLOSE_BUDGET_MS = 500;

async function waitForClientClose(closing, deadline) {
  let timer;
  const expiry = new Promise(resolve => {
    timer = scheduleTimeout('ticket thread close deadline', resolve, Math.max(0, deadline - Date.now()));
  });
  try {
    await Promise.race([closing, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

// The ticket is also the thread name, and Discord trims names and caps them at 100 characters.
function ticketName(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 100 || /\p{Cc}/u.test(value)) {
    throw new Error('--ticket must be 1 to 100 characters with no control characters or surrounding spaces');
  }
  return value;
}

const byDiscordId = (left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1);

function createTicketThreadCommands({ required, openState, print, requestGatewayRecovery, assertOrdinaryPostCaller }) {
async function callerBinding(state, args, dependencies) {
  const channelId = required(args, 'channel-id');
  const candidate = state.getBinding(channelId);
  if (!candidate?.active) throw new Error('ticket threads require an active binding for --channel-id');
  const ordinary = state.isOrdinaryBindingRecord(candidate);
  const binding = resolveDirectBinding(state, { nativeId: required(args, 'native-id'), generation: Number(required(args, 'generation')), channelId, ordinary });
  if (ordinary) await assertOrdinaryPostCaller(state, binding, dependencies);
  return binding;
}

async function openOnDiscord({ state, client, binding, ticket, recorded, discord, signal, deadline, pending }) {
  if (recorded) {
    try {
      // A thread deleted while the Gateway was stopped still has an active enrollment, so ask Discord.
      const thread = await withRequestSignal(signal, () => client.channels.fetch(recorded.threadId));
      // A recorded thread that was never enrolled was made for this ticket, so it is read from its creation.
      const cutoff = state.getThreadEnrollment(recorded.threadId) ? null : recorded.threadId;
      assertStillBound(state, binding);
      const enrollment = await enrollPublicThread(state, client, binding.channelId, recorded.threadId, signal, cutoff, { binding });
      return { thread, threadId: recorded.threadId, created: false, enrollment };
    } catch (error) {
      if (!isDeletedChannelError(error)) throw error;
    }
  }
  const { ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration } = discord;
  const parent = await withRequestSignal(signal, () => client.channels.fetch(binding.channelId));
  if (parent?.type !== ChannelType.GuildText || parent.guildId !== binding.guildId) {
    throw new Error('Ticket threads open only under the bound text channel');
  }
  if (!parent.permissionsFor?.(client.user)?.has(PermissionFlagsBits.CreatePublicThreads)) {
    throw new Error('Opening a ticket thread requires the Create Public Threads permission on the bound channel');
  }
  // An open interrupted after Discord created the thread left it unrecorded, so adopt it rather than make a second one.
  const active = await withRequestSignal(signal, () => parent.threads.fetchActive());
  const orphan = [...active.threads.values()]
    .filter(thread => thread.type === ChannelType.PublicThread && thread.parentId === parent.id && thread.name === ticket &&
      thread.ownerId === client.user?.id)
    .sort(byDiscordId)[0];
  assertStillBound(state, binding);
  let thread = orphan;
  if (!thread) {
    if (signal?.aborted) throw new Error('Ticket thread open stopped before creating the thread');
    pending.createUnresolved = true;
    try {
      thread = await sendWithAuthority(client, { method: 'POST', route: discord.Routes.threads(parent.id), signal, deadline,
        assertBound: () => assertStillBound(state, binding) }, () => parent.threads.create({
        name: ticket, type: ChannelType.PublicThread, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek, reason: `Ticket ${ticket}`
      }));
    } catch (error) {
      // Only a 4xx answer proves Discord created nothing, and a lost or failed request may still have made the thread.
      if (error?.status >= 400 && error?.status < 500) pending.createUnresolved = false;
      throw error;
    }
    pending.createUnresolved = false;
  }
  recordTicketThreadOpened(state, binding, { ticket, threadId: thread.id, created: !orphan });
  const enrollment = await enrollPublicThread(state, client, binding.channelId, thread.id, signal, thread.id, { binding });
  return { thread, threadId: thread.id, created: !orphan, enrollment };
}

async function threadOpen(args, dependencies = {}) {
  const { paths, state } = openState(args);
  const { onAddRetryDeadline } = dependencies;
  const install = dependencies.requireInstalled || requireInstalled;
  const controller = new AbortController();
  const stop = () => controller.abort();
  let client;
  let claim = null;
  let closeDeadline;
  const pending = { createUnresolved: false };
  let hadBodyFailure = false;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const ticket = ticketName(required(args, 'ticket'));
    const binding = await callerBinding(state, args, dependencies);
    claim = claimTicketOpen(state, binding.channelId, ticket);
    const recorded = findTicketThread(state, binding.channelId, ticket);
    const wasActive = Boolean(recorded && state.getThreadEnrollment(recorded.threadId)?.active);
    const discord = install('discord.js');
    client = withRateLimitWait(new discord.Client({ intents: [discord.GatewayIntentBits.Guilds], rest: { timeout: RECOVERY_LIMITS.timeoutMs } }));
    const deadline = Date.now() + RECOVERY_LIMITS.timeoutMs;
    const config = state.requireConfig();
    await waitForRecoveryOperation(() => client.login((dependencies.readSecret || readSecret)(config.secretFile)), controller.signal, deadline, stop);
    const opened = await waitForRecoveryOperation(() => openOnDiscord({ state, client, binding, ticket, recorded, discord, signal: controller.signal, deadline, pending }),
      controller.signal, deadline, stop);
    const reused = wasActive && opened.threadId === recorded.threadId;
    const gatewayWake = reused ? null : (dependencies.requestGatewayRecovery || requestGatewayRecovery)(paths, {
      requiredCapability: GATEWAY_CAPABILITIES.threadEnrollmentRecoveryWake
    });
    const latest = findTicketThreadById(state, binding.channelId, opened.threadId);
    if (latest?.nativeId !== binding.nativeId || latest?.provider !== binding.provider || latest?.generation !== binding.generation) {
      recordTicketThreadOpened(state, binding, { ticket, threadId: opened.threadId, created: false });
    }
    const operatorMembership = await addTicketThreadOperator(client, opened.thread, config.operatorId, discord, {
      signal: controller.signal, deadline, assertBound: () => assertStillBound(state, binding),
      onAddRetryDeadline: onAddRetryDeadline && (() => {
        closeDeadline = deadline + RETRY_DEADLINE_CLOSE_BUDGET_MS;
        onAddRetryDeadline();
      })
    });
    const result = { ticket, threadId: opened.threadId, parentChannelId: binding.channelId, created: opened.created,
      enrollment: opened.enrollment, gatewayWake, operatorMembership };
    (dependencies.print || print)(result);
    return result;
  } catch (error) {
    hadBodyFailure = true;
    throw error;
  } finally {
    const closeAfterStore = closeDeadline !== undefined;
    const storeCleanup = [
      // A create with no known outcome keeps the ticket locked until this process is gone, and the next open adopts.
      () => claim && !pending.createUnresolved && releaseTicketOpen(state, claim),
      () => state.close()
    ];
    await completeCommandCleanup([
      () => controller.abort(),
      () => process.off('SIGINT', stop),
      () => process.off('SIGTERM', stop),
      ...(closeAfterStore ? storeCleanup : []),
      () => {
        const closing = client?.destroy();
        return closeAfterStore ? waitForClientClose(closing, closeDeadline) : closing;
      },
      ...(closeAfterStore ? [] : storeCleanup)
    ], hadBodyFailure);
  }
}

async function threadArchive(args, dependencies = {}) {
  const { state } = openState(args);
  const install = dependencies.requireInstalled || requireInstalled;
  const controller = new AbortController();
  const stop = () => controller.abort();
  let client;
  let hadBodyFailure = false;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const threadId = required(args, 'thread-id');
    const binding = await callerBinding(state, args, dependencies);
    const opened = findTicketThreadById(state, binding.channelId, threadId);
    if (!opened) throw new Error('Thread was not opened as a ticket thread under this binding');
    if (opened.provider !== binding.provider || opened.nativeId !== binding.nativeId || opened.generation !== binding.generation) {
      throw new Error('Thread was not opened by this session and binding generation, so open the ticket again to take it over');
    }
    const discord = install('discord.js');
    client = withRateLimitWait(new discord.Client({ intents: [discord.GatewayIntentBits.Guilds], rest: { timeout: RECOVERY_LIMITS.timeoutMs } }));
    const deadline = Date.now() + RECOVERY_LIMITS.timeoutMs;
    const config = state.requireConfig();
    await waitForRecoveryOperation(() => client.login((dependencies.readSecret || readSecret)(config.secretFile)), controller.signal, deadline, stop);
    const outcome = await archiveAfterDelivery({
      signal: controller.signal,
      deliveryWaitMs: dependencies.deliveryWaitMs,
      storeFlags: printedStoreFlags(args),
      readDelivery: () => {
        assertStillBound(state, binding);
        return readTicketThreadDelivery(state, binding, threadId);
      },
      fetchThread: async () => {
        const thread = await waitForRecoveryOperation(waitSignal => withRequestSignal(waitSignal, () => client.channels.fetch(threadId, { force: true })),
          controller.signal, deadline, stop);
        if (thread?.id !== threadId || thread.type !== discord.ChannelType.PublicThread ||
            thread.parentId !== binding.channelId || thread.guildId !== binding.guildId) {
          throw new Error('Thread must be a public thread under the bound channel');
        }
        if (!thread.permissionsFor?.(client.user)?.has(discord.PermissionFlagsBits.ManageThreads)) {
          throw new Error('Archiving a ticket thread requires the Manage Threads permission');
        }
        return thread;
      },
      setArchived: thread => waitForRecoveryOperation(() => {
        assertStillBound(state, binding);
        return sendWithAuthority(client, { method: 'PATCH', route: discord.Routes.channel(threadId), action: 'archive', signal: controller.signal,
          deadline, assertBound: () => assertStillBound(state, binding) }, () => thread.setArchived(true, `Ticket ${opened.ticket} closed`));
      }, controller.signal, deadline, stop)
    });
    if (outcome.archived) recordTicketThreadArchived(state, binding, opened);
    else assertStillBound(state, binding);
    const result = { ticket: opened.ticket, threadId, parentChannelId: binding.channelId, ...outcome };
    (dependencies.print || print)(result);
    return result;
  } catch (error) {
    hadBodyFailure = true;
    throw error;
  } finally {
    await completeCommandCleanup([
      () => controller.abort(),
      () => process.off('SIGINT', stop),
      () => process.off('SIGTERM', stop),
      () => client?.destroy(),
      () => state.close()
    ], hadBodyFailure);
  }
}

return { threadArchive, threadOpen };
}

module.exports = { OPERATOR_MEMBERSHIP, createTicketThreadCommands };
