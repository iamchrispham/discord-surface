'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/decision-canonical.js',
  'decision-canonical build is missing; run npm run build first'
);
