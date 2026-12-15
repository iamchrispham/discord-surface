const { loadRuntimeBuild } = require('../runtime-build');

const { CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX, ORDINARY_RECEIPT_KINDS } = loadRuntimeBuild(
  require, __filename, '../../dist/ordinary/constants.js',
  'discord-surface ordinary constants build is missing; run npm run build before starting'
);
module.exports = { CLAUDE_ENDPOINT_UNAVAILABLE_PREFIX, ORDINARY_RECEIPT_KINDS };
