'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ChannelType, Routes } = require('discord.js');
const { fixture, SUCCESSOR } = require('./issue-thread-fixture');

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-13T16:00:00Z') });
  const f = fixture(t, { timeoutMs: 1000 });
  const { secretFile } = f.state.requireConfig();
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  const calls = {};
  const record = (kind, key) => {
    const group = calls[kind] ??= {};
    group[key] = (group[key] ?? 0) + 1;
  };
  t.mock.method(globalThis, 'fetch', async (_url, { method } = {}) => {
    record('http', method);
    return method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ id: 'fixture-receipt' });
  });
  async function ready() { await f.listeners.get('shardReady')(0); }
  f.client.login = ready;
  f.state.ensureAutoEnrollmentMarker(f.parent.id, '1999');
  f.child.archived = true;
  f.child.ownerId = 'operator';
  const actualFetch = f.client.channels.fetch;
  f.client.channels.fetch = async (id, options) => {
    const channel = f.channels.get(id);
    const parentId = channel?.parentId ?? id;
    const kind = options?.force ? 'parentDetails' : channel?.isThread() ? 'threadLookup' : 'parentLookup';
    record(kind, `${channel?.guildId}/${parentId}`);
    return actualFetch(id, options);
  };
  function observe(channel) {
    const fetch = channel.messages.fetch;
    channel.messages.fetch = async options => {
      record('history', `${channel.guildId}/${channel.parentId ?? channel.id}`);
      return fetch(options);
    };
  }
  observe(f.parent);
  observe(f.child);
  const activeThreads = guildId => ({ threads: [...f.channels.values()]
    .filter(channel => channel.isThread() && channel.guildId === guildId && !channel.archived)
    .map(thread => ({ id: thread.id, type: thread.type, guild_id: thread.guildId, parent_id: thread.parentId,
      owner_id: thread.ownerId, thread_metadata: { archived: thread.archived, locked: thread.locked } })) });
  const changes = () => f.state.db.prepare('SELECT total_changes() AS count').get().count;
  let priorWrites = changes();
  const observeFixture = {
    ...f,
    activeThreads,
    list: async guildId => activeThreads(guildId),
    start: () => f.gateway.start(secretFile),
    disconnect: () => f.listeners.get('shardReconnecting')(0),
    ready,
    resume: () => f.listeners.get('shardResume')(0),
    bindParent(parent) {
      f.state.bind({ channelId: parent.id, guildId: parent.guildId, provider: 'codex', nativeId: SUCCESSOR,
        workspace: f.dir }, { intakeCutoff: '0' });
      f.state.ensureAutoEnrollmentMarker(parent.id, '1999');
    },
    addChannel(id, type, parent = null) {
      const channel = f.makeChannel(id, type);
      if (parent) Object.assign(channel, { parentId: parent.id, guildId: parent.guildId, ownerId: 'operator' });
      f.channels.set(id, channel);
      f.histories.set(id, []);
      observe(channel);
      return channel;
    },
    async drain() {
      await new Promise(setImmediate);
      while (f.gateway.inFlight.size) await Promise.allSettled([...f.gateway.inFlight]);
      await f.gateway.consumer.waitForNativeWork();
      await f.gateway.consumer.waitForReceipts();
    },
    measure() {
      const nextWrites = changes();
      const result = { calls: { ...calls }, writes: nextWrites - priorWrites,
        enrolled: f.state.listThreadEnrollments().filter(thread => thread.active).length,
        dispatched: f.dispatched.map(message => message.id) };
      for (const key of Object.keys(calls)) delete calls[key];
      priorWrites = nextWrites;
      return result;
    }
  };
  f.client.rest = { async get(route, request) {
    const guildId = route.split('/')[2];
    assert.equal(route, Routes.guildActiveThreads(guildId));
    record('listing', guildId);
    return observeFixture.list(guildId, request);
  } };
  return observeFixture;
}

module.exports = { setup };
