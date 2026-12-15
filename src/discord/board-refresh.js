'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/discord/board-refresh.js',
  'discord-surface board refresh transport build is missing; run npm run build before starting'
);
