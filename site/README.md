# untainer.dev

The project's site: documentation on [undocs](https://github.com/unjs/undocs) (as Nitro's docs),
with its own landing page (`.docs/pages/index.vue` and the `Landing*` components). `landing: false`
in `.config/docs.yaml` turns undocs' own hero off.

The site is its own pnpm project (its own `pnpm-workspace.yaml` and lockfile, as Nitro's docs):
undocs' dev server serves files only from its own package and this directory, so the
dependencies are installed here, not in the repository's workspace.

    cd site && pnpm install                # once
    pnpm dev                               # http://localhost:3000, reloads on changes
    pnpm build                             # static site in site/.output/public
    node site/screenshots.ts               # site/screenshots/: 390 and 1440 px, dark and light
    node site/lighthouse.ts                # Lighthouse mobile, in Playwright's container (Docker)
    node site/scripts/chunk-map.ts         # the chunk grid's data, from a real start of node:24-alpine

Every number the landing page shows comes from a script here or in `spikes/`. The terminal in the
hero is a recording of `untainer run gh:OskarLebuda/untainer-images/hello#hello-5ef55c661f82`
(2026-12-03); the live demo replaces it in the next stage.
