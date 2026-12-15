'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/board-refresh.js',
  'discord-surface board refresh build is missing; run npm run build before starting'
);
