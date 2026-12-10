'use strict';

const { caughtError } = require('./recovery-fetch');
const { assertPublicThread, autoEnrollmentCutoff, isAutoEnrollableThread } = require('./thread-enrollment');

async function scanBoundParent(gateway, { binding, marker }, epoch, signal, wait) {
  const { channelId, guildId } = binding;
  const deadline = Date.now() + gateway.recoveryTimeoutMs;
  try {
    const parent = await wait(() => gateway.client.channels.fetch(channelId), signal, deadline);
    const { ChannelType } = require('discord.js');
    if (parent?.type !== ChannelType.GuildText || parent.id !== channelId || parent.guildId !== guildId ||
        typeof parent.threads?.fetchActive !== 'function') return;
    const { threads } = await wait(() => parent.threads.fetchActive(), signal, deadline);
    if (signal.aborted || !gateway.isCurrentLifecycle(epoch)) return;
    const { operatorId } = gateway.state.requireConfig();
    for (const thread of threads.values()) {
      if (thread.parentId !== channelId || thread.archived !== false ||
          !isAutoEnrollableThread(gateway.state, thread, operatorId)) continue;
      try {
        const cutoff = autoEnrollmentCutoff(thread.id, marker, null);
        if (!cutoff) continue;
        assertPublicThread(thread, binding, thread.id, gateway.client.user);
        gateway.state.enrollThread({ threadId: thread.id, parentChannelId: channelId, guildId, adoptionCutoff: cutoff }, binding);
      } catch (error) {
        gateway.logger(`startup thread enrollment for ${thread.id} failed: ${caughtError(error).message}`);
      }
    }
  } catch (error) {
    if (gateway.isCurrentLifecycle(epoch)) {
      gateway.logger(`startup thread scan for ${channelId} failed: ${caughtError(error).message}`);
    }
  }
}

async function scanStartupThreads(gateway, boundParents, epoch, wait) {
  if (!boundParents.length || !gateway.isCurrentLifecycle(epoch) || typeof gateway.client.channels?.fetch !== 'function') return;
  const controller = new AbortController();
  gateway.controllers.add(controller);
  const scan = Promise.all(boundParents.map(parent => scanBoundParent(gateway, parent, epoch, controller.signal, wait)));
  gateway.inFlight.add(scan);
  try {
    await scan;
  } finally {
    gateway.controllers.delete(controller);
    gateway.inFlight.delete(scan);
  }
}

module.exports = { scanStartupThreads };
