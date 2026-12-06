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
 * - `ERR_REGISTRY`: a registry refused or failed a request (the message has the status).
 * - `ERR_RATE_LIMIT`: a registry answered 429 and no mirror or credentials could take over.
 * - `ERR_DIGEST`: downloaded or decompressed content does not match its digest.
 * - `ERR_CHUNK_HASH`: a chunk of an image does not match its hash.
 * - `ERR_FETCH`: a chunk could not be fetched (a failed request or a status other than 200).
 * - `ERR_OOM`: the guest ran out of memory and its kernel killed a process of the container, or
 *   the guest stopped answering right after it ran out of memory.
 * - `ERR_TIMEOUT`: a call into the guest (`exec()`, `spawn()`, a step of the runtime) did not
 *   finish within its timeout; the command was killed, and the runtime goes on working.
 * - `ERR_PORT_IN_USE`: a host port to publish a container port on is taken, or another container
 *   of the runtime listens on a port the container would.
 * - `ERR_SLIM`: a read needed a chunk that `--slim` removed from the image, or a `--keep` path
 *   the image does not have.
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
  | 'ERR_VM'
  | 'ERR_REGISTRY'
  | 'ERR_RATE_LIMIT'
  | 'ERR_DIGEST'
  | 'ERR_CHUNK_HASH'
  | 'ERR_FETCH'
  | 'ERR_OOM'
  | 'ERR_TIMEOUT'
  | 'ERR_PORT_IN_USE'
  | 'ERR_SLIM';
