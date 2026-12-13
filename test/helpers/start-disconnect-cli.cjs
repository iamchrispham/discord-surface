'use strict';

const { EventEmitter } = require('node:events');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../../src/discord');

setTimeout(() => process.exit(99), 20_000).unref();
if (process.argv[2] === 'run') {
  const reofferModule = require('../../src/cli/claude-submitted-reoffer');
  const createReoffer = reofferModule.createClaudeSubmittedReoffer;
  reofferModule.createClaudeSubmittedReoffer = (...args) => {
    const reoffer = createReoffer(...args);
    const run = reoffer.run;
    reoffer.run = (...runArgs) => {
      process.send({ phase: 'wake' });
      return run(...runArgs);
    };
    return reoffer;
  };
  const client = new EventEmitter();
  const channel = {
    id: '1000', guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => [] }
  };
  client.user = { id: 'bot-1' };
  client.channels = { fetch: async () => channel };
  client.login = async () => {};
  client.destroy = async () => process.send({ phase: 'destroy' });
  DiscordGateway.prototype.createClient = () => client;

  const startup = Promise.withResolvers();
  const reconnect = Promise.withResolvers();
  process.on('message', action => {
    if (action === 'early') {
      client.emit('shardDisconnect', {}, 0);
      client.emit('shardReady', 0);
      startup.resolve();
    }
    if (action === 'down') {
      client.emit('shardDisconnect', {}, 0);
      startup.resolve();
    }
    if (action === 'ready') client.emit('shardReady', 0);
    if (action === 'release') reconnect.resolve();
  });

  const start = DiscordGateway.prototype.start;
  DiscordGateway.prototype.start = async function (...args) {
    await start.apply(this, args);
    if (process.env.DISCORD_692_CLI_MODE === 'before wake attaches') client.emit('shardDisconnect', {}, 0);
    process.send({ phase: 'started', started: this.started, transport: this.transportReady });
  };
  const recover = DiscordGateway.prototype.recoverInbound;
  DiscordGateway.prototype.recoverInbound = async function (signal, reason, ...args) {
    process.send({ phase: 'recover', reason });
    if (reason === 'startup' && process.env.DISCORD_692_CLI_MODE !== 'before wake attaches') await startup.promise;
    if (reason === 'reconnect' && !signal.aborted) {
      signal.addEventListener('abort', reconnect.resolve, { once: true });
      try { await reconnect.promise; }
      finally { signal.removeEventListener('abort', reconnect.resolve); }
    }
    return recover.call(this, signal, reason, ...args);
  };
  const reconcile = DiscordGateway.prototype.reconcilePending;
  DiscordGateway.prototype.reconcilePending = async function (...args) {
    process.send({ phase: 'reconcile', transport: this.transportReady });
    return reconcile.apply(this, args);
  };
  const onReady = Object.getOwnPropertyDescriptor(DiscordGateway.prototype, 'onReady');
  if (onReady) throw new Error('fixture expects an instance ready callback');
  Object.defineProperty(DiscordGateway.prototype, 'onReady', {
    set(callback) {
      Object.defineProperty(this, 'onReady', { value: () => {
        process.send({ phase: 'ready', transport: this.transportReady });
        callback?.();
      } });
    }
  });
}
