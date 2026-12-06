export const RECOVERY_POLICIES = Object.freeze({
  FULL: 'full',
  UNRESOLVED: 'unresolved'
} as const);

export type RecoveryPolicy = typeof RECOVERY_POLICIES[keyof typeof RECOVERY_POLICIES];
