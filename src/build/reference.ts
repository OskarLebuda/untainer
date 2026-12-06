import { UntainerError } from '../core/errors.ts';
import type { ImageReference } from '../types/registry.ts';

const DOCKER_HUB = 'docker.io';

/**
 * Parse an image reference the way Docker does: `postgres:17-alpine`, `ghcr.io/org/app@sha256:...`,
 * `localhost:5000/app`. A first path component counts as a registry when it has a dot or a port,
 * or is `localhost`; otherwise the image is on Docker Hub, and a single-component name gets
 * `library/`.
 *
 * @param ref - The reference as a user writes it.
 * @returns Registry, repository and tag or digest.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for an empty or malformed reference.
 */
export function parseReference(ref: string): ImageReference {
  let rest = ref.trim();
  let digest: string | undefined;
  const at = rest.indexOf('@');
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!/^sha256:[0-9a-f]{64}$/.test(digest))
      invalid(ref, 'the digest must be sha256:<64 hex digits>');
  }
  let tag: string | undefined;
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!/^[\w][\w.-]{0,127}$/.test(tag)) invalid(ref, 'invalid tag');
  }
  const parts = rest.split('/');
  let registry = DOCKER_HUB;
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) registry = parts.shift()!;
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = DOCKER_HUB;
  if (registry === DOCKER_HUB && parts.length === 1) parts.unshift('library');
  const repository = parts.join('/');
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(repository)) {
    invalid(ref, 'invalid repository name');
  }
  return {
    registry,
    repository,
    ...(tag || !digest ? { tag: tag ?? 'latest' } : {}),
    ...(digest ? { digest } : {}),
  };
}

/**
 * Write a reference back in its full form, as used in manifests and messages.
 *
 * @param reference - A parsed reference.
 * @returns For example `docker.io/library/postgres:17-alpine`.
 */
export function formatReference(reference: ImageReference): string {
  const tag = reference.tag ? `:${reference.tag}` : '';
  const digest = reference.digest ? `@${reference.digest}` : '';
  return `${reference.registry}/${reference.repository}${tag}${digest}`;
}

/**
 * Throw the error for a reference that cannot be parsed.
 *
 * @param ref - The reference.
 * @param problem - What is wrong with it.
 * @returns Never; it always throws.
 * @throws {UntainerError} `ERR_UNSUPPORTED`, always.
 */
function invalid(ref: string, problem: string): never {
  throw new UntainerError(
    'ERR_UNSUPPORTED',
    `invalid image reference ${JSON.stringify(ref)}: ${problem}`,
  );
}
