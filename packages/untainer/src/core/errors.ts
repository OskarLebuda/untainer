/**
 * Error codes are part of the public API; messages are not.
 *
 * - `ERR_SCHEMA`: a manifest with a `schema` this version does not know.
 * - `ERR_MANIFEST`: a manifest that is not valid for its schema.
 * - `ERR_IMAGE_NOT_FOUND`: `run()` was given an image the runtime cannot find.
 * - `ERR_NAME_IN_USE`: a container with that name already exists in the runtime.
 * - `ERR_PROBE`: a probe string that cannot be parsed.
 * - `ERR_PROBE_TIMEOUT`: the readiness probe did not pass in time.
 * - `ERR_CONTAINER_EXITED`: the container exited while something waited for it.
 * - `ERR_UNSUPPORTED`: the image or option needs a feature this version lacks.
 * - `ERR_VM`: the virtual machine failed (boot error, crash, a guest step that failed).
 */
export type UntainerErrorCode =
  | 'ERR_SCHEMA'
  | 'ERR_MANIFEST'
  | 'ERR_IMAGE_NOT_FOUND'
  | 'ERR_NAME_IN_USE'
  | 'ERR_PROBE'
  | 'ERR_PROBE_TIMEOUT'
  | 'ERR_CONTAINER_EXITED'
  | 'ERR_UNSUPPORTED'
  | 'ERR_VM';

/**
 * Every error untainer throws on purpose. Match on `code`, never on the message.
 *
 * @example
 * try {
 *   await container.ready({ timeout: 5_000 });
 * } catch (error) {
 *   if (isUntainerError(error, "ERR_PROBE_TIMEOUT")) console.log("not ready yet");
 * }
 */
export class UntainerError extends Error {
  override readonly name = 'UntainerError';
  readonly code: UntainerErrorCode;

  constructor(code: UntainerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** True for an `UntainerError`, optionally with the given code. */
export function isUntainerError(error: unknown, code?: UntainerErrorCode): error is UntainerError {
  return error instanceof UntainerError && (code === undefined || error.code === code);
}
