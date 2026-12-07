# Changelog

## Unreleased

- **Memory:** the memory guard no longer asks for a kill when the kernel killed a process itself
  while it waited (it reads the kernel's count of such kills when memory goes under its threshold
  and when it decides, and waits again): that kill took the next largest process, which nobody
  needed (the guest's console shell, or a process of another container). unkernel's own
  processes in the guest (kwhotplug, the console's shell) run at `oom_score_adj` -900, as a
  container's `unshare` and init do. The guest's files changed: a snapshot built with 0.1.2 boots
  cold; build it again for a warm start.

## 0.1.2 (2026-12-07)

- **Warm start:** a warm start no longer changes what `rt.run()` gives. A first run of the image
  that asks for something the snapshot's container does not have (another `env`, `cmd`,
  `entrypoint`, `user`, `workdir`, or any other option) stops the resumed container, logs why,
  and starts the run cold in the same VM, where it used to start beside it (`ERR_PORT_IN_USE` for
  the image's ports). `user` and `workdir` given as the snapshot's container had them now get the
  resumed container too; a given `cmd` or `entrypoint` does only for a snapshot made with that
  command.
- **Warm start:** `untainer build --snapshot` resumes the snapshot once and records the chunks a
  resume reads that a cold start did not (`snapshot.chunks`, optional in the manifest); `'auto'`
  fetches them with the snapshot, so a second visit reads them from the store. The profile script
  (`--profile-script`) runs in that resume too.
- **Warm start:** `'auto'` fetches the snapshot in the background in pieces of 256 KiB, each once
  the container's reads have fetched nothing for 300 ms, so that it does not slow them.
- **CLI:** `untainer run --warm=auto` (`warmStart: 'auto'`); `--warm` alone stays `true`.
- **Memory:** a container's `unshare` and init run at `oom_score_adj` -900, the container's tag
  only on its command: when the memory guard asks for a kill right after the kernel killed a
  process itself, the kill no longer takes the container's `unshare` (the container then ended
  by SIGKILL instead of with its command's 137). The guard also reads the memory once more right
  before a kill and holds back when it is above its threshold again. The guest's files changed:
  a snapshot built with 0.1.1 boots cold; build it again for a warm start.

## 0.1.1 (2026-12-06)

- **Warm start (experimental, off by default):** `untainer build --probe ... --snapshot` saves the
  VM with the image's container started and ready (`snapshot.zst`, `manifest.snapshot`);
  `createRuntime({ warmStart: true })` (`untainer run --warm`) resumes it instead of booting, and
  `rt.run(image)` returns that container, its earlier output in its logs. A snapshot that does not
  fit the runtime boots as before.
  Each resume rekeys the guest kernel's random generator from the host's randomness before the
  container is handed out, and the guest has the host's clock. The build warns with the names of
  the environment variables whose values the snapshot holds; the manifest carries none of them.
  Two builds give different snapshots. The snapshot's file is kept in the store like chunks
  (`snapshot-<sha256>`), checked when read, so a second visit fetches it no more.
  `warmStart: 'auto'` resumes only a snapshot at hand; without one it boots, and fetches the
  snapshot in the background once the container is ready, for the next start. `rt.run(image)`
  returns the resumed container also when given `env` as the snapshot's container had it.
- **README:** credits to unkernel, estargz, nydus and uncontainer.

## 0.1.0 (2026-12-06)

The first release. Early: the API and the image format may change before 1.0.

- **Build:** `untainer build <ref>` turns the linux/arm64 variant of an OCI image into a
  micro-image: one erofs file system cut into content-addressed, zstd-compressed chunks. A probe
  (`--probe`) records the image's start, which lays it out and records the memory it needs;
  `--slim` drops what the start never reads. `packages.json` lists what is installed in it.
- **Run, in Node and in browsers:** `createRuntime()` boots one unkernel VM, in a worker unless
  `worker: false` (or a network policy, which runs on the calling thread); `rt.run()` starts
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
- **Build toolbox:** the pinned Alpine packages the builder uses come from Alpine's CDN, any
  `toolboxMirrors`, and last the `toolbox-v1` release of the test images' repository, which keeps
  them, with their sources and license texts, after Alpine replaces them.

### Known issues

- After the guest's memory stays at zero for a moment, unkernel's connection to the guest (vsock)
  can stop for good while its kernel runs on; the runtime then ends with `ERR_OOM` ("the guest no
  longer answers the host") and a new runtime is needed. Measured: 0 in 60 runs on macOS, about 1
  in 8 on x86_64 under emulation; native x86_64 and browsers not measured. In unkernel, not
  untainer; the way around it is memory for the largest process (`memoryMiB`).
