'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/town-hall-child.js',
  'discord-surface town-hall child build is missing; run npm run build before starting'
);
