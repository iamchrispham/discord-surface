'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/town-hall-journal/index.js',
  'discord-surface town-hall journal build is missing; run npm run build before starting'
);
