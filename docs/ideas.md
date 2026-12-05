# Ideas

Things outside the current scope. Not implemented until someone picks them up deliberately.

- **Per-container network.** The kernel has network namespaces, veth, bridge and netfilter
  (`docs/findings.md`, seccomp and ptrace section). A container could get its own netns on a
  bridge instead of sharing the pod network. Decided: pod model by default, this as an
  option later. It needs port forwarding into the netns for `vm.connect()`.
- **`untainer publish gh:user/repo/path`.** Push the output directory to a GitHub repository.
- **`cache=none` for 9p mounts in unkernel.** Not needed today, since loop with `--direct-io=on`
  already avoids the double page cache. Worth an upstream request only if direct-io turns out
  not to work somewhere, for example in a browser worker.
- **A digest of each layer index in the manifest.** Chunks are checked against the hashes in
  their layer index, but the index itself is trusted as fetched (or as a store kept it): the
  layer digest covers the whole layer, which a reader never hashes. A `layers[].index` digest
  (`sha256` of `layers/<hex>.json`) would close that gap at the cost of a new optional manifest
  field.
- **Joining a running pod from another terminal.** `untainer run -d` keeps each pod in its own
  detached process; adding a container to a pod that another process runs would need a control
  channel to that process (a socket in the cache directory). There is no daemon, by choice.
- **A base's bundle from the images over it.** A base's boot bundle holds the whole base, so that
  the first image over it brings all of it for the others: 4.2 MB for alpine:3.24, but 28.0 MB for
  debian:trixie-slim. A bundle of the base's chunks that a set of images over it read at their
  starts (profiled at their builds, merged when the base is published) would be smaller, at the
  cost of a single fetch for what a new image reads beyond them.
- **Slim for more than one command.** `--slim` keeps what one profiled start reads, plus `--keep`.
  Several starts (`--slim` with more than one command or probe) merged into one kept set would
  fit images that are run in more than one way.
- **Boot bundle chunks only in the bundle (considered, not done, 2026-12-04).** A host stores the
  start's chunks twice, once each and once in the bundle's parts: node:24-alpine takes 79.5 MB
  instead of 60.3 MB (24.1%), postgres:17-alpine 124.9 MB instead of 110.4 MB (11.6%)
  (`spikes/22-layout/dedup.ts`). Keeping them only in the parts would need a new format version (a
  chunk addressed by part and offset), byte ranges to fetch one alone (jsDelivr answers a range of
  a part with the whole part, `spikes/24-network/range.sh`), and a map per image, since the same
  base layer has different bundles in different images. It would not bring node under jsDelivr's
  50 MB either (60 MB). Not worth it for now.
- **A warm start from a snapshot (decided 2026-12-05: not before the first release).** unkernel
  can snapshot a running guest and boot from it (`vm.snapshot()`, `createKernel({ restore })`):
  60.5 MB encoded in 11 ms for a guest of 1024 MiB (`docs/findings.md`, "Snapshot API"). An image
  could ship a snapshot of its ready state, so that a start skips the kernel's boot and the
  application's own (Postgres' initdb). Open: a snapshot grows with `memoryMiB` and must be fetched
  whole before the start, a restore needs the same disks, mounts and `Fs` objects, vsock sessions
  are reset, and restoring was never tested.
