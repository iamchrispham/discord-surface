'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/agent-message.js',
  'discord-surface agent message build is missing; run npm run build before starting'
);
