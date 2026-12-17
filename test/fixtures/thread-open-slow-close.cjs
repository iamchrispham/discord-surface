'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { SurfaceState } = require('../../src/state');
const { TICKET_THREAD_RECEIPT_KINDS } = require('../../src/state/ticket-threads');

const trace = process.env.DISCORD_812_TRACE;
const record = event => fs.appendFileSync(trace, `${JSON.stringify({ event, at: performance.now() })}\n`);
const discordRequire = createRequire(require.resolve('discord.js'));
const wsRequire = createRequire(discordRequire.resolve('@discordjs/ws'));
const wsModule = wsRequire('ws');
const { WebSocket } = wsModule;

class SlowClosePeer {
  static OPEN = WebSocket.OPEN;
  readyState = WebSocket.OPEN;

  constructor(url) {
    assert.equal(new URL(url).hostname, 'fixture.invalid');
    setImmediate(() => {
      this.onopen();
      this.onmessage({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
    });
  }

  send(data) {
    if (JSON.parse(data).op !== 2) return;
    setImmediate(() => this.onmessage({
      data: JSON.stringify({ op: 0, t: 'READY', s: 1,
        d: { session_id: 'fixture-session', resume_gateway_url: 'wss://fixture.invalid' } })
    }));
  }

  close(code) {
    assert.equal(code, 1000);
    record('ws-close-request');
    setTimeout(() => {
      this.readyState = WebSocket.CLOSED;
      record('ws-close-response');
      this.onclose({ code });
    }, 1800);
  }
}

wsModule.WebSocket = SlowClosePeer;
const { WebSocketShard, WebSocketShardStatus } = discordRequire('@discordjs/ws');
wsModule.WebSocket = WebSocket;
require('./thread-open-rate-limit.cjs');

const { Client } = require('discord.js');
const login = Client.prototype.login;
Client.prototype.login = async function (token) {
  let session = null;
  const strategy = {
    options: { version: 10, encoding: 'json', gatewayInformation: { url: 'wss://fixture.invalid' },
      helloTimeout: 3000, readyTimeout: 3000, shardCount: 1, token, intents: 1 },
    async waitForIdentify() {},
    async retrieveSessionInfo() { return session; },
    async updateSessionInfo(_id, value) { session = value; }
  };
  const shard = new WebSocketShard(strategy, 0);
  await shard.connect();
  assert.equal(shard.status, WebSocketShardStatus.Ready);
  this.ws._ws = { destroy: options => shard.destroy(options) };
  await login.call(this, token);
};

const close = SurfaceState.prototype.close;
SurfaceState.prototype.close = function () {
  const release = this.db.prepare('SELECT 1 FROM receipts WHERE kind = ?').get(TICKET_THREAD_RECEIPT_KINDS.OPEN_RELEASED);
  if (release) record('claim-released');
  close.call(this);
};
