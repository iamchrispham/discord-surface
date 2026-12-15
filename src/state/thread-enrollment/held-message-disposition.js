'use strict';

const HELD_MESSAGE_DROP = Object.freeze({
  INACTIVE: 'held-parent-inactive',
  GENERATION: 'held-binding-generation-changed',
  CUTOFF: 'before-intake-cutoff',
  INVALID_ID: 'incomparable-intake-cutoff'
});

function heldBindingFence(transition) {
  const cutoff = transition?.intakeCutoff;
  return typeof cutoff === 'string' && /^\d+$/.test(cutoff) && BigInt(cutoff) > 0n ? cutoff : '0';
}

function heldMessageDisposition(id, heldGeneration, binding, cutoff) {
  if (!binding?.active) return HELD_MESSAGE_DROP.INACTIVE;
  if (typeof id !== 'string' || !/^\d+$/.test(id) || BigInt(id) === 0n) return HELD_MESSAGE_DROP.INVALID_ID;
  if (cutoff !== '0' && BigInt(id) <= BigInt(cutoff)) return HELD_MESSAGE_DROP.CUTOFF;
  if (heldGeneration > binding.generation || (cutoff === '0' && heldGeneration !== binding.generation)) {
    return HELD_MESSAGE_DROP.GENERATION;
  }
  return null;
}

function heldDropLog({ threadId, id, reason, throughId }) {
  const detail = reason === HELD_MESSAGE_DROP.INACTIVE ? 'the parent binding is inactive' : 'the parent binding changed';
  return `thread enrollment for ${threadId}: discarded message ${id}${throughId ? ` through ${throughId}` : ''} because ${detail}`;
}

module.exports = { HELD_MESSAGE_DROP, heldBindingFence, heldDropLog, heldMessageDisposition };
