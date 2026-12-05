# Changelog

## 0.1.0 (unreleased)

The first release. Early: the API and the image format may change before 1.0.

- **Build:** `untainer build <ref>` turns the linux/arm64 variant of an OCI image into a
  micro-image: one erofs file system cut into content-addressed, zstd-compressed chunks. A probe
  (`--probe`) records the image's start, which lays it out and records the memory it needs;
  `--slim` drops what the start never reads. `packages.json` lists what is installed in it.
- **Run, in Node and in browsers:** `createRuntime()` boots one unkernel VM; `rt.run()` starts
  containers in it, each in its own namespaces. Chunks are fetched when the container reads them
  and checked against their hash.
- **References:** `gh:`, `gh-pages:`, `jsdelivr:`, `npm:` and URLs; stores in a directory, OPFS
  or IndexedDB; plugins for resolvers and stores (`untainer/kit`).
- **Volumes:** tmpfs, memory, host directories (Node) and a persistent disk (a file on Node,
  IndexedDB in a browser).
- **Containers:** `exec()`, `spawn()`, `fetch()`, `connect()`, `publishPort()` (Node), readiness
  probes, `wait()`, `stop()`; every call into the guest ends at a timeout or an `AbortSignal`.
  Memory running out is `ERR_OOM`, with the process the kernel killed.
- **Network:** none by default; `policyBackend(directBackend())` (`untainer run --net`) gives the
  internet without the host, its local network and link-local addresses.
- **CLI:** `untainer build`, `run` (also `-d`, `ps`, `logs`, `stop`), `up` for compose files,
  `inspect`, `images`, `prune`.
