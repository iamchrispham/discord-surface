'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/discord-interaction.js',
  'discord-surface interaction build is missing; run npm run build before starting'
);
