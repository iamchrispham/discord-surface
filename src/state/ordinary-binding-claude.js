'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

const {
  CLAUDE_PROVIDERS,
  CLAUDE_HARNESSES,
  createOrdinaryClaudeBindingHandlers
} = loadRuntimeBuild(
  require, __filename, '../../dist/state/ordinary-binding-claude.js',
  'discord-surface ordinary Claude binding build is missing; run npm run build before starting'
);
module.exports = { CLAUDE_PROVIDERS, CLAUDE_HARNESSES, createOrdinaryClaudeBindingHandlers };
