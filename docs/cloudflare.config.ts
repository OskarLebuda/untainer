// The site on Cloudflare: a Worker with static assets and no code. `pnpm run deploy` builds the
// site with the demo's image in it and uploads `.output/public` (`cf deploy <directory>` takes
// the Worker's settings from this file and the files from the directory).
export default {
  worker: {
    name: 'untainer-site',
    compatibilityDate: '2026-12-01',
    assets: {
      // a page is served without a slash at its end, as the site links to it; with one, it redirects
      htmlHandling: 'drop-trailing-slash',
      // an address with no page answers 404 with public/404.html
      notFoundHandling: '404-page',
    },
    // the domain is in the same Cloudflare account: the Worker gets its DNS record and certificate
    // (www.untainer.dev redirects here by a redirect rule of the zone, which is not in this file)
    domains: ['untainer.dev'],
  },
};
