# untainer in the browser

The official `node:24-alpine` image, run as a container in a browser tab. The build is a static
site: deploy `dist/` to any static host (GitHub Pages, Netlify, an S3 bucket, a CDN).

```sh
pnpm build                                    # at the repository root: the untainer package
cd examples/browser
pnpm image                                    # node:24-alpine into public/images (about 62 MB)
pnpm build                                    # the site into dist/
pnpm serve                                    # http://127.0.0.1:8080/
```

The page needs no special headers: untainer runs its VM in a worker without cross-origin
isolation. Served with COOP and COEP (as `untainer serve` does) the VM uses shared memory to talk
to the page; the speed is the same (see `docs/runtime.md`, "Cross-origin isolation").

Only the chunks the container reads are downloaded (about 25 MB for this server); they are kept
in the browser's storage, so a second start downloads only `manifest.json`.
