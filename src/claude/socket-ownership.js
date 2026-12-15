'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/claude/socket-ownership.js',
  'discord-surface Claude socket ownership build is missing; run npm run build before starting'
);
