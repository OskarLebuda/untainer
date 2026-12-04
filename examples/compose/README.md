# compose

A Node API that keeps notes in Postgres, from a `compose.yaml` that `untainer up` starts in one
unkernel VM: the official `postgres:17-alpine` and `node:24-alpine` images, no Docker.

```sh
pnpm build                      # at the repository root: the untainer package
cd examples/compose
pnpm up                         # untainer up: builds both images on the first run
curl http://127.0.0.1:3000/     # { "postgres": "PostgreSQL 17...", "notes": [...] }
curl -d 'a note' http://127.0.0.1:3000/notes
```

- `db` starts first: `api` depends on it, and starts once Postgres listens on its port (the
  image's exposed port is its probe). `api` reaches it by its name, `db`.
- `api` runs `api/server.mjs`, mounted read-only from this directory: an HTTP server with a client
  of Postgres' wire protocol of its own, so the image needs no `npm install`.
- Postgres' data is in the named volume `pgdata`, a directory under
  `~/.cache/untainer/volumes/notes/`: it outlives the containers. Remove it to start over.
- Ctrl-C stops both.

`pnpm test` does it all twice: a note added over HTTP is there after a new `up`.
