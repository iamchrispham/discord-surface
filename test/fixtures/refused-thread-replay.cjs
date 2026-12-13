'use strict';

const fs = require('node:fs');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../../src/discord');
const { SurfaceState } = require('../../src/state');

const [db, secret] = process.argv.slice(2);
const deadline = setTimeout(() => process.exit(75), 20_000);
const state = new SurfaceState(db);
const channels = new Map(['1000', '2000'].map(id => [id, {
  id, guildId: 'guild', parentId: id === '2000' ? '1000' : null,
  type: id === '2000' ? ChannelType.PublicThread : ChannelType.GuildText,
  permissionsFor: () => ({ has: () => true })
}]));
const gateway = new DiscordGateway({
  state,
  client: {
    user: { id: 'bot' }, on() {}, off() {}, async login() {}, async destroy() {},
    channels: { async fetch(id) { return channels.get(id); } }
  },
  providers: { codex: {
    async dispatch() { throw new Error('Unexpected native dispatch before the replay commits'); },
    async observe() { throw new Error('Unexpected native observation before the replay commits'); }
  } },
  async fetchHistory() { return []; }
});
const accept = state.acceptDiscordMessage.bind(state);
state.acceptDiscordMessage = (event, options) => {
  const result = accept(event, options);
  if (options?.replayRefused && result.accepted) {
    fs.writeSync(1, `interrupted replay after accepting ${event.id}\n`);
    process.exit(74);
  }
  return result;
};

gateway.start(secret).then(async () => {
  await gateway.stop();
  state.close();
  clearTimeout(deadline);
}).catch(error => {
  fs.writeSync(2, String(error.stack || error));
  process.exit(76);
});
