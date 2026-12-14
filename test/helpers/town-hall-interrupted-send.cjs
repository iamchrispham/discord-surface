'use strict';

const assert = require('node:assert/strict');
const { BindingError, StateCorruptError, SurfaceState, discordNonce } = require('../../src/state');
const { parseArgs } = require('../../src/cli');
const { createTownHallCommands } = require('../../src/cli/town-hall-commands');
const { CHILD_POST, TownHallChildPosts } = require('../../dist/state/town-hall-journal/child-posts');

const deadline = setTimeout(() => process.exit(124), 20_000);
process.once('disconnect', () => process.exit(0));
const open = db => new SurfaceState(db, { machineIdReader: () => 'machine-a' });

function holdChild(db, journalKey, packetId) {
  const state = open(db);
  try {
    const posts = new TownHallChildPosts({ BindingError, StateCorruptError, discordNonce }, state,
      state.getTownHallBroadcast(journalKey));
    const { claimed, post } = posts.reserve(packetId);
    assert.equal(claimed, true);
    const started = posts.start(packetId, post.attemptId, Date.now);
    assert.equal(started.post.state, CHILD_POST.IN_FLIGHT);
    process.send({ packetId, attemptId: post.attemptId });
  } finally { state.close(); }
}

if (process.argv[2] === 'hold-child') {
  holdChild(...process.argv.slice(3));
} else {
  const { command, args } = parseArgs(process.argv.slice(2));
  const run = createTownHallCommands({
    required: (flags, name) => flags[name],
    openState: () => ({ state: open(args.db) }),
    print: result => process.send({ result })
  });

  run(command, args, { fetchImpl: async (url, options) => {
    const [, channelId] = /\/channels\/(\d+)\/messages$/.exec(url);
    if (channelId === '900' && process.env.DISCORD_217_INTERRUPT_ROOM !== '1') {
      return { ok: true, json: async () => ({ id: '7999' }) };
    }
    const mixed = process.env.DISCORD_217_MIXED_SEND;
    if (mixed) {
      const [delivered, knownUnsent, unknown] = mixed.split(',');
      if (channelId === delivered) {
        process.send({ id: '8000', channelId, content: JSON.parse(options.body).content });
        return { ok: true, json: async () => ({ id: '8000' }) };
      }
      if (channelId === knownUnsent) return { ok: false, status: 403, json: async () => ({}) };
      assert.equal(channelId, unknown);
    }
    process.send({ channelId, nonce: JSON.parse(options.body).nonce });
    await new Promise(() => {});
  } }).then(() => { clearTimeout(deadline); process.disconnect(); });
}
