'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/interaction.js',
  'discord-surface interaction state build is missing; run npm run build before starting'
);
