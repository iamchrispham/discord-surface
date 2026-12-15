'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/discord/decision.js',
  'discord-surface decision Gateway build is missing; run npm run build before starting'
);
