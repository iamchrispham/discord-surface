'use strict';

try {
  module.exports = require('../../dist/state/receipt-message-id.js');
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND' || !String(error?.message || '').includes("Cannot find module '../../dist/state/receipt-message-id.js'")) throw error;
  throw new Error('discord-surface receipt message id build is missing; run npm run build before starting', { cause: error });
}
