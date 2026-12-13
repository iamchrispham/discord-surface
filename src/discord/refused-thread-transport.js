'use strict';

const { ChannelType, Client, Message, PermissionFlagsBits, PermissionsBitField, REST, Routes } = require('discord.js');

function createRefusedThreadRest(gateway) {
  if (!(gateway.client instanceof Client)) return null;
  return new REST({ ...gateway.client.rest.options, rejectOnRateLimit: () => true, retries: 0 }).setToken(gateway.discordToken);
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

function createRefusedThreadTransport(gateway, binding, signal, assertCurrent, rest) {
  const { client } = gateway;
  const get = (route, extra = {}) => {
    assertCurrent();
    // The SDK allocates its delay before applying rejectOnRateLimit.
    if (locallyRateLimited(rest, route)) throw new Error('Discord rate limit postponed the thread request');
    return rest.get(route, { ...extra, signal });
  };
  let channelLookup;
  async function fetchChannel(id) {
    assertCurrent();
    if (!rest) return client.channels.fetch(id, { force: true, signal });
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
    return fresh;
  }

  return {
    fetchChannel: id => (channelLookup ??= fetchChannel(id)),
    async fetchHistory(channel, options) {
      assertCurrent();
      if (!rest || gateway.fetchHistoryInjected) return gateway.fetchHistory(channel, options);
      const { limit, after } = options;
      const query = new URLSearchParams({ limit, ...(after ? { after } : {}) });
      const messages = await get(Routes.channelMessages(channel.id), { query });
      return messages.map(data => new Message(client, data));
    }
  };
}

module.exports = { createRefusedThreadRest, createRefusedThreadTransport };
