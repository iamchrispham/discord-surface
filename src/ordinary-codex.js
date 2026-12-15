'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/ordinary-codex.js',
  'discord-surface ordinary Codex build is missing; run npm run build before starting'
);
