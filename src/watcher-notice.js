'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

module.exports = loadRuntimeBuild(
  require, __filename, '../dist/watcher-notice.js',
  'discord-surface watcher notice build is missing; run npm run build before starting'
);
