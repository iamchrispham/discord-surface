'use strict';

function readOnChange(read) {
  const snapshots = new WeakMap();
  return (key, version, ...args) => {
    if (version === undefined) return read(key, ...args);
    const prior = snapshots.get(key);
    if (prior?.version === version) return prior.value;
    const value = read(key, ...args);
    snapshots.set(key, { version, value });
    return value;
  };
}

const readPendingHandoffChannels = readOnChange(state => state.listPendingOrdinaryHandoffChannels?.());
const readBindings = readOnChange(state => state.listBindings?.());
const readOrdinaryBinding = readOnChange((binding, state) => state.isOrdinaryBinding?.(binding));

module.exports = { readPendingHandoffChannels, readBindings, readOrdinaryBinding };
