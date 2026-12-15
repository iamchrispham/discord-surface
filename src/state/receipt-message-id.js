'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/receipt-message-id.js',
  'discord-surface receipt message id build is missing; run npm run build before starting'
);
