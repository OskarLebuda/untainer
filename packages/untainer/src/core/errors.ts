import type { UntainerErrorCode } from '../types/errors.ts';

/**
 * Every error untainer throws on purpose. Match on `code`, never on the message.
 *
 * @example
 * try {
 *   await container.ready({ timeout: 5_000 });
 * } catch (error) {
 *   if (isUntainerError(error, 'ERR_PROBE_TIMEOUT')) console.log('not ready yet');
 * }
 */
export class UntainerError extends Error {
  override readonly name = 'UntainerError';
  readonly code: UntainerErrorCode;

  /**
   * Create an error with a stable code.
   *
   * @param code - What went wrong, as a code callers can match on.
   * @param message - Details for people; may change between versions.
   * @param options - `cause`: the error that led to this one.
   * @returns The error, ready to throw.
   */
  constructor(code: UntainerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/**
 * Check whether a value is an `UntainerError`, optionally with a given code.
 *
 * @param error - Anything that was thrown.
 * @param code - When given, the error must also carry this code.
 * @returns True when `error` is an `UntainerError` (with `code`, if given).
 */
export function isUntainerError(error: unknown, code?: UntainerErrorCode): error is UntainerError {
  return error instanceof UntainerError && (code === undefined || error.code === code);
}
