'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/decision.js',
  'discord-surface decision state build is missing; run npm run build before starting'
);
