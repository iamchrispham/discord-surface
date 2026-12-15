'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/town-hall-publication/index.js',
  'discord-surface town-hall publication build is missing; run npm run build before starting'
);
