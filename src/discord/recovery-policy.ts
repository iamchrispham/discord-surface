export const RECOVERY_POLICIES = Object.freeze({
  FULL: 'full',
  UNRESOLVED: 'unresolved',
  THREAD_DISCOVERY: 'thread-discovery',
  THREAD_ACCESS_RESTORED: 'thread-access-restored'
} as const);

export type RecoveryPolicy = typeof RECOVERY_POLICIES[keyof typeof RECOVERY_POLICIES];
