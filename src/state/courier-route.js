'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/courier-route/index.js',
  'discord-surface courier route build is missing; run npm run build before starting'
);
