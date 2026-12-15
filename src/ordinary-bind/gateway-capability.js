'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/ordinary-bind/gateway-capability.js',
  'discord-surface Gateway capability build is missing; run npm run build before starting'
);
