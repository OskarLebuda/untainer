# untainer in the browser

The official `node:24-alpine` image, run as a container in a browser tab. The build is a static
site: deploy `dist/` to any static host (GitHub Pages, Netlify, an S3 bucket, a CDN).

```sh
pnpm build                                    # at the repository root: the untainer package
cd examples/browser
pnpm image                                    # node:24-alpine into public/images (about 62 MB)
pnpm build                                    # the site into dist/
pnpm serve                                    # http://127.0.0.1:8080/ (no COOP/COEP, as most hosts)
```

## Deploying

Upload the contents of `dist/` to any static host (GitHub Pages, Netlify, Cloudflare Pages, an S3
bucket behind a CDN). `dist/` holds the page, its scripts and the WebAssembly files under
`assets/`, and the image under `images/node-24-alpine/`.

- **No special headers are needed.** untainer runs its VM in a worker with one CPU without
  cross-origin isolation, at the same speed.
- **`.wasm` files** should be served as `application/wasm`; every common host does.
- **Caching:** files under `images/*/chunks/` and `images/*/layers/` never change (their names are
  hashes of their content) and can be cached for good; `manifest.json` changes with each build and
  should be revalidated.
- **`?isolate`** registers `coi-sw.js`, a service worker that adds COOP and COEP to the page's own
  responses, and reloads once, so the page becomes cross-origin isolated on a host that cannot send
  those headers. You need it only for shared memory between the page and the VM (more than one CPU,
  unkernel's shared-memory console and frames), not for this example. A host that can send headers
  can send `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp` instead (`untainer serve --isolate` does).
- **Images on another origin** (a CDN, `gh:` references) need CORS (`Access-Control-Allow-Origin`);
  raw.githubusercontent.com and jsDelivr send it.

The page also shows the server's own page in a frame: `publishUrl()` gives the container's port a
URL of the site, answered by untainer's service worker (`untainer/sw`, which Vite copies to
`assets/`).

Only the chunks the container reads are downloaded (about 25 MB for this server); they are kept
in the browser's storage, so a second start downloads only `manifest.json`.
