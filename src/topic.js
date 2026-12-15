'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/topic.js',
  'discord-surface topic build is missing; run npm run build before starting'
);
