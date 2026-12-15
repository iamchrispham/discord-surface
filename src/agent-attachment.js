'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/agent-attachment.js',
  'discord-surface agent attachment build is missing; run npm run build before starting'
);
