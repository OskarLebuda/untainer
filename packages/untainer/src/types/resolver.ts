/** Where a reference points: the base URL of the image's `manifest.json`. */
export interface ResolvedReference {
  /** The image's base URL, ending with a slash. */
  baseUrl: string;
  /** Headers for every request of the image (Node only; see `LoadImageOptions.headers`). */
  headers?: Record<string, string>;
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
   * @returns The image's base URL and headers.
   * @throws {UntainerError} `ERR_UNSUPPORTED` for a reference it cannot read.
   */
  resolve(ref: string): Promise<ResolvedReference>;
}
