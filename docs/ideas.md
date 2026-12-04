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
- **A memory profile under load.** `profile.memoryMiB` measures an image's start. A probe of type
  script that drives the application (requests, queries) while the build samples memory would
  record what it needs at work, not only at its start.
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
