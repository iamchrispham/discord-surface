'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../../dist/state/watcher-notice.js',
  'discord-surface watcher notice state build is missing; run npm run build before starting'
);
