'use strict';

const { caughtError, discordRateLimit } = require('./recovery-fetch');
const { discardHeldThread, heldThreadTrigger, pruneHeldThreads } = require('./held-thread-enrollment');
const {
  autoEnrollmentBindingCutoff, autoEnrollmentCutoff, enrollPublicThread, isAutoEnrollableThread, ThreadQualificationError
} = require('./thread-enrollment');

function canDiscoverThreads(gateway) {
  return typeof gateway.client.channels?.fetch === 'function' && typeof gateway.client.rest?.get === 'function';
}

function needsThreadDiscovery(gateway, binding) {
  return binding?.active &&
    (gateway.overflowThreadDiscoveries.has(binding.channelId) ||
      (binding.generation > 1 && gateway.discoveredThreadGenerations.get(binding.channelId) !== binding.generation));
}

function skipThreadDiscovery(gateway, binding, reason) {
  const { channelId, generation } = binding;
  if (binding.active) gateway.discoveredThreadGenerations.set(channelId, generation);
  if (gateway.overflowThreadDiscoveries.delete(channelId)) {
    gateway.logger(`thread discovery for ${channelId} skipped: ${reason}`);
  }
}

const activeListings = new WeakMap();

function listActiveThreads(gateway, guildId, signal, deadline, wait) {
  const { Routes } = require('discord.js');
  let guilds = activeListings.get(gateway);
  if (!guilds) activeListings.set(gateway, guilds = new Map());
  let controller;
  return wait(() => {
    const existing = guilds.get(guildId);
    if (existing && (existing.retryAt === null || Date.now() < existing.retryAt)) return existing.response;
    if (signal.aborted) throw signal.reason;

    controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    const listing = { retryAt: null, response: null };
    listing.response = Promise.resolve().then(async () => {
      requestSignal.throwIfAborted();
      const { threads } = await gateway.client.rest.get(Routes.guildActiveThreads(guildId), { signal: requestSignal });
      requestSignal.throwIfAborted();
      return Map.groupBy(threads, thread => thread?.parent_id);
    }).catch(error => {
      const delay = discordRateLimit(error)?.retryAfterMs;
      if (delay > 0) listing.retryAt = Date.now() + delay;
      throw error;
    }).finally(() => {
      // Only the REST promise can release the guild slot. A caller's timeout can finish before that promise.
      if (listing.retryAt === null) guilds.delete(guildId);
    });
    guilds.set(guildId, listing);
    return listing.response;
  }, signal, deadline, () => controller?.abort());
}

async function scanBoundParent(gateway, { binding, marker }, epoch, signal, deadline, wait, listThreads, discovered) {
  const { channelId, guildId } = binding;
  const current = () => !signal.aborted && gateway.isCurrentLifecycle(epoch) && gateway.isCurrentBinding(binding);
  const overflow = gateway.overflowThreadDiscoveries.get(channelId);
  const complete = () => {
    gateway.discoveredThreadGenerations.set(channelId, binding.generation);
    if (gateway.overflowThreadDiscoveries.get(channelId) === overflow) {
      gateway.overflowThreadDiscoveries.delete(channelId);
    }
  };
  try {
    const threads = (await listThreads(guildId)).get(channelId);
    if (!current()) return;
    if (!threads?.length) {
      complete();
      return;
    }
    const parent = await wait(() => gateway.client.channels.fetch(channelId, { force: true }), signal, deadline);
    const { ChannelType } = require('discord.js');
    if (!current()) return;
    if (parent?.type !== ChannelType.GuildText || parent.id !== channelId || parent.guildId !== guildId) {
      throw new Error(`Discord thread discovery could not resolve bound text channel ${channelId}`);
    }
    const { operatorId } = gateway.state.requireConfig();
    const transition = gateway.state.getThreadBindingTransition(binding);
    let failure;
    for (const raw of threads) {
      if (!current()) return;
      if (Date.now() >= deadline) return failure || new Error(`Discord thread discovery deadline exceeded for ${channelId}`);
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
      if (!isAutoEnrollableThread(gateway.state, thread, operatorId)) {
        if (typeof thread.id === 'string') discardHeldThread(gateway, thread.id, channelId);
        continue;
      }
      try {
        const trigger = heldThreadTrigger(gateway, thread.id, binding, transition);
        const cutoff = autoEnrollmentCutoff(thread.id, marker, trigger, transition);
        if (!cutoff) continue;
        const enrollment = await enrollPublicThread(gateway.state, gateway.client, channelId, thread.id, signal, cutoff, {
          binding, parent, thread, operatorId, discoveryHistory: true
        });
        discovered?.push(enrollment);
        gateway.retryStaleEnrollment({ thread, binding });
      } catch (error) {
        if (error instanceof ThreadQualificationError && current()) discardHeldThread(gateway, thread.id, channelId);
        else failure ||= caughtError(error);
        gateway.logger(`Discord thread discovery enrollment for ${thread.id} failed: ${caughtError(error).message}`);
      }
    }
    if (!failure && current()) complete();
    return failure;
  } catch (error) {
    if (gateway.isCurrentLifecycle(epoch)) {
      gateway.logger(`Discord thread discovery for ${channelId} failed: ${caughtError(error).message}`);
    }
    return caughtError(error);
  }
}

async function scanEnrollmentParents(gateway, boundParents, epoch, signal, deadline, wait, discovered = null) {
  if (!boundParents.length || !gateway.isCurrentLifecycle(epoch) || !canDiscoverThreads(gateway)) return;
  const guildListings = new Map();
  const listThreads = guildId => {
    if (!guildListings.has(guildId)) {
      guildListings.set(guildId, listActiveThreads(gateway, guildId, signal, deadline, wait));
    }
    return guildListings.get(guildId);
  };
  const results = await Promise.all(boundParents.map(parent =>
    scanBoundParent(gateway, parent, epoch, signal, deadline, wait, listThreads, discovered)));
  return results.find(Boolean);
}

async function scanStartupThreads(gateway, boundParents, epoch, wait) {
  if (!gateway.isCurrentLifecycle(epoch)) return;
  try { pruneHeldThreads(gateway); }
  catch (error) { gateway.logger(`startup held thread cleanup failed: ${caughtError(error).message}`); }
  if (!boundParents.length || !canDiscoverThreads(gateway)) return;
  const controller = new AbortController();
  gateway.controllers.add(controller);
  const scan = scanEnrollmentParents(gateway, boundParents, epoch, controller.signal,
    Date.now() + gateway.recoveryTimeoutMs, wait);
  gateway.inFlight.add(scan);
  try {
    await scan;
  } finally {
    gateway.controllers.delete(controller);
    gateway.inFlight.delete(scan);
  }
}

function discoverPendingThreads(gateway, scope, epoch, signal, deadline, wait, discovered) {
  if (signal.aborted || !gateway.isCurrentLifecycle(epoch)) return;
  const parents = [];
  const canDiscover = canDiscoverThreads(gateway);
  for (const binding of gateway.state.listBindings()) {
    if (scope && !scope.has(binding.channelId)) continue;
    if (!needsThreadDiscovery(gateway, binding) || !gateway.isCurrentBinding(binding)) continue;
    if (!gateway.overflowThreadDiscoveries.has(binding.channelId) &&
        autoEnrollmentBindingCutoff(gateway.state.getThreadBindingTransition(binding)) === '0') {
      gateway.discoveredThreadGenerations.set(binding.channelId, binding.generation);
      continue;
    }
    if (!canDiscover) {
      skipThreadDiscovery(gateway, binding, 'Discord thread listing is unavailable');
      continue;
    }
    const marker = gateway.state.ensureAutoEnrollmentMarker(binding.channelId, gateway.autoEnrollmentSince);
    if (marker) parents.push({ binding, marker });
    else skipThreadDiscovery(gateway, binding, 'no discovery marker');
  }
  if (!parents.length) return;
  return scanEnrollmentParents(gateway, parents, epoch, signal, deadline, wait, discovered).then(error => {
    if (error || signal.aborted || !gateway.isCurrentLifecycle(epoch)) return error;
    const superseded = parents.find(({ binding }) => {
      const current = gateway.state.getBinding(binding.channelId);
      return current?.active && current.generation !== binding.generation;
    });
    if (superseded) return new Error(`Discord thread discovery for ${superseded.binding.channelId} needs the successor binding`);
  });
}

module.exports = { canDiscoverThreads, discoverPendingThreads, needsThreadDiscovery, scanEnrollmentParents, scanStartupThreads, skipThreadDiscovery };
