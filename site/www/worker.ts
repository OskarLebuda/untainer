// www.untainer.dev answers with a redirect to the same page on untainer.dev, so the site has one
// address. A Worker of its own (www/wrangler.jsonc): the site itself is files with no code, and
// stays that way.
export default {
  /**
   * Redirect a request to the apex host, keeping its path and query.
   *
   * @param request - The request to www.untainer.dev.
   * @returns A permanent redirect.
   */
  fetch(request: Request): Response {
    const url = new URL(request.url);
    url.hostname = 'untainer.dev';
    return Response.redirect(url.href, 301);
  },
};
