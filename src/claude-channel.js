'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/claude-channel.js',
  'discord-surface Claude channel build is missing; run npm run build before starting'
);
