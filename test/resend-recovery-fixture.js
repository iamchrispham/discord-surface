'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBindingWakeController, GATEWAY_CAPABILITIES } = require('../src/cli');
const { createRecoveryCommands } = require('../src/cli/recovery-commands');
const { MESSAGE_STATES, READINESS, SurfaceState } = require('../src/state');
const { fixture } = require('./issue-thread-fixture');

const options = { timeout: 8000 };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function tick(t, elapsed) {
  t.mock.timers.tick(elapsed);
  for (let turn = 0; turn < 12; turn++) await flush();
}

async function startGateway(f) {
  const secret = path.join(f.dir, 'fixture.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=fixture-only\n', { mode: 0o600 });
  f.client.login = async () => {};
  f.gateway.registerApplicationCommand = async () => {};
  f.gateway.recoverInbound = async () => {
    f.state.markIntakeBoundary(f.parent.id, READINESS.READY);
    return { state: READINESS.READY, ready: true };
  };
  await f.gateway.start(secret);
}

function obstruct(f, id) {
  assert.equal(f.state.acceptDiscordMessage({
    id, channelId: f.parent.id, guildId: 'guild', authorId: 'operator', content: 'fixture', isBot: false
  }, { ready: true }).accepted, true);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markUncertain(id, new Error('fixture lost transport confirmation'));
}

function recovery(t, f) {
  const wake = createBindingWakeController({
    getGateway: () => f.gateway, isReady: () => f.gateway.ready, isTransportReady: () => f.gateway.transportReady
  });
  t.after(() => wake.stop());
  let deliverWake = false;
  let response;
  const { recover } = createRecoveryCommands({
    required: (args, key) => args[key], GATEWAY_CAPABILITIES,
    openState: () => ({ paths: {}, state: new SurfaceState(f.state.dbPath) }),
    print: result => { response = result; },
    requestGatewayRecovery() {
      if (deliverWake) wake.request();
      return { requested: deliverWake };
    }
  });
  return { wake, approve(id, signalDelivered = false) {
    deliverWake = signalDelivered;
    recover({ 'message-id': id, resolution: 'not_submitted' });
    assert.equal(response.gatewayWake.requested, signalDelivered);
    assert.equal(response.state, MESSAGE_STATES.ACCEPTED);
  } };
}

function setup(t, { realWatch = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const scheduled = t.mock.method(globalThis, 'setTimeout');
  let onChange;
  if (!realWatch) t.mock.method(fs, 'watch', (_directory, listener) => {
    onChange = listener;
    return { on() {}, close() {} };
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture-receipt' }));
  const f = fixture(t);
  f.ready();
  return { f, scheduled, notice: () => onChange('change', 'surface.sqlite-wal'), ...recovery(t, f) };
}

const ids = f => f.dispatched.map(message => message.id);

module.exports = { ids, obstruct, options, setup, startGateway, tick };
