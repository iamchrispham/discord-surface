'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/agent-presentation.js',
  'discord-surface agent presentation build is missing; run npm run build before starting'
);
