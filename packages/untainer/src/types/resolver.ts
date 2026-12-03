/** Where a reference points: the base URL of the image's `manifest.json`. */
export interface ResolvedReference {
  /** The image's base URL, ending with a slash. */
  baseUrl: string;
  /** Headers for every request of the image (Node only; see `LoadImageOptions.headers`). */
  headers?: Record<string, string>;
  /** What the caller should know about the reference, such as a branch that a CDN keeps stale. */
  warnings?: string[];
}

/** What a resolver may use. */
export interface ResolveContext {
  /** Replaces the global fetch (a resolver that looks something up uses it). */
  fetch?: typeof fetch;
}

/** Turns a short reference such as `gh:user/repo/path#v1` into the URL of an image. */
export interface ImageResolver {
  /** The prefix it handles, without the colon, such as `gh`. */
  name: string;
  /**
   * Whether this resolver handles a reference.
   *
   * @param ref - The reference.
   * @returns True when it does.
   */
  match(ref: string): boolean;
  /**
   * Resolve a reference.
   *
   * @param ref - The reference.
   * @param context - What it may use, such as fetch.
   * @returns The image's base URL, headers and warnings.
   * @throws {UntainerError} `ERR_UNSUPPORTED` for a reference it cannot read.
   */
  resolve(ref: string, context?: ResolveContext): Promise<ResolvedReference>;
}
