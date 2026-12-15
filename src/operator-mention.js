'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/operator-mention.js',
  'discord-surface operator mention build is missing; run npm run build before starting'
);
