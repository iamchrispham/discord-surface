'use strict';

const { loadRuntimeBuild } = require('../runtime-build');

module.exports = loadRuntimeBuild(require, __filename, '../../dist/state/agent-request-withdrawal.js');
