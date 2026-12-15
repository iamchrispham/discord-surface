'use strict';

const { loadRuntimeBuild } = require('./runtime-build');

const {
  readTextFile,
  resolveAgentAddress,
  requestIdFor,
  resolveDedupeKey,
  resolveDirectBinding,
  runDirectPost,
  runWatcherNoticePost
} = loadRuntimeBuild(
  require, __filename, '../dist/direct-post.js',
  'discord-surface direct post build is missing; run npm run build before starting'
);
module.exports = {
  readTextFile,
  resolveAgentAddress,
  requestIdFor,
  resolveDedupeKey,
  resolveDirectBinding,
  runDirectPost,
  runWatcherNoticePost
};
