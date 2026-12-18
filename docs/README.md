# untainer.dev

The project's site: documentation on [undocs](https://github.com/unjs/undocs) (as Nitro's docs),
with its own landing page (`.docs/pages/index.vue` and the `Landing*` components) and its own
look for the documentation. `landing: false` in `.config/docs.yaml` turns undocs' own hero off.

- `.docs/layouts/bare.vue` is the landing's layout (edge to edge), `.docs/layouts/docs.vue` the
  documentation's, in place of undocs' own: every section and its pages on the left, the page in
  a readable column, its contents on the right. The page inside is still undocs'.
- `.docs/components/TopBar.vue` is the header on every page from 1024 px up; below that undocs'
  header and drawer stay. It also holds the colours the whole site shares, restyles undocs'
  tokens with them, and pins the site to its one dark look: undocs' colour-mode toggle and
  accent picker are gone, and a mode or accent stored earlier is overwritten.
- The page titles, the headline and the name are set in Geist Pixel (`public/fonts/`, SIL Open
  Font License).

The site is its own pnpm project (its own `pnpm-workspace.yaml` and lockfile, as Nitro's docs):
undocs' dev server serves files only from its own package and this directory, so the
dependencies are installed here, not in the repository's workspace.

    cd docs && pnpm install                # once; again after `vp pack` at the root
    pnpm dev                               # http://localhost:3000, reloads on changes; the demo only replays
    pnpm dev:demo                          # the same, with the demo live (its image in public/images/)
    pnpm build                             # static site in docs/.output/public
    pnpm test                              # the demo in Chrome; builds the site twice
    node docs/screenshots.ts               # docs/screenshots/: 390 and 1440 px: landing, docs, the demo
    node docs/lighthouse.ts                # Lighthouse mobile, in Playwright's container (Docker)
    node docs/scripts/chunk-map.ts         # the chunk grid's data, from a real start of node:24-alpine
    node docs/scripts/banner.ts            # public/banner.png, the banner of the repository's README

## Deploying

The site is static files on Cloudflare, as a Worker with assets and no code
(`cloudflare.config.ts`; `public/_headers` sets what browsers may keep). Nobody deploys it by
hand: `.github/workflows/site.yml` builds it with the demo's image in it and uploads it

- after every release, at the release's tag (called by `release.yml`);
- when started by hand, from `main` or a tag, for a page fixed between releases:
  `gh workflow run site.yml --ref main`.

The workflow needs two secrets of the repository: `CLOUDFLARE_API_TOKEN` (a token that may edit
Workers scripts in the account and Workers routes in the zone) and `CLOUDFLARE_ACCOUNT_ID`. On a
pull request that changes the deploy it runs the same build and a dry run, which uploads nothing.

The same from this machine, with the demo's image built (`../images/node-24-alpine-laid`, see
below) and after `cf auth login` once:

    pnpm run deploy                   # pnpm build:demo, then cf deploy .output/public
    pnpm run deploy --dry-run         # everything but the upload

Cloudflare's CLI (`cf`) runs through `pnpm dlx` at a fixed version, so nothing is added to the
project; it writes what it uploads to `.cloudflare/` (not in git).

`www.untainer.dev` redirects to `untainer.dev` by a redirect rule of the Cloudflare zone (and a
placeholder DNS record for `www`), set once and not part of a deploy.

The build ends with `scripts/after-build.ts`. For crawlers and link previews it writes
`sitemap.xml`, a `robots.txt` that names it, and each page's Open Graph card (`_og/**.png`) in the
site's look, from the page's own title and description (a page's `description` is in its
frontmatter); the cards are drawn in headless Chrome. For a first paint it puts the stylesheet into
each page, preloads the text's fonts, and starts the page's script after the first frame.
An address with no page gets `public/404.html`.

## The demo

The hero's terminal runs node:24-alpine in the visitor's tab, from the image given when the site
is built, or plays a recording of such a run (`public/demo/node-trace.json`,
`scripts/record-trace.ts`). Once a live run's server answered, the VM stays up and takes the
visitor's commands at a prompt (`container.exec` of `sh -c`, the output cut at 32 KB, a minute at
most, Ctrl+C or Stop to end one), or picked from a row of suggestions. `curl` is the page's own: it
asks the container's server through `container.fetch` (the image has no curl). The chunks a command
reads light up in the grid in the ink's colour and are counted apart in the status line. The VM
stops after 3 minutes without a command, when another run or the recording starts, and when the
page goes; a recording takes no commands.

    pnpm build:demo [image dir]       # the image next to the site, on its own origin (for a deploy)
    VITE_DEMO_IMAGE=gh:<owner>/<repo>/node-24-alpine#<tag> pnpm build    # a published image

`pnpm build:demo` copies what the runtime reads of the image (`../images/node-24-alpine-laid` by
default) into `public/images/node-24-alpine/`, builds with `VITE_DEMO_IMAGE` pointing there, and
prints the deploy's file count and its largest file (2026-12-04: 720 files, 99.9 MB, 653 of them
the image's, 79.5 MB; the largest unkernel's WebAssembly, 12.8 MB, then the image's boot bundle
parts of up to 4.2 MB). jsDelivr cannot serve that image: it is more than 50 MB.

Without `VITE_DEMO_IMAGE` the site offers only the recording. A browser without WebAssembly JSPI
gets the recording too. If the image cannot be downloaded (its manifest, a boot part and then its
chunk), or the run fails otherwise, the recording plays with a line that says why. For an image
next to the site, `pnpm build:demo` (or `node docs/scripts/demo-image.ts` alone) copies it to
`public/images/node-24-alpine/` (not in git).

Every number the landing page shows comes from a measurement, with where and when it was taken.
