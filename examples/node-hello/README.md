# node-hello

Runs a Node.js HTTP server from the official `node:24-alpine` image in an unkernel VM and fetches
a page from it.

```sh
pnpm build
pnpm --filter example-node-hello start
```

The first run builds the image into `./image` with `untainer/build`
(the layers come from Docker Hub once and stay in the cache by digest). Later runs reuse it.
