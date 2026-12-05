# Drafts for other projects

Drafts of issues and notes for the projects untainer builds on, written while finding the
problems. None is sent: the owner sends them. They do not name untainer.

| Draft | To | In one sentence | State |
| --- | --- | --- | --- |
| [disks-silently-truncated.md](disks-silently-truncated.md) | unkernel | `createKernel()` with more than 16 disks boots, but the guest sees only the first 16, with no error. | not sent |
| [erofs-lz4-vmap-enomem.md](erofs-lz4-vmap-enomem.md) | unkernel | An lz4-compressed erofs image mounts, but reading its compressed data fails with `-ENOMEM` (a `vmap` of pages that are not contiguous). | not sent |
| [net-policy-in-worker.md](net-policy-in-worker.md) | unkernel | A kernel in a worker takes only a network spec, so it can have the whole network or none, but no policy such as "the internet without the host and its LAN". | not sent |
| [oom-fork-guest-stops-answering.md](oom-fork-guest-stops-answering.md) | unkernel | A guest that runs out of memory can stop answering new sessions for good, or block the host's thread, with what we measured and the reproduction we tried. | not sent |
| [erofs-utils-fsck-misses-corruption.md](erofs-utils-fsck-misses-corruption.md) | erofs-utils | `fsck.erofs --extract` passes three damaged images that the kernel cannot read correctly. | not sent |
| [erofs-utils-incremental-tar-corruption.md](erofs-utils-incremental-tar-corruption.md) | erofs-utils | `mkfs.erofs --tar --incremental=data` over the layers of a real container image gives an image that `fsck.erofs` rejects. | not sent |
