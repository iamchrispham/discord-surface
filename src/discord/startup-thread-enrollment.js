'use strict';

const { caughtError } = require('./recovery-fetch');
const { autoEnrollmentBindingCutoff, autoEnrollmentCutoff, enrollPublicThread, isAutoEnrollableThread } = require('./thread-enrollment');

function listActiveThreads(client, guildId, signal, deadline, wait) {
  const { Routes } = require('discord.js');
  const request = new AbortController();
  const requestSignal = AbortSignal.any([signal, request.signal]);
  return wait(async () => {
    const { threads } = await client.rest.get(Routes.guildActiveThreads(guildId), { signal: requestSignal });
    return Map.groupBy(threads, thread => thread?.parent_id);
  }, signal, deadline, () => request.abort());
}

async function scanBoundParent(gateway, { binding, marker }, epoch, signal, deadline, wait, listThreads) {
  const { channelId, guildId } = binding;
  try {
    const threads = (await listThreads(guildId)).get(channelId);
    if (!threads?.length || signal.aborted || !gateway.isCurrentLifecycle(epoch) || !gateway.isCurrentBinding(binding)) return;
    const parent = await wait(() => gateway.client.channels.fetch(channelId, { force: true }), signal, deadline);
    const { ChannelType } = require('discord.js');
    if (parent?.type !== ChannelType.GuildText || parent.id !== channelId || parent.guildId !== guildId ||
        !gateway.isCurrentLifecycle(epoch) || !gateway.isCurrentBinding(binding)) return;
    const { operatorId } = gateway.state.requireConfig();
    const bindingCutoff = autoEnrollmentBindingCutoff(gateway.state.getThreadBindingTransition(binding));
    for (const raw of threads) {
      if (signal.aborted || !gateway.isCurrentLifecycle(epoch) || !gateway.isCurrentBinding(binding)) return;
      if (raw.thread_metadata?.archived !== false ||
          (typeof raw.id === 'string' && gateway.state.getBinding(raw.id)?.active)) continue;
      const thread = {
        id: raw.id, type: raw.type, ownerId: raw.owner_id, parentId: raw.parent_id,
        guildId: raw.guild_id === undefined ? guildId : raw.guild_id,
        locked: raw.thread_metadata.locked,
        isThread: () => true,
        // Discord resolves a public thread's channel permissions through its parent.
        permissionsFor: user => parent.permissionsFor?.(user)
      };
      if (!isAutoEnrollableThread(gateway.state, thread, operatorId)) continue;
      try {
        const cutoff = autoEnrollmentCutoff(thread.id, marker, null, bindingCutoff);
        if (!cutoff) continue;
        await enrollPublicThread(gateway.state, gateway.client, channelId, thread.id, signal, cutoff, {
          binding, parent, thread
        });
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
  if (!boundParents.length || !gateway.isCurrentLifecycle(epoch) || typeof gateway.client.channels?.fetch !== 'function' ||
      typeof gateway.client.rest?.get !== 'function') return;
  const controller = new AbortController();
  const deadline = Date.now() + gateway.recoveryTimeoutMs;
  const guildListings = new Map();
  const listThreads = guildId => {
    if (!guildListings.has(guildId)) {
      guildListings.set(guildId, listActiveThreads(gateway.client, guildId, controller.signal, deadline, wait));
    }
    return guildListings.get(guildId);
  };
  gateway.controllers.add(controller);
  const scan = Promise.all(boundParents.map(parent =>
    scanBoundParent(gateway, parent, epoch, controller.signal, deadline, wait, listThreads)));
  gateway.inFlight.add(scan);
  try {
    await scan;
  } finally {
    gateway.controllers.delete(controller);
    gateway.inFlight.delete(scan);
  }
}

module.exports = { scanStartupThreads };
