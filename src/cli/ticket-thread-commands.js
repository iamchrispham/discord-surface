const { RECOVERY_LIMITS } = require('../state');
const { readSecret, requireInstalled, waitForRecoveryOperation } = require('../discord');
const { enrollPublicThread } = require('../discord/thread-enrollment');
const { caughtMessage, caughtReader, isDeletedChannelError } = require('../discord/recovery-fetch');
const { resolveDirectBinding } = require('../direct-post');
const { GATEWAY_CAPABILITIES } = require('../ordinary-bind/constants');
const { completeCommandCleanup } = require('./command-cleanup');
const { archiveAfterDelivery } = require('./ticket-thread-archive');
const {
  claimTicketOpen, findTicketThread, findTicketThreadById, readTicketThreadDelivery, recordTicketThreadArchived,
  recordTicketThreadOpened, releaseTicketOpen
} = require('../state/ticket-threads');

// The ticket is also the thread name, and Discord trims names and caps them at 100 characters.
function ticketName(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 100 || /\p{Cc}/u.test(value)) {
    throw new Error('--ticket must be 1 to 100 characters with no control characters or surrounding spaces');
  }
  return value;
}

const byDiscordId = (left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1);

const OPERATOR_MEMBERSHIP = Object.freeze({ ADDED: 'added', ALREADY_MEMBER: 'already-member', NOT_ADDED: 'not-added' });

function notAdded(error) {
  const read = caughtReader(error);
  const status = read('status');
  const message = caughtMessage(error, read);
  if (typeof status === 'number' && !(status >= 500 && status < 600)) {
    return { status: OPERATOR_MEMBERSHIP.NOT_ADDED, reason: message };
  }
  const detail = typeof status === 'number' ? 'Discord returned a server error' : 'No answer from Discord';
  return { status: OPERATOR_MEMBERSHIP.NOT_ADDED,
    reason: `${detail} (${message}), so the operator may or may not be a member. Open the ticket again to check.` };
}

async function isOperatorMember(thread, operatorId) {
  try {
    await thread.members.fetch({ member: operatorId, force: true });
    return true;
  } catch (error) {
    const read = caughtReader(error);
    if (read('status') !== 404 || isDeletedChannelError(error, read)) throw error;
    return false;
  }
}

// Discord lists a thread under its channel only for its members. The notice it posts for the add is refused by intake.
async function addOperator(client, thread, operatorId, { PermissionFlagsBits }, { reopenForOperator, assertCurrent }) {
  if (await isOperatorMember(thread, operatorId)) return { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER };
  if (thread.archived === true && !reopenForOperator) {
    return { status: OPERATOR_MEMBERSHIP.NOT_ADDED,
      reason: 'The thread is archived. Use thread-open with --reopen-for-operator to leave it active and add the operator.' };
  }
  const permissions = thread.permissionsFor?.(client.user);
  if (!permissions?.has(PermissionFlagsBits.SendMessagesInThreads)) {
    return { status: OPERATOR_MEMBERSHIP.NOT_ADDED, reason: 'Adding the operator to the thread requires the Send Messages in Threads permission' };
  }
  if (thread.archived === true) {
    if (thread.locked === true && !permissions.has(PermissionFlagsBits.ManageThreads)) {
      return { status: OPERATOR_MEMBERSHIP.NOT_ADDED, reason: 'Reopening a locked ticket thread requires the Manage Threads permission' };
    }
    assertCurrent();
    thread = await thread.setArchived(false, 'Reopen ticket for operator membership');
    assertCurrent();
    if (thread?.archived !== false) {
      return { status: OPERATOR_MEMBERSHIP.NOT_ADDED, reason: 'Discord did not confirm the thread reopened. Open the ticket again to check.' };
    }
    if (await isOperatorMember(thread, operatorId)) return { status: OPERATOR_MEMBERSHIP.ALREADY_MEMBER };
  }
  assertCurrent();
  await thread.members.add(operatorId);
  return { status: OPERATOR_MEMBERSHIP.ADDED };
}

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

// Every Discord wait can outlast the binding, so each write rechecks the authority checked at the start.
function assertStillBound(state, binding) {
  if (!state.directPostBindingCurrent(binding, null)) throw new Error('The binding changed while the command waited on Discord');
}

async function openOnDiscord({ state, client, binding, ticket, recorded, discord, signal, pending }) {
  if (recorded) {
    try {
      // A thread deleted while the Gateway was stopped still has an active enrollment, so ask Discord.
      const thread = await client.channels.fetch(recorded.threadId);
      // A recorded thread that was never enrolled was made for this ticket, so it is read from its creation.
      const cutoff = state.getThreadEnrollment(recorded.threadId) ? null : recorded.threadId;
      assertStillBound(state, binding);
      const enrollment = await enrollPublicThread(state, client, binding.channelId, recorded.threadId, signal, cutoff);
      return { thread, threadId: recorded.threadId, created: false, enrollment };
    } catch (error) {
      if (!isDeletedChannelError(error)) throw error;
    }
  }
  const { ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration } = discord;
  const parent = await client.channels.fetch(binding.channelId);
  if (parent?.type !== ChannelType.GuildText || parent.guildId !== binding.guildId) {
    throw new Error('Ticket threads open only under the bound text channel');
  }
  if (!parent.permissionsFor?.(client.user)?.has(PermissionFlagsBits.CreatePublicThreads)) {
    throw new Error('Opening a ticket thread requires the Create Public Threads permission on the bound channel');
  }
  // An open interrupted after Discord created the thread left it unrecorded, so adopt it rather than make a second one.
  const active = await parent.threads.fetchActive();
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
      thread = await parent.threads.create({
        name: ticket, type: ChannelType.PublicThread, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek, reason: `Ticket ${ticket}`
      });
    } catch (error) {
      // Only a 4xx answer proves Discord created nothing, and a lost or failed request may still have made the thread.
      if (error?.status >= 400 && error?.status < 500) pending.createUnresolved = false;
      throw error;
    }
    pending.createUnresolved = false;
  }
  assertStillBound(state, binding);
  recordTicketThreadOpened(state, binding, { ticket, threadId: thread.id, created: !orphan });
  const enrollment = await enrollPublicThread(state, client, binding.channelId, thread.id, signal, thread.id);
  return { thread, threadId: thread.id, created: !orphan, enrollment };
}

async function threadOpen(args, dependencies = {}) {
  const { paths, state } = openState(args);
  const install = dependencies.requireInstalled || requireInstalled;
  const controller = new AbortController();
  const stop = () => controller.abort();
  let client;
  let claim = null;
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
    client = new discord.Client({ intents: [discord.GatewayIntentBits.Guilds], rest: { timeout: RECOVERY_LIMITS.timeoutMs } });
    const deadline = Date.now() + RECOVERY_LIMITS.timeoutMs;
    const config = state.requireConfig();
    await waitForRecoveryOperation(() => client.login((dependencies.readSecret || readSecret)(config.secretFile)), controller.signal, deadline, stop);
    const opened = await waitForRecoveryOperation(() => openOnDiscord({ state, client, binding, ticket, recorded, discord, signal: controller.signal, pending }),
      controller.signal, deadline, stop);
    const reused = wasActive && opened.threadId === recorded.threadId;
    const gatewayWake = reused ? null : (dependencies.requestGatewayRecovery || requestGatewayRecovery)(paths, {
      requiredCapability: GATEWAY_CAPABILITIES.threadEnrollmentRecoveryWake
    });
    const latest = findTicketThreadById(state, binding.channelId, opened.threadId);
    if (latest?.nativeId !== binding.nativeId || latest?.provider !== binding.provider || latest?.generation !== binding.generation) {
      assertStillBound(state, binding);
      recordTicketThreadOpened(state, binding, { ticket, threadId: opened.threadId, created: false });
    }
    let operatorMembership;
    try {
      const reopenForOperator = args['reopen-for-operator'] === true || args['reopen-for-operator'] === 'true';
      operatorMembership = await waitForRecoveryOperation(() => addOperator(client, opened.thread, config.operatorId, discord, {
        reopenForOperator,
        assertCurrent: () => {
          controller.signal.throwIfAborted();
          if (Date.now() >= deadline) throw new Error('Ticket thread open deadline exceeded before updating the thread');
          assertStillBound(state, binding);
        }
      }), controller.signal, deadline);
    } catch (error) {
      if (controller.signal.aborted) throw error;
      assertStillBound(state, binding);
      operatorMembership = notAdded(error);
    }
    const result = { ticket, threadId: opened.threadId, parentChannelId: binding.channelId, created: opened.created,
      enrollment: opened.enrollment, gatewayWake, operatorMembership };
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
      // A create with no known outcome keeps the ticket locked until this process is gone, and the next open adopts.
      () => claim && !pending.createUnresolved && releaseTicketOpen(state, claim),
      () => state.close()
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
    client = new discord.Client({ intents: [discord.GatewayIntentBits.Guilds], rest: { timeout: RECOVERY_LIMITS.timeoutMs } });
    const deadline = Date.now() + RECOVERY_LIMITS.timeoutMs;
    const config = state.requireConfig();
    await waitForRecoveryOperation(() => client.login((dependencies.readSecret || readSecret)(config.secretFile)), controller.signal, deadline, stop);
    const outcome = await archiveAfterDelivery({
      signal: controller.signal,
      deliveryWaitMs: dependencies.deliveryWaitMs,
      readDelivery: () => {
        assertStillBound(state, binding);
        return readTicketThreadDelivery(state, binding, threadId);
      },
      fetchThread: async () => {
        const thread = await waitForRecoveryOperation(() => client.channels.fetch(threadId, { force: true }), controller.signal, deadline, stop);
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
        return thread.setArchived(true, `Ticket ${opened.ticket} closed`);
      }, controller.signal, deadline, stop)
    });
    assertStillBound(state, binding);
    if (outcome.archived) recordTicketThreadArchived(state, binding, opened);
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
