import { UntainerError } from '../core/errors.ts';
import type { ImageResolver, ResolveContext, ResolvedReference } from '../types/resolver.ts';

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

/**
 * `gh-pages:owner/repo/path`: a GitHub Pages site. Pages serves what its branch holds now, never a
 * tag or a commit, so a `#ref` is refused rather than ignored: pin with `gh:` or `jsdelivr:`.
 */
export const githubPagesResolver = prefixResolver('gh-pages', (rest, ref) => {
  const { owner, repo, path, tag } = repoParts(rest, ref);
  if (tag !== undefined) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `${ref}: GitHub Pages serves only what its branch holds now, not #${tag}; ` +
        `drop #${tag}, or pin the image with gh: or jsdelivr: (which take a tag or a commit)`,
    );
  }
  return `https://${owner}.github.io/${join(repo, path)}`;
});

/**
 * `jsdelivr:owner/repo/path#tag`: a GitHub repository through jsDelivr's CDN, at a tag, branch
 * or commit (default: the repository's default branch). jsDelivr keeps a branch's files up to 12
 * hours on its CDN and tells browsers to keep them 7 days, so a reference to a branch gets a
 * warning: a new image pushed there can take that long to arrive.
 */
export const jsdelivrResolver: ImageResolver = {
  name: 'jsdelivr',
  match: (ref) => ref.startsWith('jsdelivr:'),
  async resolve(ref, context) {
    const { owner, repo, path, tag } = repoParts(ref.slice('jsdelivr:'.length), ref);
    const baseUrl = withSlash(
      `https://cdn.jsdelivr.net/gh/${join(owner, tag ? `${repo}@${tag}` : repo, path)}`,
    );
    const branch =
      tag === undefined
        ? 'the default branch'
        : (await isBranch(owner, repo, tag, context))
          ? `branch ${tag}`
          : undefined;
    if (!branch) return { baseUrl };
    return {
      baseUrl,
      warnings: [
        `${ref} points at ${branch}: jsDelivr keeps a branch's files up to 12 hours on its CDN and ` +
          `lets browsers keep them 7 days (cache-control: public, max-age=604800, s-maxage=43200), ` +
          `so an image pushed there later can take that long to arrive. Pin a tag or a commit ` +
          `(#v1, #<sha>).`,
      ],
    };
  },
};

/** How long a branch lookup may take before the reference resolves without it. */
const BRANCH_LOOKUP_MS = 1500;

/** Branch lookups by `owner/repo#ref`, done or under way, so each is asked once. */
const branchLookups = new Map<string, Promise<boolean>>();

/**
 * Whether a ref of a GitHub repository is a branch, asked of GitHub's API once per ref. Only for
 * a warning, so best-effort: a full commit SHA is not asked about, and an answer other than 200
 * (a 403 or 429 of its rate limit, a 404 for a tag), an error or no answer within 1.5 s count as
 * no, which costs at most a warning, never the reference or the time to load it.
 *
 * @param owner - The repository's owner.
 * @param repo - The repository.
 * @param ref - A branch, tag or commit.
 * @param context - fetch.
 * @returns True for a branch.
 */
function isBranch(
  owner: string,
  repo: string,
  ref: string,
  context?: ResolveContext,
): Promise<boolean> {
  if (/^[0-9a-f]{40}$/.test(ref)) return Promise.resolve(false);
  const key = `${owner}/${repo}#${ref}`;
  let lookup = branchLookups.get(key);
  if (!lookup) {
    if (branchLookups.size >= 256) branchLookups.clear();
    lookup = askGitHub(
      `https://api.github.com/repos/${owner}/${repo}/branches/${encodeURIComponent(ref)}`,
      context?.fetch ?? globalThis.fetch,
    );
    branchLookups.set(key, lookup);
  }
  return lookup;
}

/**
 * Ask GitHub's API whether a branch exists, giving up after `BRANCH_LOOKUP_MS`.
 *
 * @param url - The branch's API URL.
 * @param fetcher - fetch.
 * @returns True for a 200 in time; false for anything else. Never rejects.
 */
async function askGitHub(url: string, fetcher: typeof fetch): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, BRANCH_LOOKUP_MS);
  });
  const answer = (async () => {
    const res = await fetcher(url, {
      headers: { accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    await res.body?.cancel();
    return res.status === 200;
  })().catch(() => false);
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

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
 * @param context - What resolvers may use, such as fetch.
 * @returns The base URL, headers and warnings, or undefined when nothing matches (a name or a path).
 * @throws {UntainerError} `ERR_UNSUPPORTED` when the matching resolver cannot read the reference.
 * @example
 * await resolveReference('gh:oskarlebuda/images/postgres-17#v1');
 * // { baseUrl: 'https://raw.githubusercontent.com/oskarlebuda/images/v1/postgres-17/' }
 */
export async function resolveReference(
  ref: string,
  resolvers: readonly ImageResolver[] = [],
  context?: ResolveContext,
): Promise<ResolvedReference | undefined> {
  if (/^https?:\/\//.test(ref)) return { baseUrl: withSlash(ref.replace(/manifest\.json$/, '')) };
  const resolver = [...resolvers, ...BUILTIN_RESOLVERS].find((r) => r.match(ref));
  return resolver?.resolve(ref, context);
}
