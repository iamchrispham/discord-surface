'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/forwarded-message.js',
  'discord-surface forwarded message build is missing; run npm run build before starting'
);
