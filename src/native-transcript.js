'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/native-transcript.js',
  'discord-surface native transcript build is missing; run npm run build before starting'
);
