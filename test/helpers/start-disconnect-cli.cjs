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

const mode = process.env.GATEWAY_START_CLOSE_FIXTURE;
const close = () => client.emit('shardDisconnect', { code: 4014, reason: 'Disallowed intents' }, 7);
const recover = DiscordGateway.prototype.recoverInbound;
DiscordGateway.prototype.recoverInbound = function (signal, reason, ...args) {
  if (reason === 'startup' && (mode === 'reconnectable' || mode === 'terminal')) {
    const { pathsFor } = require('../../src/cli');
    const { pid } = pathsFor({ 'state-dir': process.argv[4] });
    assert.ok(fs.existsSync(pid), 'run should publish its pid before recovery');
    if (mode === 'reconnectable') client.emit('shardReconnecting', 7);
    else {
      close();
      client.emit('shardReady', 7);
    }
  }
  return recover.call(this, signal, reason, ...args);
};

if (mode.startsWith('registration-')) {
  client.application = { commands: {
    async fetch() {
      client.emit('shardDisconnect', { code: 4014, reason: `Blocked\n${'x'.repeat(300)}` }, 7);
      if (mode === 'registration-signal') process.emit('SIGTERM');
      return [];
    },
    async create(command) { return { ...command, id: 'fixture-command' }; }
  } };
  client.destroy = async () => {
    assert.deepEqual(client.eventNames(), []);
    process.stdout.write('client destroyed after listeners were removed\n');
    if (mode === 'registration-stop-error') throw new Error('simulated destroy failure');
  };
}

if (mode === 'reconnectable') {
  const reconcile = DiscordGateway.prototype.reconcilePending;
  const recoverTransport = DiscordGateway.prototype.recoverTransport;
  const wake = Promise.withResolvers();
  let wakePasses = 0;
  DiscordGateway.prototype.recoverTransport = async function (reason, ...args) {
    if (reason !== 'ordinary-bind') return recoverTransport.call(this, reason, ...args);
    wakePasses += 1;
    try {
      const result = await recoverTransport.call(this, reason, ...args);
      wake.resolve(result);
      return result;
    } catch (error) {
      wake.reject(error);
      throw error;
    }
  };
  let observedStartup = false;
  DiscordGateway.prototype.reconcilePending = async function (...args) {
    const result = await reconcile.apply(this, args);
    if (observedStartup) return result;
    observedStartup = true;
    assert.equal(this.started, true);
    assert.equal(this.transportReady, false);
    setImmediate(async () => {
      try {
        process.emit('SIGUSR2');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(wakePasses, 0);
        client.emit('shardReady', 7);
        await this.reconnectPromise;
        assert.equal((await wake.promise).ready, true);
        assert.equal(wakePasses, 1);
        assert.equal(this.transportReady, true);
        assert.equal(this.state.getBinding('1000').readiness, 'ready');
        assert.equal(this.state.getIntakeWatermark('1000').state, 'ready');
        process.stdout.write('recovered after disconnected startup\n');
        process.emit('SIGTERM');
      } catch (error) {
        process.stderr.write(`${error.stack}\n`);
        process.exit(2);
      }
    });
    return result;
  };
}

if (mode.startsWith('running-')) {
  const reconcile = DiscordGateway.prototype.reconcilePending;
  client.destroy = async () => {
    assert.equal(client.listenerCount('shardDisconnect'), 0);
    client.emit('shardDisconnect', { code: 1000, reason: 'destroy' }, 7);
    process.stdout.write('client destroyed after listeners were removed\n');
    if (mode === 'running-stop-error') {
      setInterval(() => {}, 1000);
      throw new Error('simulated destroy failure');
    }
  };
  let scheduled = false;
  DiscordGateway.prototype.reconcilePending = async function (...args) {
    const result = await reconcile.apply(this, args);
    if (scheduled) return result;
    scheduled = true;
    setImmediate(() => {
      assert.ok(this.started && !this.starting);
      if (mode === 'running-signal') {
        process.once('SIGTERM', close);
        process.send('running');
        return;
      }
      close();
      if (mode === 'running-final') {
        client.emit('shardDisconnect', { code: 4004, reason: 'Authentication failed' }, 8);
        process.emit('SIGINT');
      }
    });
    return result;
  };
}
