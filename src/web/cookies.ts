// The cookies of one published URL, kept by the page: a service worker's response cannot set a
// cookie, so the browser keeps none for what a container serves. The jar takes the `Set-Cookie`
// of the container's responses and gives the `Cookie` for the next requests (RFC 6265, as far as
// one server at one address needs it).
import type { StoredCookie } from '../types/url.ts';

/**
 * The path a cookie without a `Path` belongs to: the request's path up to its last slash.
 *
 * @param path - The request's path, with or without a query.
 * @returns The default path.
 */
function defaultPath(path: string): string {
  const plain = path.split('?')[0]!;
  const last = plain.lastIndexOf('/');
  return last <= 0 ? '/' : plain.slice(0, last);
}

/**
 * Whether a cookie of `cookiePath` goes with a request for `path`.
 *
 * @param path - The request's path, with or without a query.
 * @param cookiePath - The cookie's path.
 * @returns True when the request's path is the cookie's or lies under it.
 */
function pathMatches(path: string, cookiePath: string): boolean {
  const plain = path.split('?')[0]!;
  if (plain === cookiePath) return true;
  if (!plain.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || plain[cookiePath.length] === '/';
}

/**
 * The cookies a container set at one published URL. It honours `Path`, `Max-Age` and `Expires`.
 * `Domain`, `Secure`, `HttpOnly` and `SameSite` change nothing: every cookie is for this URL
 * alone, goes with every request to it, and no script sees it.
 */
export class CookieJar {
  readonly #cookies = new Map<string, StoredCookie>();
  #order = 0;

  /**
   * Take one `Set-Cookie` header of a response.
   *
   * @param header - The header's value.
   * @param path - The path of the request it answers.
   * @param now - The time, in milliseconds since the epoch.
   * @returns Nothing.
   */
  set(header: string, path: string, now: number = Date.now()): void {
    const [pair, ...attributes] = header.split(';');
    const equals = pair!.indexOf('=');
    const name = equals < 0 ? '' : pair!.slice(0, equals).trim();
    if (!name) return;
    const cookie: StoredCookie = {
      name,
      value: pair!.slice(equals + 1).trim(),
      path: defaultPath(path),
      order: this.#order++,
    };
    let maxAge: number | undefined;
    for (const attribute of attributes) {
      const at = attribute.indexOf('=');
      const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
      const value = at < 0 ? '' : attribute.slice(at + 1).trim();
      if (key === 'path' && value.startsWith('/')) cookie.path = value;
      else if (key === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
      else if (key === 'expires' && !Number.isNaN(Date.parse(value))) {
        cookie.expires = Date.parse(value);
      }
    }
    // Max-Age wins over Expires
    if (maxAge !== undefined) cookie.expires = now + maxAge * 1000;
    const key = `${cookie.path}\n${name}`;
    const before = this.#cookies.get(key);
    if (before) cookie.order = before.order;
    if (cookie.expires !== undefined && cookie.expires <= now) this.#cookies.delete(key);
    else this.#cookies.set(key, cookie);
  }

  /**
   * The `Cookie` header for a request.
   *
   * @param path - The request's path.
   * @param now - The time, in milliseconds since the epoch.
   * @returns The header's value, or undefined when no cookie goes with the request.
   */
  header(path: string, now: number = Date.now()): string | undefined {
    const sent: StoredCookie[] = [];
    for (const [key, cookie] of this.#cookies) {
      if (cookie.expires !== undefined && cookie.expires <= now) this.#cookies.delete(key);
      else if (pathMatches(path, cookie.path)) sent.push(cookie);
    }
    // the longer path first, then the one set earlier
    sent.sort((a, b) => b.path.length - a.path.length || a.order - b.order);
    return sent.length ? sent.map((c) => `${c.name}=${c.value}`).join('; ') : undefined;
  }
}
