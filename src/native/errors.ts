import type { NativeError } from './contracts';
import { caughtError, caughtField } from '../discord/recovery-fetch';

export function asNativeError(error: unknown): NativeError {
  const typed = caughtError(error) as NativeError;
  const wrote = caughtField(error, 'wrote');
  if (typed !== error && typeof wrote === 'boolean') typed.wrote = wrote;
  return typed;
}

export function errorCode(error: unknown): string | number | undefined {
  return caughtField(error, 'code') as string | number | undefined;
}
