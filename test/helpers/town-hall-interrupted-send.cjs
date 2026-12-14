'use strict';

const { SurfaceState } = require('../../src/state');
const { parseArgs } = require('../../src/cli');
const { createTownHallCommands } = require('../../src/cli/town-hall-commands');

const deadline = setTimeout(() => process.exit(124), 10_000);
const { command, args } = parseArgs(process.argv.slice(2));
const run = createTownHallCommands({
  required: (flags, name) => flags[name],
  openState: () => ({ state: new SurfaceState(args.db, { machineIdReader: () => 'machine-a' }) }),
  print: result => process.send({ result })
});

run(command, args, { fetchImpl: async (url, options) => {
  const [, channelId] = /\/channels\/(\d+)\/messages$/.exec(url);
  if (channelId === '900' && process.env.DISCORD_217_INTERRUPT_ROOM !== '1') {
    return { ok: true, json: async () => ({ id: '7999' }) };
  }
  process.send({ channelId, nonce: JSON.parse(options.body).nonce });
  await new Promise(() => {});
} }).then(() => { clearTimeout(deadline); process.disconnect(); });
