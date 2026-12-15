'use strict';

class StateCorruptError extends Error {}
class StoreRecoveryRequiredError extends StateCorruptError {}

module.exports = { StateCorruptError, StoreRecoveryRequiredError };
