'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/agent-completion.js',
  'discord-surface agent completion state build is missing; run npm run build before starting'
);
