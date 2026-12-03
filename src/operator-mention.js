'use strict';

try {
  module.exports = require('../dist/operator-mention.js');
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND' || !String(error?.message || '').includes("Cannot find module '../dist/operator-mention.js'")) throw error;
  throw new Error('discord-surface operator mention build is missing; run npm run build before starting', { cause: error });
}
