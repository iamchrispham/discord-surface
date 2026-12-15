'use strict';

const assert = require('node:assert/strict');

setTimeout(() => process.exit(98), 30_000).unref();

if (process.argv[2] === 'run') {
  const { EventEmitter } = require('node:events');
  const { ChannelType } = require('discord.js');
  const custody = require('../../src/cli/runtime-custody');
  custody.acquireHeldLockUntilAvailable = async () => ({ release: async () => {} });
  const { DiscordGateway } = require('../../src/discord');
  const client = new EventEmitter();
  client.user = { id: 'fixture-bot' };
  client.channels = {
    fetch: async id => ({
      id, guildId: 'guild-1', type: ChannelType.GuildText, topic: '',
      permissionsFor: () => ({ has: () => true }),
      messages: { fetch: async () => [] }
    })
  };
  const login = Promise.withResolvers();
  const started = Promise.withResolvers();
  client.login = () => {
    process.send({ login: true });
    return login.promise;
  };
  client.destroy = async () => {};
  globalThis.fetch = async () => assert.fail('unexpected Discord request');

  const HOUR = 3_600_000;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let wall = Date.now();
  let elapsed = 0;
  let hourly;
  globalThis.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [wall])); }
    static now() { return wall; }
  };
  Object.defineProperty(performance, 'now', { value: () => elapsed });
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== HOUR) return realSetTimeout(callback, delay, ...args);
    assert.equal(hourly, undefined, 'only one hourly timer can be live');
    hourly = { callback, unref() {} };
    return hourly;
  };
  globalThis.clearTimeout = timer => {
    if (timer && timer === hourly) hourly = undefined;
    else realClearTimeout(timer);
  };

  let gateway;
  const lines = [];
  class SimulatedGateway extends DiscordGateway {
    constructor(options) {
      super({ ...options, client, fetchHistory: async () => [],
        recoveryOptions: { ordinaryNativePreflight: async () => true },
        logger: line => lines.push(line) });
      gateway = this;
    }
    async start(...args) {
      await super.start(...args);
      started.resolve();
    }
  }
  require.cache[require.resolve('../../src/discord')].exports.DiscordGateway = SimulatedGateway;

  process.on('message', async ({ action, events = [], hours }) => {
    try {
      if (action === 'exit') {
        process.exit(0);
      } else if (action === 'ready') {
        login.resolve();
        await started.promise;
      } else if (action === 'reject-login') {
        login.reject(new Error('fixture login rejected'));
        process.channel.unref();
        return;
      } else if (action === 'advance') {
        for (let tick = 0; tick < hours; tick++) {
          wall += HOUR;
          elapsed += HOUR;
          const timer = hourly;
          hourly = undefined;
          timer?.callback();
        }
      } else if (action === 'stop') await gateway.stop();
      for (const event of events) client.emit(event, 0);
      process.send({ lines: lines.slice(), timer: !!hourly, time: new Date().toISOString() });
    } catch (error) {
      process.send({ error: error.stack });
    }
  });
}
