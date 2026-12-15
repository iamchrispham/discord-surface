'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

const { createOrdinaryBindingHandlers, hasOrdinaryBindingReceipt, hasOrdinaryPreflightReceipt } = loadRuntimeBuild(
  require, __filename, '../../dist/state/ordinary-binding.js',
  'discord-surface ordinary binding build is missing; run npm run build before starting'
);
module.exports = { createOrdinaryBindingHandlers, hasOrdinaryBindingReceipt, hasOrdinaryPreflightReceipt };
