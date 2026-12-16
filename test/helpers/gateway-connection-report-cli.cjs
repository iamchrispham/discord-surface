'use strict';

const assert = require('node:assert/strict');

setTimeout(() => process.exit(98), 30_000).unref();

if (process.argv[2] === 'run') {
  const { EventEmitter } = require('node:events');
  const { ChannelType } = require('discord.js');
  const custody = require('../../src/cli/runtime-custody');
  custody.acquireHeldLockUntilAvailable = async () => ({ release: async () => {} });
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
  const scheduled = require('../../src/scheduled-callback');
  const scheduleTimeout = scheduled.scheduleTimeout;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let wall = Date.now();
  let elapsed = 0;
  let hourly;
  let retry;
  scheduled.scheduleTimeout = (label, callback, delay, logger) => {
    if (label !== 'Discord Gateway connection report retry') return scheduleTimeout(label, callback, delay, logger);
    assert.equal(retry, undefined, 'only one report retry can be live');
    retry = { callback, due: elapsed + delay, unref() {} };
    return retry;
  };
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
    else if (timer && timer === retry) retry = undefined;
    else realClearTimeout(timer);
  };
  function advanceRetry(ms) {
    elapsed += ms;
    wall += ms;
    if (retry?.due <= elapsed) {
      const timer = retry;
      retry = undefined;
      timer.callback();
    }
  }

  const { DiscordGateway } = require('../../src/discord');
  let gateway;
  let refuseReportRead = process.env.DISCORD_718_FIXTURE_REPORT_READ_BLOCKED === '1';
  let refuseReportSave = false;
  const lines = [];
  class SimulatedGateway extends DiscordGateway {
    constructor(options) {
      super({ ...options, client, fetchHistory: async () => [],
        recoveryOptions: { ordinaryNativePreflight: async () => true },
        logger: line => lines.push(line) });
      gateway = this;
      const db = this.state.db;
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        if (refuseReportRead && sql === 'SELECT value FROM meta WHERE key=?') throw new Error('database is locked');
        if (refuseReportSave && sql.startsWith('INSERT INTO meta')) throw new Error('database is locked');
        return prepare(sql);
      };
    }
    async start(...args) {
      await super.start(...args);
      started.resolve();
    }
  }
  require.cache[require.resolve('../../src/discord')].exports.DiscordGateway = SimulatedGateway;

  process.on('message', async ({ action, events = [], hours, ms, readsBlocked, savesBlocked, at }) => {
    try {
      if (at !== undefined) wall = at;
      if (readsBlocked !== undefined) refuseReportRead = readsBlocked;
      if (savesBlocked !== undefined) refuseReportSave = savesBlocked;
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
      } else if (action === 'advance-retry') advanceRetry(ms);
      else if (action === 'thread-deadline') {
        const binding = gateway.state.getBinding('1000');
        gateway.state.enrollThread({ threadId: '2000', parentChannelId: '1000', guildId: 'guild-1', adoptionCutoff: '100' }, binding);
        gateway.state.markThreadBoundary('2000', 'unavailable', 'Discord recovery deadline: fixture', null, null, binding);
      } else if (action === 'fail-busy-immediately') gateway.state.db.exec('PRAGMA busy_timeout = 0');
      else if (action === 'stop') await gateway.stop();
      for (const event of events) client.emit(event, 0);
      process.send({ lines: lines.slice(), timer: !!hourly, retry: !!retry, time: new Date().toISOString() });
    } catch (error) {
      process.send({ error: error.stack });
    }
  });
}
