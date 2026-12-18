'use strict';

const { ChannelType, Client, Message, PermissionFlagsBits, PermissionsBitField, RateLimitError, REST, Routes } = require('discord.js');
const { watchPermissionUpdates, cacheThreadPermissions } = require('./refused-thread-permission-cache');
const { captureForwarded, forwardedFromRawMessage } = require('../forwarded-message');
const { wrappedTransport } = require('./rate-limit-wait');

function createRefusedThreadRest(gateway) {
  if (!(gateway.client instanceof Client)) return null;
  const { makeRequest: gatewayTransport, ...options } = gateway.client.rest.options;
  const makeRequest = wrappedTransport(gatewayTransport) ?? gatewayTransport;
  return new REST({ ...options, rejectOnRateLimit: () => true, retries: 0,
    async makeRequest(url, init) {
      const response = await makeRequest(url, init);
      if (response.status !== 429) return response;
      // The SDK only retains the headers. Discord can also report the pause in the body.
      const rawError = await response.json().catch(() => null);
      const error = new RateLimitError({ url, method: init.method, global: rawError?.global === true });
      throw Object.assign(error, { status: 429, rawError, headers: response.headers });
    }
  }).setToken(gateway.discordToken);
}

function locallyRateLimited(rest, route) {
  if (rest.globalRemaining <= 0 && Date.now() < rest.globalReset) return true;
  const { bucketRoute, majorParameter } = REST.generateRouteData(route, 'GET');
  const hash = rest.hashes.get(`GET:${bucketRoute}`)?.value ?? `Global(GET:${bucketRoute})`;
  return rest.handlers.get(`${hash}:${majorParameter}`)?.localLimited === true;
}

function qualificationPermissions(parent, guild, member, botId) {
  const roles = new Set([guild.id, ...member.roles]);
  const permissions = new PermissionsBitField(guild.roles.filter(role => roles.has(role.id)).map(role => BigInt(role.permissions)));
  if (botId === guild.owner_id || permissions.has(PermissionFlagsBits.Administrator)) {
    return new PermissionsBitField(PermissionsBitField.All);
  }
  const overwrites = parent.permission_overwrites;
  const everyone = overwrites.filter(entry => entry.id === guild.id);
  const matchingRoles = overwrites.filter(entry => entry.id !== guild.id && roles.has(entry.id));
  const matchingMember = overwrites.filter(entry => entry.id === botId);
  for (const group of [everyone, matchingRoles, matchingMember]) {
    permissions.remove(group.map(entry => BigInt(entry.deny))).add(group.map(entry => BigInt(entry.allow)));
  }
  return permissions;
}

function createRefusedThreadTransport(gateway, binding, signal, assertCurrent, rest, onOptionalError) {
  const { client } = gateway;
  const get = (route, extra = {}) => {
    assertCurrent();
    // The SDK allocates its delay before applying rejectOnRateLimit.
    if (locallyRateLimited(rest, route)) throw new Error('Discord rate limit postponed the thread request');
    return rest.get(route, { ...extra, signal: extra.signal ? AbortSignal.any([signal, extra.signal]) : signal });
  };
  let channelLookup;
  let refreshPermissions;
  async function fetchChannel(id) {
    assertCurrent();
    if (!rest) return client.channels.fetch(id, { force: true, signal });
    const cachedGuild = client.guilds.cache.get(binding.guildId);
    const updates = cachedGuild && watchPermissionUpdates(client, binding, cachedGuild, id, signal);
    const data = await get(Routes.channel(id));
    if (data.id !== id || data.type !== ChannelType.PublicThread || data.guild_id !== binding.guildId || data.parent_id !== binding.channelId) return null;
    assertCurrent();
    const channel = client.channels._add(data);
    if (!channel || data.thread_metadata?.locked) return channel;
    const parent = await get(Routes.channel(binding.channelId));
    if (parent.id !== binding.channelId || parent.guild_id !== binding.guildId || parent.type !== ChannelType.GuildText) return null;
    const guild = await get(Routes.guild(binding.guildId));
    const botId = client.user.id;
    const member = await get(Routes.guildMember(binding.guildId, botId));
    assertCurrent();
    const fresh = Object.create(channel);
    fresh.permissionsFor = () => qualificationPermissions(parent, guild, member, botId);
    refreshPermissions = () => {
      if (!signal.aborted && gateway.client === client && cachedGuild && !updates.superseded &&
          client.guilds.cache.get(cachedGuild.id) === cachedGuild) {
        cacheThreadPermissions(client, cachedGuild, parent, guild, member, botId);
      }
    };
    return fresh;
  }

  return {
    fetchChannel: id => (channelLookup ??= fetchChannel(id)),
    refreshPermissions: () => refreshPermissions?.(),
    prepareHistoryMessage(message) {
      if (!rest || !message?.client) return message;
      const client = { rest: { get: async (route, options) => {
        try { return await get(route, options); }
        catch (error) { onOptionalError?.(error); throw error; }
      } } };
      return { ...message, client };
    },
    async fetchHistory(channel, options) {
      assertCurrent();
      if (!rest || gateway.fetchHistoryInjected) return gateway.fetchHistory(channel, options);
      const { limit, after } = options;
      const query = new URLSearchParams({ limit, ...(after ? { after } : {}) });
      const messages = await get(Routes.channelMessages(channel.id), { query });
      return messages.map(data => {
        const message = new Message(client, data);
        captureForwarded(message, forwardedFromRawMessage(data));
        return message;
      });
    }
  };
}

module.exports = { createRefusedThreadRest, createRefusedThreadTransport };
