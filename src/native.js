'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/native.js',
  'discord-surface native build is missing; run npm run build before starting'
);
