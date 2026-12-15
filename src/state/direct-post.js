'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

const { createDirectPostHandlers, queryDirectPostRows, DIRECT_POST_OUTCOMES } = loadRuntimeBuild(
  require, __filename, '../../dist/state/direct-post.js',
  'discord-surface direct post state build is missing; run npm run build before starting'
);
module.exports = { createDirectPostHandlers, queryDirectPostRows, DIRECT_POST_OUTCOMES };
