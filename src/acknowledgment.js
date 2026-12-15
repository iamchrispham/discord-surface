'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/acknowledgment.js',
  'discord-surface acknowledgment build is missing; run npm run build before starting'
);
