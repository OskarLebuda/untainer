import { UntainerError } from '../core/errors.ts';
import type { ImageResolver, ResolvedReference } from '../types/resolver.ts';

/**
 * A resolver for references of the form `<name>:<rest>`.
 *
 * @param name - The prefix.
 * @param url - Turns the part after the colon into the image's base URL.
 * @returns The resolver.
 */
function prefixResolver(name: string, url: (rest: string, ref: string) => string): ImageResolver {
  return {
    name,
    match: (ref) => ref.startsWith(`${name}:`),
    resolve: async (ref) => ({ baseUrl: withSlash(url(ref.slice(name.length + 1), ref)) }),
  };
}

/**
 * Split `owner/repo/path#ref` into its parts.
 *
 * @param rest - The reference without its prefix.
 * @param ref - The whole reference, for the error message.
 * @returns Owner, repository, path (may be empty) and the part after `#` (may be undefined).
 * @throws {UntainerError} `ERR_UNSUPPORTED` without an owner and a repository.
 */
function repoParts(
  rest: string,
  ref: string,
): { owner: string; repo: string; path: string; tag?: string } {
  const [location = '', tag] = rest.split('#', 2);
  const [owner, repo, ...path] = location.split('/').filter(Boolean);
  if (!owner || !repo) {
    throw new UntainerError('ERR_UNSUPPORTED', `${ref}: expected owner/repo[/path][#ref]`);
  }
  return { owner, repo, path: path.join('/'), tag: tag || undefined };
}

/**
 * Join URL parts, skipping empty ones.
 *
 * @param parts - The parts.
 * @returns The parts joined with slashes.
 */
function join(...parts: string[]): string {
  return parts.filter(Boolean).join('/');
}

/**
 * A URL that ends with a slash.
 *
 * @param url - The URL.
 * @returns It, with a slash at the end.
 */
function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

/**
 * `gh:owner/repo/path#ref`: the files of a GitHub repository, at a branch, tag or commit
 * (default `main`), from raw.githubusercontent.com.
 */
export const githubResolver = prefixResolver('gh', (rest, ref) => {
  const { owner, repo, path, tag } = repoParts(rest, ref);
  return `https://raw.githubusercontent.com/${join(owner, repo, tag ?? 'main', path)}`;
});

/** `gh-pages:owner/repo/path`: a GitHub Pages site. */
export const githubPagesResolver = prefixResolver('gh-pages', (rest, ref) => {
  const { owner, repo, path } = repoParts(rest, ref);
  return `https://${owner}.github.io/${join(repo, path)}`;
});

/**
 * `jsdelivr:owner/repo/path#tag`: a GitHub repository through jsDelivr's CDN, at a tag, branch
 * or commit (default: jsDelivr's choice, the latest tag or the default branch).
 */
export const jsdelivrResolver = prefixResolver('jsdelivr', (rest, ref) => {
  const { owner, repo, path, tag } = repoParts(rest, ref);
  return `https://cdn.jsdelivr.net/gh/${join(owner, tag ? `${repo}@${tag}` : repo, path)}`;
});

/**
 * `npm:package/path@version` (or `npm:@scope/package/path@version`): an image published as an
 * npm package, through jsDelivr's npm CDN. Without a version, the latest.
 */
export const npmResolver = prefixResolver('npm', (rest, ref) => {
  const at = rest.lastIndexOf('@');
  const [spec, version] = at > 0 ? [rest.slice(0, at), rest.slice(at + 1)] : [rest, undefined];
  const segments = spec.split('/').filter(Boolean);
  const nameLength = segments[0]?.startsWith('@') ? 2 : 1;
  if (segments.length < nameLength) {
    throw new UntainerError('ERR_UNSUPPORTED', `${ref}: expected a package name`);
  }
  const name = segments.slice(0, nameLength).join('/');
  const path = segments.slice(nameLength).join('/');
  return `https://cdn.jsdelivr.net/npm/${join(version ? `${name}@${version}` : name, path)}`;
});

/** The built-in resolvers: `gh:`, `gh-pages:`, `jsdelivr:` and `npm:`. */
export const BUILTIN_RESOLVERS: readonly ImageResolver[] = [
  githubPagesResolver,
  githubResolver,
  jsdelivrResolver,
  npmResolver,
];

/**
 * Resolve an image reference: an `http:` or `https:` URL as it is, else the first resolver that
 * matches, the given ones before the built-in ones.
 *
 * @param ref - The reference.
 * @param resolvers - Resolvers tried before the built-in ones.
 * @returns The base URL and headers, or undefined when nothing matches (a name or a path).
 * @throws {UntainerError} `ERR_UNSUPPORTED` when the matching resolver cannot read the reference.
 * @example
 * await resolveReference('gh:oskarlebuda/images/postgres-17#v1');
 * // { baseUrl: 'https://raw.githubusercontent.com/oskarlebuda/images/v1/postgres-17/' }
 */
export async function resolveReference(
  ref: string,
  resolvers: readonly ImageResolver[] = [],
): Promise<ResolvedReference | undefined> {
  if (/^https?:\/\//.test(ref)) return { baseUrl: withSlash(ref.replace(/manifest\.json$/, '')) };
  const resolver = [...resolvers, ...BUILTIN_RESOLVERS].find((r) => r.match(ref));
  return resolver?.resolve(ref);
}
