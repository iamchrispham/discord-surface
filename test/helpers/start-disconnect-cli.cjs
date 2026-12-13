'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../../src/discord');

setTimeout(() => process.exit(99), 20_000).unref();

const client = new EventEmitter();
const channel = {
  id: '1000', guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
  permissionsFor: () => ({ has: () => true }),
  messages: { fetch: async () => [] }
};
client.user = { id: 'bot-1' };
client.channels = { fetch: async () => channel };
client.login = async () => {};
client.destroy = async () => {};
DiscordGateway.prototype.createClient = () => client;
globalThis.fetch = async () => assert.fail('unexpected Discord request');

const recover = DiscordGateway.prototype.recoverInbound;
DiscordGateway.prototype.recoverInbound = function (signal, reason, ...args) {
  if (reason === 'startup') {
    const { pathsFor } = require('../../src/cli');
    const { pid } = pathsFor({ 'state-dir': process.argv[4] });
    assert.ok(fs.existsSync(pid), 'run should publish its pid before recovery');
    client.emit('shardDisconnect', {}, 0);
    client.emit('shardReady', 0);
  }
  return recover.call(this, signal, reason, ...args);
};
