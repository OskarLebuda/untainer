import type { UntainerErrorCode } from '../types/errors.ts';

/** Exit codes of the CLI: 0 success, 1 user error, 2 build or probe error, 3 VM error. */
const CODES: Record<UntainerErrorCode, 1 | 2 | 3> = {
  ERR_SCHEMA: 1,
  ERR_MANIFEST: 1,
  ERR_IMAGE_NOT_FOUND: 1,
  ERR_NAME_IN_USE: 1,
  ERR_PROBE: 1,
  ERR_UNSUPPORTED: 1,
  ERR_REGISTRY: 2,
  ERR_RATE_LIMIT: 2,
  ERR_DIGEST: 2,
  ERR_CHUNK_HASH: 2,
  ERR_FETCH: 2,
  ERR_OOM: 2,
  ERR_TIMEOUT: 2,
  ERR_PORT_IN_USE: 1,
  ERR_PROBE_TIMEOUT: 2,
  ERR_CONTAINER_EXITED: 2,
  ERR_SLIM: 2,
  ERR_VM: 3,
};

/**
 * The CLI's exit code for an error code.
 *
 * @param code - An `UntainerError` code.
 * @returns 1 for a user error, 2 for a build or probe error, 3 for a VM error.
 */
export function exitCodeFor(code: UntainerErrorCode): 1 | 2 | 3 {
  return CODES[code];
}
