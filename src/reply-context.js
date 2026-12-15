'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/reply-context.js',
  'discord-surface reply context build is missing; run npm run build before starting'
);
