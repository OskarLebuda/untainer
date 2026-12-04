# untainer.dev

The project's site: documentation on [undocs](https://github.com/unjs/undocs) (as Nitro's docs),
with its own landing page (`.docs/pages/index.vue` and the `Landing*` components). `landing: false`
in `.config/docs.yaml` turns undocs' own hero off.

The site is its own pnpm project (its own `pnpm-workspace.yaml` and lockfile, as Nitro's docs):
undocs' dev server serves files only from its own package and this directory, so the
dependencies are installed here, not in the repository's workspace.

    cd site && pnpm install                # once; again after `vp pack` at the root
    pnpm dev                               # http://localhost:3000, reloads on changes
    pnpm build                             # static site in site/.output/public
    pnpm test                              # the demo in Chrome; builds the site twice
    node site/screenshots.ts               # site/screenshots/: 390 and 1440 px, dark and light, the demo
    node site/lighthouse.ts                # Lighthouse mobile, in Playwright's container (Docker)
    node site/scripts/chunk-map.ts         # the chunk grid's data, from a real start of node:24-alpine

## The demo

The hero's terminal runs node:24-alpine in the visitor's tab, from the image given when the site
is built, or plays a recording of such a run (`public/demo/node-trace.json`,
`scripts/record-trace.ts`):

    VITE_DEMO_IMAGE=jsdelivr:<owner>/<repo>/node-24-alpine#<tag> pnpm build    # a published image
    VITE_DEMO_IMAGE=/images/node-24-alpine/ pnpm build                       # one next to the site

Without `VITE_DEMO_IMAGE` the site offers only the recording. A browser without WebAssembly JSPI
gets the recording too. If the image cannot be downloaded (its manifest, a boot part and then its
chunk), or the run fails otherwise, the recording plays with a line that says why. For an image
next to the site, `node site/scripts/demo-image.ts` copies `dist/node-24-alpine-laid` to
`public/images/node-24-alpine/` (not in git).

Every number the landing page shows comes from a script here or in `spikes/`.
