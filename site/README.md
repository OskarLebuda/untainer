# untainer.dev

The project's site: documentation on [undocs](https://github.com/unjs/undocs) (as Nitro's docs),
with its own landing page (`.docs/pages/index.vue` and the `Landing*` components). `landing: false`
in `.config/docs.yaml` turns undocs' own hero off.

    pnpm --filter untainer-site build      # static site in site/.output/public
    node site/screenshots.ts               # site/screenshots/: both accents, 390 and 1440 px, dark and light
    node site/lighthouse.ts                # Lighthouse mobile, in Playwright's container (Docker)
    node site/scripts/chunk-map.ts         # the chunk grid's data, from a real start of node:24-alpine

Every number the landing page shows comes from a script here or in `spikes/`. The terminal in the
hero is a recording of `untainer run gh:OskarLebuda/untainer-images/hello#hello-5ef55c661f82`
(2026-12-03); the live demo replaces it in the next stage.
