# node-hello

Runs a Node.js HTTP server from the official `node:24-alpine` image in an unkernel VM and fetches
a page from it.

```sh
pnpm build
pnpm --filter example-node-hello start
```

The first run builds the image into `~/.cache/untainer/images` with `scripts/make-image.ts`
(it pulls about 62 MB from Docker Hub and needs network access). Later runs reuse it.
