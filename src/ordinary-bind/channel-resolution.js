'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/ordinary-bind/channel-resolution.js',
  'discord-surface channel resolution build is missing; run npm run build before starting'
);
