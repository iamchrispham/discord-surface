'use strict';

const fs = require('node:fs');
const { SurfaceState } = require('../src/state');
const { DiscordGateway } = require('../src/discord');

const [dbPath, exitDuring] = process.argv.slice(2);
setTimeout(() => process.exit(124), 5000).unref();
const state = new SurfaceState(dbPath);

function exit() {
  fs.writeSync(1, `exited during ${exitDuring}\n`);
  process.exit(0);
}

const gateway = new DiscordGateway({
  state, providers: {}, logger: () => {},
  client: { user: { id: 'bot' }, on() {}, channels: {
    fetch(id) {
      if (exitDuring === 'lookup') exit();
      return {
        id, guildId: 'guild', type: 0, isThread: () => false,
        permissionsFor: () => ({ has: () => true }), send: exit
      };
    }
  } }
});
gateway.started = gateway.ready = gateway.transportReady = true;
gateway.startDecisionRecovery(undefined, null, true).catch(() => { process.exitCode = 1; });
