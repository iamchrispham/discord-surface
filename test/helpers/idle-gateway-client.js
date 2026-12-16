'use strict';

const { EventEmitter } = require('node:events');
const { ChannelType } = require('discord.js');

function idleGatewayOptions({ state, dispatch, react, send, logger }) {
  const client = new EventEmitter();
  const channel = id => ({
    id, guildId: 'guild', type: ChannelType.GuildText, topic: '',
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => ({ react }) },
    send: async payload => {
      send?.(id, payload);
      return { id: '999999' };
    }
  });
  client.user = { id: 'bot' };
  client.channels = { fetch: async id => channel(id) };
  client.login = async () => {};
  client.destroy = async () => {};
  client.rest = { get: async () => ({ threads: [] }) };
  return {
    channel, client,
    options: {
      state, client, logger, fetchHistory: async () => [],
      interactionFetch: async () => { throw new Error('Unexpected network request'); },
      recoveryOptions: {
        codexSessionRoot: state.getBinding('1000')?.workspace ?? require('node:path').dirname(state.dbPath),
        ordinaryNativePreflight: async binding => !['1010', '1011', '1012', '1013', '1014'].includes(binding.channelId)
      },
      providers: { codex: {
        dispatch: dispatch ?? (async () => ({ status: 'not_submitted', error: new Error('Synthetic owner unavailable') })),
        observe: async () => null
      } }
    }
  };
}

module.exports = { idleGatewayOptions };
