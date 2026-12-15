'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/discord/handoff-fence.js',
  'discord-surface handoff fence build is missing; run npm run build before starting'
);
