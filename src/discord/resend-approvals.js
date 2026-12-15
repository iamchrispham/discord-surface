'use strict';

const { nativeOwnerKey } = require('../state/owner-hold');

function createResendApprovals(state) {
  const byOwner = new Map();

  function observe(messageIds) {
    if (messageIds?.length === 0) return;
    for (const message of state.undispatchedResendApprovals(messageIds)) {
      const ownerKey = nativeOwnerKey(message);
      let ids = byOwner.get(ownerKey);
      if (!ids) {
        ids = new Set();
        byOwner.set(ownerKey, ids);
      }
      ids.add(message.id);
    }
  }

  function current(ownerKey) {
    const ids = byOwner.get(ownerKey);
    if (!ids) return [];
    const eligible = state.undispatchedResendApprovals([...ids])
      .map(message => ({ message, binding: state.currentMessageBinding(message) }))
      .filter(({ binding }) => binding.current);
    if (eligible.length) byOwner.set(ownerKey, new Set(eligible.map(({ message }) => message.id)));
    else byOwner.delete(ownerKey);
    return eligible;
  }

  return {
    observe, current, keys: () => byOwner.keys(), has: ownerKey => byOwner.has(ownerKey), clear: () => byOwner.clear()
  };
}

module.exports = { createResendApprovals };
