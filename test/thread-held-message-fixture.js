'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Routes } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { staticConductorMarker } = require('../src/topic');
const { fixture, SUCCESSOR } = require('./issue-thread-fixture');

function setup(t, recoveryOptions = {}, bindingFields = {}, markerId = '2010', bindingOptions) {
  t.mock.method(globalThis, 'fetch', async (_url, { method } = {}) => method === 'PUT'
    ? new Response(null, { status: 204 })
    : Response.json({ id: 'simulated-discord-receipt' }));
  const f = fixture(t, recoveryOptions, bindingFields, bindingOptions);
  const secret = path.join(f.dir, 'unused.secret');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=disposable-test-token\n', { mode: 0o600 });
  f.child.ownerId = 'operator';
  f.state.ensureAutoEnrollmentMarker(f.parent.id, markerId);
  if (bindingFields.conductorId) f.parent.topic = staticConductorMarker({ provider: 'codex', ...bindingFields });
  f.client.login = async () => {};
  const logs = [];
  const calls = { listings: 0 };
  let active = [f.child];
  f.client.rest = { async get(route) {
    assert.equal(route, Routes.guildActiveThreads('guild'));
    calls.listings++;
    return { threads: active.map(thread => ({
      id: thread.id, type: thread.type, guild_id: thread.guildId, parent_id: thread.parentId, owner_id: thread.ownerId,
      thread_metadata: { archived: thread.archived, locked: thread.locked }
    })) };
  } };

  const opened = [];
  t.after(async () => {
    for (const { gateway, state } of opened.reverse()) {
      await gateway.stop();
      state.close();
    }
  });
  function reopen() {
    const state = new SurfaceState(path.join(f.dir, 'surface.sqlite'), { requireCurrentSchema: true });
    const gateway = new DiscordGateway({
      state, client: f.client, logger: line => logs.push(line),
      providers: { codex: {
        async dispatch(message) {
          f.dispatched.push(message);
          recordNativeAcknowledgment(state, {
            provider: 'codex', messageId: message.id, nativeId: message.nativeId, generation: message.generation
          });
          return { status: 'submitted' };
        },
        async observe() { return { text: 'thread answer' }; }
      } },
      recoveryOptions: { ordinaryNativePreflight: async binding => ({
        file: path.join(f.dir, 'fixture.jsonl'), sessionId: binding.nativeId, threadId: binding.nativeId, workspace: binding.workspace
      }), ...recoveryOptions }
    });
    opened.push({ gateway, state });
    return { state, gateway, start: () => gateway.start(secret) };
  }
  return { ...f, logs, calls, reopen, setActive: threads => { active = threads; } };
}

async function drain({ gateway }) {
  await Promise.all([...gateway.inFlight]);
  await gateway.reconcilePending(new Date().toISOString(), { allowPaused: true, readyOnly: true });
  await gateway.consumer.waitForNativeWork();
  await gateway.consumer.waitForReceipts();
}

function setMessages(f, ...ids) {
  const messages = ids.map(id => f.message(id));
  f.histories.set(f.child.id, messages);
  return messages;
}

function failChildLookup(f) {
  const fetch = f.client.channels.fetch;
  f.client.channels.fetch = async id => {
    if (id === f.child.id) throw new Error('simulated enrollment lookup failure');
    return fetch(id);
  };
  return () => { f.client.channels.fetch = fetch; };
}

async function leaveHeld(f, ...messages) {
  const first = f.reopen();
  await first.start();
  const restore = failChildLookup(f);
  for (const message of messages) first.gateway.boundMessage(message);
  await drain(first);
  restore();
  return first;
}

module.exports = { setup, drain, setMessages, failChildLookup, leaveHeld, SUCCESSOR };
