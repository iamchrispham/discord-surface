'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/process-owner-evidence.js',
  'discord-surface process owner evidence build is missing; run npm run build before starting'
);
