'use strict';

const { Events } = require('discord.js');

function watchPermissionUpdates(client, binding, guild, threadId, signal) {
  const parent = guild.channels.cache.get(binding.channelId);
  const overwrites = parent?.permissionOverwrites?.cache.clone();
  let permissionsChanged = false;
  let threadChanged = false;
  const onPacket = ({ t: type, d: data }) => {
    switch (type) {
      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
      case 'THREAD_DELETE':
        threadChanged ||= data.id === threadId;
        break;
      case 'THREAD_LIST_SYNC':
        threadChanged ||= data.guild_id === binding.guildId && (!data.channel_ids || data.channel_ids.includes(binding.channelId));
        break;
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
      case 'CHANNEL_DELETE':
        permissionsChanged ||= data.id === binding.channelId;
        break;
      case 'GUILD_CREATE':
      case 'GUILD_UPDATE':
      case 'GUILD_DELETE':
        permissionsChanged ||= data.id === binding.guildId;
        break;
      case 'GUILD_ROLE_CREATE':
      case 'GUILD_ROLE_UPDATE':
      case 'GUILD_ROLE_DELETE':
        permissionsChanged ||= data.guild_id === binding.guildId;
        break;
      case 'GUILD_MEMBER_ADD':
      case 'GUILD_MEMBER_UPDATE':
      case 'GUILD_MEMBER_REMOVE':
        permissionsChanged ||= data.guild_id === binding.guildId && data.user.id === client.user.id;
        break;
    }
  };
  client.on(Events.Raw, onPacket);
  signal.addEventListener('abort', () => client.off(Events.Raw, onPacket), { once: true });
  return {
    get threadChanged() { return threadChanged; },
    get superseded() {
      const currentParent = guild.channels.cache.get(binding.channelId);
      return permissionsChanged || threadChanged || currentParent !== parent ||
        Boolean(overwrites && !overwrites.equals(currentParent.permissionOverwrites.cache));
    }
  };
}

function cacheThreadPermissions(client, guild, parent, freshGuild, member, botId) {
  const roleIds = new Set([guild.id, ...member.roles]);
  const roles = freshGuild.roles.filter(role => roleIds.has(role.id));
  // These GETs have no common revision. A missing role can mean the member and guild reads straddled a change.
  if (roles.length !== roleIds.size) return;
  for (const role of roles) {
    if (guild.roles.cache.has(role.id)) guild.roles._add({ id: role.id, permissions: role.permissions });
    else guild.roles._add(role);
  }
  guild.ownerId = freshGuild.owner_id;
  guild.members._add({ user: { id: botId }, roles: member.roles });
  const { id, type, guild_id, permission_overwrites } = parent;
  client.channels._add({ id, type, guild_id, permission_overwrites }, guild);
}

module.exports = { watchPermissionUpdates, cacheThreadPermissions };
