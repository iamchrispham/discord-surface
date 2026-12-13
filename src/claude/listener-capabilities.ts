// A listener runs the release it was started with, so the Gateway asks what it reads before writing a row older ones cannot.
export const LISTENER_CAPABILITIES = Object.freeze({
  threadDecisionAnswer: 'thread-decision-answer-v1',
  addressedOffer: 'addressed-offer-v1'
} as const);

export type ListenerCapability = typeof LISTENER_CAPABILITIES[keyof typeof LISTENER_CAPABILITIES];

export const ADVERTISED_LISTENER_CAPABILITIES: readonly ListenerCapability[] = Object.freeze(Object.values(LISTENER_CAPABILITIES));

const CAPABILITY_LIMIT = 64;
const CAPABILITY_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

// A listener that names nothing readable reads only what every listener reads, so it is the oldest kind.
export function readListenerCapabilities(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > CAPABILITY_LIMIT) return [];
  return [...new Set(value.filter((name): name is string => typeof name === 'string' && CAPABILITY_NAME.test(name)))];
}
