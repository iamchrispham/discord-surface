'use strict';
// Preloaded after store-open-preload.cjs: at the runtime's first step toward Discord, the start variables a child it starts would inherit.
const fs = require('node:fs');
const { isMainThread } = require('node:worker_threads');

const record = process.env.DISCORD_SURFACE_TEST_ENV_RECORD;
if (record && isMainThread) {
  const { prototype } = require('../../src/discord').DiscordGateway;
  const { createClient } = prototype;
  prototype.createClient = function (...args) {
    const { DISCORD_SURFACE_LOCK_HELD = null, DISCORD_SURFACE_STORE_CHECKED = null } = process.env;
    fs.writeFileSync(record, JSON.stringify({ DISCORD_SURFACE_LOCK_HELD, DISCORD_SURFACE_STORE_CHECKED }));
    return createClient.apply(this, args);
  };
}
