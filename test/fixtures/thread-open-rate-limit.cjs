'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ChannelType, Client, Routes } = require('discord.js');
const { SurfaceState, RECOVERY_LIMITS } = require('../../src/state');

const { DISCORD_812_RETRY_MS, DISCORD_812_TRACE } = process.env;
const retryMs = Number(DISCORD_812_RETRY_MS);
assert.ok(retryMs > 0 && DISCORD_812_TRACE);
const record = event => fs.appendFileSync(DISCORD_812_TRACE, `${JSON.stringify({ event, at: performance.now() })}\n`);
const memberRoute = Routes.threadMembers('2000', '3000');
let adds = 0;

Client.prototype.login = async function (token) {
  assert.equal(token, 'fixture-token');
  this.rest.setToken(token);
  this.rest.options.api = 'https://fixture.invalid';
  this.rest.options.offset = 0;
  this.rest.options.makeRequest = async (url, { method }) => {
    assert.equal(url, `https://fixture.invalid/v10${memberRoute}`);
    if (method === 'GET') return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 });
    assert.equal(method, 'PUT');
    record('put');
    return ++adds === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': String(retryMs / 1000) } })
      : new Response(null, { status: 204 });
  };
  const thread = {
    id: '2000', parentId: '1000', guildId: '4000', type: ChannelType.PublicThread,
    archived: false, permissionsFor: () => ({ has: () => true }),
    members: { fetch: () => this.rest.get(memberRoute), add: () => this.rest.put(memberRoute) }
  };
  this.channels.fetch = async id => {
    assert.equal(id, thread.id);
    return thread;
  };
  record('login');
};

const destroy = Client.prototype.destroy;
Client.prototype.destroy = async function () {
  await destroy.call(this);
  record('client-destroyed');
};

const close = SurfaceState.prototype.close;
SurfaceState.prototype.close = function () {
  assert.equal(this.dbPath, path.join(path.dirname(DISCORD_812_TRACE), 'surface.sqlite'));
  close.call(this);
  record('store-closed');
};

process.once('beforeExit', () => record('before-exit'));
process.once('exit', () => record('exit'));
setTimeout(() => process.exit(124), RECOVERY_LIMITS.timeoutMs + retryMs + 5000).unref();
