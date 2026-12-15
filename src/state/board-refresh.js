'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/board-refresh.js',
  'discord-surface board refresh state build is missing; run npm run build before starting'
);
