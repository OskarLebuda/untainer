# Findings: unkernel for untainer

What we learned about unkernel while designing untainer, and the design decisions that follow
from it. Each entry follows the same shape: question, command, result, conclusion.

**Measurement environment:** unkernel `0.3.0-261202-b033dc7` (npm `latest` as of 2026-12-02),
Node 26.14.0, macOS 27 on Apple Silicon (arm64, 12 cores, 48 GiB RAM), Alpine 3.24.4 as the guest
distro where one is used, one CPU, JIT on.

**How to reproduce:** `spikes/run-all.sh` runs every script in order from an empty
`spikes/out/` and writes each one's output to `spikes/results/<name>.txt`, with local paths
replaced by `.` and `~`. It needs network access (Alpine packages, Docker Hub) and about 2 GiB of
disk. The numbers below come from the run on 2026-12-03 at 13:24 UTC, except `10-pagecache`,
`11-loop-helper` and `12-no-distro`, which were added later the same day. Where a script needs an
earlier step, it checks for it and fails with a clear message.

## Summary

- **Containers work on unkernel as they do on Linux.** Overlay with several lowerdirs, an upper
  on tmpfs or ext4, `unshare` (mount, pid, uts, ipc) and `pivot_root` all work for root in the
  guest. `spikes/manual-container.mjs` exits with 0.
- **The micro-image idea holds without any optimisation.** A cold start of node:24-alpine reads
  38.8% of the compressed OCI image, postgres:17-alpine 19.8%.
- **The kernel has more than its docs suggest:** seccomp, ptrace, netfilter, bridge and veth are
  all there.
- **erofs compression is not usable from Alpine.** lz4 breaks in the kernel, deflate is disabled,
  and zstd works in the kernel but Alpine's `mkfs.erofs` cannot write it. Layers are therefore
  uncompressed erofs, with zstd per chunk.
- **Disks are the wrong attachment point.** At most 16 disks including the distro, none can be
  added after boot, and a custom `BlockDevice` is refused in worker mode. A layer as a file on a
  9p mount (a custom `Fs`) with a loop device works inline and in a worker, also after boot. With
  direct I/O on the loop device it uses the same memory and reads the same chunks as a block
  device.
- **The runtime needs no distro image.** unkernel's bundled base shell has everything a
  container needs.

The resulting design decisions are at the end, in [Design decisions](#design-decisions).

## Kernel and SDK facts

### Version and architecture

- **Command:** `uname -a`, `uname -m` (`spikes/00-boot.mjs`)
- **Result:** `Linux unkernel 7.3.4+ #c7a405545d92 Tue Dec 1 05:18:16 UTC 2026 aarch64 Linux`. The
  first `exec` after booting Alpine took 30 ms with the distro image already cached.
- **Conclusion:** guest binaries are aarch64.

### File systems in the kernel

- **Command:** `cat /proc/filesystems` (`00-boot`)
- **Result:** ext2, ext3, ext4, erofs, overlay, 9p, tmpfs, squashfs, vfat, exfat, iso9660, fuse,
  cgroup, cgroup2 and others.
- **Conclusion:** everything the runtime needs is built in. squashfs is a fallback layer format
  if erofs ever fails us.

### Can the kernel mount erofs compressed with zstd or lz4?

- **Commands:** `mkfs.erofs -z<alg>` on an Alpine rootfs, then `mount` and `cat`/`cmp`/exec of
  files from each variant (`01-mkfs-erofs`, `02-disks`, `02b-exec`, `02c-lz4`).
- **Result:**

| Compression | Built in the guest (`mkfs.erofs` 1.9 from Alpine) | Mount | Reading data |
| --- | --- | --- | --- |
| none | yes, 57 ms for 11.6 MiB | yes | yes, `cmp` matches, exec works |
| lz4 | yes, 133 ms | yes | **no:** `failed to decompress (lz4) -ENOMEM`, `cat: read error: Out of memory`, exec segfaults |
| lz4hc | yes, 1204 ms | yes | **no:** same as lz4 |
| deflate | yes, 1898 ms | **no:** `algorithm 2 isn't enabled on this kernel` | - |
| zstd | **no:** Alpine builds erofs-utils without zstd (`available compressors: lz4, lz4hc, deflate`) | yes, unkernel's own distro image | yes |

- **lz4 details:** decompression hits the warning
  `mm/vmalloc-flat.c:222 vmap: cannot map 3 non-contiguous pages` in `z_erofs_lz4_decompress`,
  then `-ENOMEM`. It happens with every kind of disk: a file through `openDisk`, and a custom
  `BlockDevice`, synchronous or asynchronous.
- **zstd details:** unkernel's Alpine image has `feature_incompat=0x23` and
  `available_compr_algs=0x0008` (bit 3 = zstd) in its superblock. It works as the root file
  system, and `cmp` of busybox from it matches.
- **zstd in erofs-utils:** iddar/uncontainer builds its images with `-zzstd`, so builds of
  erofs-utils with zstd exist, Debian's for example. Not checked in a Debian guest.
- **Conclusion:** layers are built as **uncompressed erofs**, and compression happens per chunk
  (zstd). That suits lazy loading better anyway: a chunk the kernel reads is ready as is, nothing
  is compressed twice, and uncompressed `mkfs.erofs` is very fast. The lz4 bug is drafted for
  upstream in `docs/upstream/erofs-lz4-vmap-enomem.md`.

### Does overlayfs work with several lowerdirs and an upper on tmpfs and ext4?

- **Command:** `spikes/manual-container.mjs`
- **Result:**
  - `lowerdir=app:base` from two erofs disks: a file in the app layer hides the same file in the
    base (`overridden`).
  - A write in the container lands in `upper/etc/new-file`, and the layer stays untouched
    (`layer-untouched`).
  - An upper on ext4 (`/dev/wdd`) works the same way. A second container on the same layers sees
    a clean file system (`clean-fs`).
  - Unmounting everything afterwards succeeds.
- **Conclusion:** yes, both ways.

### Do unshare (mount, pid, uts, ipc) and pivot_root work for root in the guest?

- **Command:** `unshare --mount --pid --uts --ipc --fork sh unc-enter <root> /bin/sh -c ...`
  (`manual-container`)
- **Result:**
  - The process in the container has `pid=1` and its own hostname (`untainer-test`), while the
    guest's hostname stays `unkernel`.
  - `ps` sees only the container's processes, and after `pivot_root` the root is the overlay.
  - Exit code 0 reaches the host.
- **Note:** `unshare` in the guest is BusyBox 1.37, which **has no `--kill-child`**. `nsenter`
  is BusyBox's too.
- **Conclusion:** yes. Guest scripts must stick to BusyBox options, because they run in the VM's
  own system, not in the image.

### Which cgroup version and controllers are available?

- **Command:** `cat /sys/fs/cgroup/cgroup.controllers`, enabling `+pids` in `subtree_control`
  (`03-loop-9p`)
- **Result:**
  - Only cgroup2, with one controller: `pids`.
  - A child group has `pids.max`, `cgroup.kill`, `cgroup.freeze` and the `*.pressure` files.
  - Writing `pids.max` without `+pids` in the parent fails with `Permission denied`.
- **Conclusion:** no memory or CPU limits per container. `cgroup.kill` gives a reliable way to
  kill a container's whole process tree, and `pids.max` caps fork bombs.

### How many disks can be attached, and what are they called?

- **Command:** `createKernel({ distro, disks })` with 30 disks (`02-disks`)
- **Result:**
  - The guest sees exactly 16 devices, `/dev/wda` to `/dev/wdp`, and `wda` is the distro. That
    leaves 15.
  - The other 15 of the 30 disappear **without an error or a log line**.
- **Conclusion:** one disk per layer would cap a runtime at about five images. Upstream draft:
  `docs/upstream/disks-silently-truncated.md`.

### Can a disk be attached to a running VM?

- **Command:** reading the SDK types, then `vm.mount()` after boot with a layer file and
  `mount -o loop` (`03-loop-9p`)
- **Result:**
  - The SDK has no `attachDisk`. `WorkerKernel.detachDisk()` only detaches a CowDisk's store,
    not the device.
  - `vm.mount(path, fs)` works at any time, though, and erofs from a file on a 9p mount mounts
    through `-o loop` (`/dev/loop0`).
  - A second image attached after boot works (`hot-attach-ok`).
- **Conclusion:** not disks, but images as files on 9p mounts. Details below.

### What does the base shell do with a data disk?

- **Script:** `spikes/27-data-disk/node.mjs`: the template the kernel carries
  (`bundledBoot(module).datadisk`) as a CowDisk, the first of `disks`, no distro; 2026-12-04.
- **Result:**
  - The template is a kwsparse image of 17.5 KB: a 4 GiB ext4 (4 KiB blocks, 547 stored).
  - The base shell's init mounts the first disk at `/data` (`ext4 rw,noatime,discard,commit=1`),
    with only `lost+found` in it. The kernel has ext2, ext4, vfat and erofs.
  - In browsers the same template is unkernel's data disk (`{ kind: 'data', template:
    'bundled' }`, IndexedDB or OPFS); on Node `createImageFromKwsparse()` writes it as a sparse
    file for `{ kind: 'file', path }`.
- **Conclusion:** a persistent volume is a directory of `/data`, bound into the container; ext4
  keeps owners and modes. A disk is attached only at boot, so a runtime takes it at
  `createRuntime({ disk })` (`docs/runtime.md`, "Volumes").

### What exactly do BlockDevice and Fs look like?

**Source:** `node_modules/unkernel/dist/_chunks/index.d.mts`.

**`BlockDevice`:** `{ size, flags?, readOnly?, blockSize?, read(off, views[]), write(off, views[]), flush?, discard?, writeZeroes?, persistent?, snapshotState?(), snapshotSeal?() }`.
- Methods may be synchronous or return a promise.
- `views` are slices of kernel memory to fill.

**`DiskBase`:** `{ size, identity?, read(off, len): Uint8Array | Promise }`, wrapped with
`new BaseDisk(base)`.
- That gives a ready-made read-only device that supports snapshots through `identity`.
- It only needs `read(off, len)`.
- Tested in `02-disks` and `08-lazy`, with asynchronous reads.

**`Fs`:**
- Required: `getattr(path)`, `readdir(path)`, `open(path, flags)`.
- `open` returns `FsFile { read(offset, length), write?, getattr?, close? }`.
- Change methods are optional; a missing one answers `EROFS`.
- Paths are absolute and normalised, and methods may be async.
- Errors: `FsError(code)`, or an `Error` with a `code` field.
- Tested in `03-loop-9p` and `08-lazy`.

**Worker mode:**
- `createKernel({ worker: true, disks: [object] })` fails with
  `BootError: disks[0] is a BlockDevice object, which cannot cross to the worker; pass a spec instead`
  (`09-worker-blockdevice`).
- Disk specs are only `file`, `http` and `data`.
- `vm.mount()` with a custom `Fs` works in worker mode; the `Fs` lives on the owner's thread
  (`03-loop-9p-worker`).

**Conclusion:** a lazy layer can be served in two ways:
- **as a `DiskBase`** (inline only, at boot only, at most 15);
- **as an `Fs` with one file per layer**, mounted through a loop device (inline and in a
  worker, at any time, no disk limit).

**Both ways on the same erofs image** (`08-lazy`):

| Image | Mode | Ready | Reads | Chunks read | zstd bytes | Guest `Cached` |
| --- | --- | --- | --- | --- | --- | --- |
| node:24-alpine | BlockDevice | 584 ms | 665 | 243 of 639 | 24.2 MB | 51 MB |
| node:24-alpine | loop on 9p | 574 ms | 623 | 258 of 639 | 25.9 MB | 110 MB |
| postgres:17-alpine | BlockDevice | 5898 ms | 809 | 225 of 1112 | 22.8 MB | 92 MB |
| postgres:17-alpine | loop on 9p | 5842 ms | 647 | 238 of 1112 | 24.0 MB | 136 MB |

- Timing is the same.
- The loop device reads 5-7% more chunks (read-ahead of the loop device and 9p).
- The loop device takes about twice the guest page cache, because the data is cached once for
  the 9p file and once for the loop device.
- Host RSS is not comparable: the BlockDevice variant in the spike copies every read into a new
  buffer.

**Conclusion:** loop on 9p is the only way that works in a worker and after boot. As is, it
costs about 5% more bytes and a double page cache. Direct I/O removes both (next section).

### Does direct I/O on the loop device, or cache=none on 9p, remove the double page cache?

**Command:** `spikes/10-pagecache.mjs <variant>`.
- Postgres and Node run together in one VM (2048 MiB).
- Each image is one erofs layer from `08-lazy`, with its own overlay.
- Postgres starts with initdb, then creates a table of 20,000 rows. Node serves 20 HTTP requests.
- Memory is `/proc/meminfo` after both are ready, and after `echo 1 > drop_caches`.
- Every variant has `losetup` from util-linux 2.42.3 installed in the VM (BusyBox has no
  `--direct-io`).

**Result:**

| Variant | Ready pg / node | Chunks read | Guest memory used | Page cache | After `drop_caches` |
| --- | --- | --- | --- | --- | --- |
| BlockDevice (`BaseDisk`) | 6445 / 450 ms | 490 | 187 MiB | 155 MiB | 145 MiB |
| loop on 9p | 6071 / 441 ms | 521 | **293 MiB** | **260 MiB** | 145 MiB |
| loop on 9p, `--direct-io=on` | 6173 / 438 ms | 490 | 187 MiB | 155 MiB | 145 MiB |
| loop on 9p, remount `cache=none` + direct I/O | 6369 / 449 ms | 490 | 187 MiB | 155 MiB | 145 MiB |

- `losetup -l` confirms `DIO 1` for the file on 9p: `O_DIRECT` on v9fs works.
- `mount -o remount,cache=none` on the kw9p mounts exits with 0, but the option stays
  `cache=0x3`. The kernel ignores a cache mode change on remount.
- The SDK's `MountOptions` only has `readOnly`, `timeout` and `requestTimeout`, and
  `kwbox 9p NAME MOUNTPOINT [ro]` takes no other options. **`cache=none` is out of reach today**
  without a change in unkernel.
- "Memory used" includes 57 MiB of `Shmem` (the tmpfs uppers and Postgres's shared memory), the
  same in every variant.
- Ready times vary within run-to-run noise (compare `08-lazy` and `06-baseline`).

**Conclusion:**
- **Loop on 9p with direct I/O matches a block device in memory and in chunks read.** The double
  cache (+106 MiB, +68%) and the extra 6% of chunks come only from the buffered loop device.
- `cache=none` is not needed.
- Direct I/O needs a tool that sets `LO_FLAGS_DIRECT_IO`. BusyBox's `losetup` cannot, which led
  to the loop helper (next section).
- Measured in Node only. To be repeated in the browser, in worker mode.

### A small MIT helper instead of util-linux losetup

**Command:** `spikes/11-loop-helper.mjs`, with what is now `packages/untainer/guest/unc-helper.c`
(`unc-helper loop`; the first version was a separate `unc-loop` binary).

**Result:**
- `unc-helper loop FILE MOUNTPOINT` does `LOOP_CONFIGURE` with
  `LO_FLAGS_READ_ONLY | LO_FLAGS_DIRECT_IO | LO_FLAGS_AUTOCLEAR`, then calls `mount(2)` for erofs
  while it still holds the loop device open.
- In the guest: `dio=1 ro=1 autoclear=1`, and `node --version` from the layer works.
- After `umount` the loop device is gone. A failed mount (a file that is not erofs) leaves no
  device behind either.
- `AUTOCLEAR` alone, without the mount inside the helper, does not work: the device is cleared
  as soon as the helper exits, before anyone mounts it (seen in the first version of the
  prototype).
- Built with Zig 0.16.0 (`zig cc -target aarch64-linux-musl -Os -s -static`): a 26 KB static
  binary, byte-for-byte identical when built from different directories.

**Conclusion:** no util-linux (GPL) in the guest, no `losetup -d`, and a crash cannot leave loop
devices behind.

### Snapshot API

- **Command:** `vm.snapshot()` + `encodeSnapshot()` on a running guest with 1024 MiB of memory
  (`03-loop-9p`)
- **Result:**
  - 60.5 MB encoded, 11 ms.
  - API: `vm.snapshot({ stop?, commit? })`, `encodeSnapshot(snap)`, `decodeSnapshot(bytes)`,
    `createKernel({ restore })`.
  - A restore needs the same disks (`identity` and write generation), devices, mounts (same
    paths) and CPU count.
  - vsock sessions and TCP connections are reset. Only pty sessions with `detachable: true`
    survive.
- **Conclusion:** a warm start from a snapshot is possible, but a snapshot grows with
  `memoryMiB`, so an image that ships one should use little memory. 9p mounts (the layers) survive
  a restore, but only if the same `Fs` objects are passed again. Restoring was not tested yet.

### Does mkfs.erofs from Alpine run in the guest in reasonable time?

- **Command:** `mkfs.erofs` on a 74 MiB tree and on the unpacked images (`01-mkfs-erofs`,
  `08-lazy`)
- **Result:**
  - Uncompressed: 0.05 s for 74 MiB. lz4hc: 6.1 s. deflate: 12.2 s.
  - Uncompressed images of postgres (291 MB of erofs) and node (167 MB) build in a fraction of a
    second.
  - `erofs-utils` is in Alpine's `community` repository, which unkernel's image leaves disabled.
    It has to be added to `/etc/apk/repositories`, with network access.
- **Determinism:** two runs of `mkfs.erofs -T0 -U<fixed uuid>` on the same tree give the same
  sha256 (`08-lazy`). Without `-U` the UUID is random, so the image differs.
- **Conclusion:** yes. The builder VM needs `erofs-utils` from a pinned source, not the network
  (see Design decisions).

### Minimum Node version

- **Result:** unkernel declares `engines: { node: ">=24" }`. `vp staged` needs Node 22.22.1+ or
  24.11.0+.
- **Conclusion:** `engines: ">=24"`. Measured on 26.14.0 only; CI runs 24 and 26.

### Can fanotify trace file opens on a whole mount?

- **Command:** `fanotify_init` + `fanotify_mark` from Python/ctypes (`04-fanotify`)
- **Result:**
  - `FAN_MARK_FILESYSTEM` on erofs sees every open and exec (`/bin/busybox`, `/etc/passwd`, ...).
  - It sees them also when the file is opened **through an overlay** above that erofs, which is
    exactly the container case.
  - `FAN_MARK_MOUNT` sees only opens through that particular mount.
  - `fatrace` is not packaged in Alpine (neither `main` nor `community`).
- **Conclusion:** possible, but it takes a program, not a shell script. Not used for now: file
  attribution can be done on the host (see Design decisions).

### Seccomp, ptrace and networking in the kernel

- **Command:** `07-seccomp`
- **Result:**
  - `/proc/sys/kernel/seccomp/actions_avail` = `kill_process kill_thread trap errno user_notif trace log allow`.
  - `strace -f` works.
  - `/proc/sys/net/netfilter` exists, and `ip link add ... type bridge` and `type veth` succeed.
  - `max_user_namespaces` = 4027.
- **Conclusion:** programs that need seccomp or ptrace are not a compatibility risk. A network
  per container (netns + veth + bridge) is technically possible.

### SDK pitfalls found on the way

- **`vm.stop()` does not flush the guest.** An ext4 image written in the guest and closed with
  `vm.stop()` without `sync` was inconsistent afterwards: `recovery required` on mount, and a cold
  start of node did not come up within 300 s.
  - The cause is inferred from the symptoms, not tested on its own.
  - With `sync && umount` in the guest and `vm.sync()` on the host the problem went away
    (`06-baseline`).
  - The runtime always shuts down with `sync` and `poweroff`, as the unkernel README advises.
- **`vm.exec()` runs as `user` (uid 1000) by default** on the distro images. On the bundled base
  shell it runs as root. The runtime passes `user: 'root'` anyway.
- **A `nodeFs` mount shows host files as uid 1000.** An image built from such a directory without
  `--all-root` would get wrong owners. OCI layers are therefore unpacked in the guest, onto ext4 or
  tmpfs, never onto 9p.
- **`busybox mount` without `-t` on an ext4 image** can fail with an erofs error
  (`Failed to mount erofs`). Always pass `-t`.

### Does the runtime need a distro image?

**Command:** `spikes/12-no-distro.mjs`. `createKernel()` without `distro` boots the base shell
from the initramfs bundled with the kernel.

**Result:**
- Boot takes 37 ms with 512 MiB, the root is an in-memory `rootfs`, and `vm.exec` runs as root by
  default.
- BusyBox 1.37 has `unshare`, `nsenter`, `pivot_root`, `mount`, `install`, `chroot` and
  `hostname`.
- The kernel has erofs, overlay, 9p, tmpfs and cgroup2 (`pids`), and `/dev/loop-control` exists.
- The full container path works: two layers through the loop helper, overlay, namespaces and
  `pivot_root`, giving `pid=1 host=c1`.

**Conclusion:**
- **The runtime downloads no distro**, in Node or in the browser. That removes the problem of
  hosting an Alpine image for browsers (GitHub release assets have no CORS) and about 4 MB from a
  cold start.
- Only the builder VM needs a distro (or a builder layer).

### Notes from building the runtime

- **`pivot_root . .` then `umount -l .`** (the runc trick) leaves no directory behind in the
  container. An earlier version of this note said that `/bin/umount` still resolves to the VM's
  binary after the pivot. **That was wrong:** it resolves to the image's `umount`, which the first
  test image happened to have. A test image without that applet broke every container. The
  pivot and the detach are now system calls in `unc-helper run --pivot`, so nothing after the
  pivot needs a binary from the image.
- **BusyBox `nsenter` opens `-r DIR` and `-w DIR` before it enters the namespaces.** A directory
  given as the VM sees it (`/run/unc/c/ID/root/...`) lands in the right place, but `getcwd()` then
  fails inside, because the mount belongs to the VM's namespace. Opening it through
  `/proc/PID/root/...` resolves it on the container's own mounts, and `pwd` works.
- **The environment of a container starts empty**: `env -i` runs before the container's PID 1, so
  the guest scripts use absolute paths for every VM tool.
- **PID 1 of a container ignores signals it has no handler for**, as on Linux in general: `stop()`
  sends SIGTERM, and a program without a handler (BusyBox `httpd`, for example) is killed with
  SIGKILL only after the timeout. `cgroup.kill` makes that final kill reliable.
- **Containers share the VM's network**, so two servers on the same port collide: the second one
  fails to bind and exits.
- **Alpine's `busybox-static` has no `httpd`** (it is in `busybox-extras`, which is dynamically
  linked). The test image carries `busybox-extras` with the musl loader.
- Timings (Node 26.14, image files on local disk): `createRuntime()` 165 ms;
  the BusyBox `httpd` test container answers its probe about 150 ms after `run()`;
  `examples/node-hello` takes 890 ms from process start to the first HTTP response with the image
  already built (the first run, building the image from Docker Hub, took 54 s).

### Where the time of a first build goes

**Command:** `node scripts/make-image.ts docker.io/library/<image>` (the temporary builder, since
replaced by `untainer/build` and removed; it is in the git history) with an empty cache (three
runs for node, one for postgres, 2026-12-03). The temporary builder downloads the layers on the
host, then unpacks them and runs `mkfs.erofs` in an Alpine guest. Steps in ms:

| Image | Download | Boot VM | Install erofs-utils | Unpack | mkfs.erofs | Copy out | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| node:24-alpine | 35,329 / 32,761 / 30,560 | 59 / 65 / 63 | 3,730 / 3,960 / 4,820 | 10,380 / 10,840 / 10,350 | 160 / 170 / 160 | 300 / 250 / 210 | 50.2 / 48.3 / 46.4 s |
| postgres:17-alpine | 67,909 | 39 | 3,880 | 15,400 | 210 | 560 | 88.3 s |

**Conclusions:**
- **The download dominates: 65-77% of the time.** It runs on the host (Node's `fetch`), not
  through the guest's network; the blobs only reach the guest afterwards, over 9p. See the next
  section for where its time goes.
- **Unpacking is the second cost: 10-15 s.** BusyBox `gunzip` and `tar` run on the emulated CPU
  in the guest. Building the image from the layer tars removes the step (two sections below).
- **Installing erofs-utils takes 4-5 s** and disappears with the pinned builder layer.
- `mkfs.erofs` without compression (0.2 s) and booting the VM (0.06 s) do not matter.

### Downloading blobs from Docker Hub

**Command:** two scratch measurements on the host (2026-12-03, same machine): every blob of
node:24-alpine (arm64) one after another and all in parallel, twice; then the largest blob with 1,
4, 8 and 16 parallel `Range` requests; and the link itself with a 25 MB download from
`speed.cloudflare.com`.

**Result:**
- The link does about 7.0 MB/s (25 MB in 3.6 s).
- One blob of 56.9 MB is 91% of the image and dominates: 25-30 s in one stream (2.3 MB/s from
  `production.cloudfront.docker.com`, where the registry redirects).
- All blobs in parallel: 32.3 s in the first round, 17.8 s in the second (the CDN had them
  cached by then); one after another: 32.3 s and 34.6 s.
- The largest blob in parallel ranges: 1 part 25.3 s, 4 parts 16.9 s (3.4 MB/s), 8 parts 18.0 s,
  16 parts 17.4 s. The CDN answers ranges with 206.

**Conclusion:** the host-side client should fetch blobs in parallel and split large blobs into
about 4 ranges, for roughly 1.5x here; the rest is the link and the CDN. The big win is not
downloading at all: a blob cache keyed by digest, on developer machines and in CI. Anonymous pulls
are rate-limited by Docker Hub per IP, which shared CI runners hit quickly, so the client must
also take a token or a mirror when it gets HTTP 429.

### How long does stop() take?

**Command:** a scratch script stopping the BusyBox httpd test container (init on) three times,
then timing the guest steps of a stop on their own.

**Result:** `stop()` takes 34-57 ms in total: 18 ms to deliver SIGTERM (`unc kill`, which looks
the PID up through the cgroup), then 21 ms until `wait()` resolves (cgroup kill, unmounting the
container's root and its layer, rewriting the hosts file). A trivial guest command takes about
1 ms. The test asserts under 3 s only as a loose bound.

### Building the image straight from the layer tars

**Commands:** `spikes/13-mkfs-tar.mjs` (synthetic layers), `13b-mkfs-tar-overwrite.mjs`,
`13c-mkfs-incremental.mjs` and `14-tar-vs-unpack.mjs` (node:24-alpine and postgres:17-alpine),
with erofs-utils 1.9 from Alpine.

**Result:**
- `mkfs.erofs --tar=f` reads a tar (also from stdin) and keeps owners, modes and symlinks.
  `--aufs` turns OCI whiteouts (`.wh.name`, `.wh..wh..opq`) into overlayfs whiteouts.
- `--incremental=data` adds a layer onto an existing image and, with `--ovlfs-strip=1`, gives a
  flattened result on small synthetic layers. **On real layers it corrupts the image:** after the
  second node layer, `/etc/passwd`, `/etc/apk` and most of `/usr` fail with EUCLEAN ("Data
  consistency error"), and the next steps refuse the image. erofs-utils marks the mode
  experimental. Not used.
- What works: **one erofs image per layer tar (`--tar=f --aufs`), stacked with overlayfs, then one
  plain `mkfs.erofs` of the merged directory.** overlayfs applies whiteouts and opaque directories
  itself. Compared file by file (type, mode, owner, size, symlink target, md5 of content) with the
  image built by unpacking onto ext4: identical for node (3496 entries) and postgres (3892 entries,
  including a whiteout), once the root directory gets mode 0755 (layers rarely carry an entry for
  `./`, and `mkfs.erofs --tar` then makes the root 0777).
- Time in the guest: 0.62-0.73 s for node and 0.83-0.86 s for postgres, against 10.4 s and 15.4 s
  for unpacking plus mkfs. Decompressing the layers on the host with Node's zlib takes 0.36-0.56 s
  and 0.65-0.88 s. No ext4 work disk.
- The determinism flags need care: `-T0` alone sets every file's mtime to 0. Python, for one,
  compares source mtimes with its `.pyc` files, so the build should keep the tar mtimes
  (`--preserve-mtime`) and set the root's mtime to a fixed value itself.

**Conclusion:** the build decompresses and verifies layers on the host, and the builder VM turns
each layer tar into an erofs image and merges them through overlayfs. Unpacking disappears.

### Does the tar path keep xattrs, hard links, special files and mtimes?

**Commands:** `spikes/15-extended-compare.mjs` with `spikes/15-tar-reference.py`. The reference is
computed from the layer tars on the host (Python's `tarfile`, which reads PAX xattrs), applying the
layers in order with OCI whiteout and opaque-directory rules; the unpack path cannot serve as the
reference, because BusyBox `tar` drops xattrs. The image is built the new way (one erofs per layer
with `--tar=f --aufs`, overlayfs merge, `mkfs.erofs -T0 --mkfs-time` of the merge) and compared
entry by entry: type, mode, owner, size, md5, symlink target, device numbers, mtime, all xattrs
(`getfattr -d -m -`), and hard-link groups (by inode).

**Result (measured, 2026-12-03):**

| Image | Entries | xattrs (capabilities) | Hard-link groups | Devices / FIFOs | Root from `./` | Differences |
| --- | --- | --- | --- | --- | --- | --- |
| synthetic, 2 layers | 23 | 2 (1) | 2 | 2 / 1 | yes, 0750 | 0 |
| node:24-alpine, 4 layers | 3,496 | 0 | 0 | 0 / 0 | no | 0 |
| postgres:17-alpine, 9 layers | 3,892 | 0 | 111 | 0 / 0 | no | 0 |

- No `trusted.overlay.*` attribute is left in any result; no directory has a different mtime.
- The synthetic layers (`15-tar-reference.py synth`) hold what the real images lack:
  `security.capability` (`cap_net_raw+ep`) and a `user.*` xattr, a file overwritten with a new
  xattr in the next layer, two hard-link groups, a character and a block device, a FIFO, distinct
  mtimes, a whiteout, an opaque directory, and an explicit `./` entry (mode 0750) in the first
  layer only.
- **Negative controls (measured):** building the same synthetic image wrongly on purpose is caught
  every time: without `--mkfs-time` (mtimes reset) 14 differences, with xattrs disabled (`-x -1`)
  2, with hard links turned into copies 4 (393 for postgres).
- **Hard links and size (measured):** postgres is 291,373,056 bytes with its hard links and
  291,733,504 bytes with them turned into copies: the links save 360,448 bytes (0.12%).
- Sockets are not covered: a tar cannot hold them.
- `mkfs.erofs -T0` without `--mkfs-time` sets every mtime to 0; `-T0 --mkfs-time` keeps the files'
  own mtimes and fixes only the build time, so the image stays deterministic.

### The real build, measured

**Commands:** `untainer build <ref>` (`packages/untainer/src/cli`), on the same machine,
2026-12-03; the steps come from `build()`'s step timings. `pnpm test:e2e`
(`packages/untainer/test/oci.e2e.test.ts`) repeats the build and run checks.

| Image | Cache | Resolve | Download | Build | Pack | Total |
| --- | --- | --- | --- | --- | --- | --- |
| node:24-alpine | empty | 2.0 s | 19.4 s | 16.2 s | 0.7 s | 43.6 s |
| node:24-alpine | blobs cached | 1.1-1.8 s | 0 | 1.0-1.2 s | 0.6-0.7 s | 3.3-3.4 s |
| postgres:17-alpine | empty | 1.6 s | 41.4 s | 1.6 s | 1.3 s | 46.1 s |

- The 16.2 s build step of the first node row was a bug, not the builder: finding the root
  directory's attributes read every layer tar through a reader that copied its buffer on every
  chunk (quadratic). With a linear reader that skips file contents it takes 57 ms instead of
  12,338 ms, and the step takes about 1 s.
- Downloads ran in parallel, large blobs in 4 ranges: 19.4 s for node against about 32 s one
  blob after another (see "Downloading blobs from Docker Hub").
- A cached rebuild gives the same layer digest every time.
- The process used to stay alive about 5 s after a build: the VM's shutdown left a timer armed.
- Postgres built this way is ready 5.9 s after `run()` (initdb included), answers `select 1`
  through `container.exec()` as user `postgres`, and stops cleanly (exit code 0) in 105 ms.
- node:24-alpine from the same build answers HTTP as user `node` (uid 1000).

**A cold build, stage by stage (measured, 2026-12-03, two runs, each with an empty
`XDG_CACHE_HOME`, so the toolbox was cold too; scratch script timing each stage of `build()`):**

| Stage | Run 1 | Run 2 |
| --- | --- | --- |
| resolve (token, index, manifest, config) | 3,166 ms | 1,671 ms |
| download, decompress and verify the layers | 19,323 ms | 18,005 ms |
| toolbox packages from Alpine's CDN | 1,123 ms | 725 ms |
| builder start (unpack the toolbox, boot the VM) | 193 ms | 187 ms |
| root attributes | 62 ms | 62 ms |
| erofs image in the guest, copied out | 921 ms | 902 ms |
| pack into chunks | 672 ms | 643 ms |
| builder shutdown and process exit | 3 ms | 2 ms |
| **total** | **25.5 s** | **22.2 s** |

- Of the download stage, decompressing and checking `diff_ids` takes 444 ms (measured with the
  blobs cached and the tars removed); the rest, about 17.5-18.9 s, is the network.
- The first cold build in the table above took 43.6 s. The 21 s that its steps did not explain were
  two bugs, both fixed since: 12.3 s of quadratic tar reading inside the build step (measured on its
  own: 12,338 ms, now 62 ms), and about 5 s after `build()` returned, when an armed shutdown timer
  kept the process alive (measured: `build()` returned at 3.3 s, the process exited at 8.4 s).
  Starting the builder, toolbox included, ran before the `build` step and was in no step; it takes
  about 0.9-1.3 s cold and 0.2 s with the toolbox cached.
- So a cold build is now the network plus about 3.5-4 s, and the network is where any further
  gain is.

### The root file system as a tree over 9p, instead of erofs through a loop device

**Question:** is it faster to serve the image's files over 9p (a custom `Fs`, the overlay's
lowerdir) than one erofs file over 9p through a direct-I/O loop device, since the host then does
the file operations?

**Script:** `spikes/16-9p-rootfs.ts` (functional checks in `spikes/16-9p-rootfs-checks.ts`), on
Node with the inline kernel, 2026-12-03, three runs per row. The runtime is the same in every
variant; only the layer mount differs:

- **erofs**: the current way, chunks read from the image directory, zstd and hashes checked;
- **erofs in memory**: the same erofs file, decompressed into memory before the start, so that
  the host serves raw bytes as it does for the tree;
- **tree**: the image's layer tars applied in order on the host and served file by file from
  memory.

Cold is the first `run()` in a new VM. Warm is a second `run()` after the first container
stopped, while another container of the same image keeps the layer mounted. The time runs from
`run()` until the probe passes (HTTP for node, TCP 5432 for postgres, initdb included).

| Image | Variant | Cold | Warm | 9p requests cold / warm | Read cold | Guest used / page cache |
| --- | --- | --- | --- | --- | --- | --- |
| node:24-alpine | erofs | 664-693 ms | 448-571 ms | 987 / 0 | 50.2 MB | 67 / 50 MiB |
| node:24-alpine | erofs in memory | 563-592 ms | 479-482 ms | 987 / 0 | 50.2 MB | 67 / 50 MiB |
| node:24-alpine | tree | 560-585 ms | 466-479 ms | 795 / 33 | 49.8 MB | 67 / 49 MiB |
| postgres:17-alpine | erofs | 5826-5968 ms | 5722-5847 ms | 963 / 0 | 37.0 MB | 104 / 88 MiB |
| postgres:17-alpine | erofs in memory | 5652-5848 ms | 5686-5826 ms | 963 / 0 | 37.0 MB | 104 / 88 MiB |
| postgres:17-alpine | tree | 5872-6662 ms | 5768-5826 ms | 5934 / 3806 | 36.3 MB | 103 / 88 MiB |

All measured. Guest memory comes from `/proc/meminfo` at readiness after the cold start
(`MemTotal - MemFree`, and `Cached`); before the first container it was 7 / 2 MiB in every run.
The request and byte counts were the same in all three runs of a row.

**The requests, by kind (measured, cold / warm):**

- erofs: only reads (979 for node, 955 for postgres); the rest of the requests are the walk to
  the one file. Warm: none, everything is in the guest's page cache.
- tree, node: 75 / 13 getattr, 0 / 0 readdir, 11 / 11 open, 698 / 0 read, 2 / 0 readlink;
  12 / 1 answered with an error (lookups of names that do not exist).
- tree, postgres: 2878 / 1721 getattr, 33 / 33 readdir, 967 / 967 open, 941 / 0 read,
  30 / 0 readlink; 133 errors cold.
- The guest mounts the tree with `cache=0x3` (file data and metadata cached) and
  `metatimeout=1000`, so file data stays in its page cache, but lookups and opens still reach
  the host after a second.

**Does the tree work at all? Yes, for both images** (checked with the script above, against the
root of a running container):

- overlay accepts the 9p mount as its lowerdir; node and postgres start from it, and their
  binaries and `ld-musl` are exec'd and mmapped from it (`/proc/PID/maps`);
- owners and modes are kept, setuid, setgid and sticky bits included (`/home/node` 1000:1000
  2755, `/var/lib/postgresql` 70:70 1777, `/var/run/postgresql` 70:70 3777);
- hard links work when the `Fs` gives the same `ino`: postgres' 111 hard-linked files (time zones)
  show shared inode numbers and the same link counts as under erofs;
- the full listing (path, mode, owner, size, link count, mtime, type) is the same as under erofs
  for both images, except that directories report size 0;
- what it cannot carry: unkernel's `Fs` has no extended attributes (no xattr calls, and the guest
  mounts 9p with `noxattr`), so `security.capability` and every other xattr are lost; and its file
  types are only file, directory and symlink, so no device nodes, FIFOs or sockets. Neither image
  has any, so the checks above do not show the loss.

**Conclusions:**

- The mount method makes no measurable difference here: the tree and the erofs file served from
  memory are within the spread of each other, cold and warm, with the same guest memory and about
  the same bytes read.
- The 90-110 ms that the current way loses cold on node goes to reading chunks from disk,
  decompressing them and checking their hashes on the host, not to erofs or the loop device.
- The tree makes 6 times more requests for postgres and keeps reaching the host when warm
  (3806 requests); in a browser, where the `Fs` runs on another thread than the kernel, each
  request costs more than here. Not measured there.

### The runtime in a browser tab

**Questions:** does the runtime work in a browser with the VM in a worker and the layers served
by a custom `Fs` from the page's thread? How much memory do Postgres and Node take together in a
tab, with and without direct I/O on the loop device? What does one 9p read cost there, can reads
be bigger, and what do chunks cost (fetch, zstd, hash)?

**Scripts:** run at commit `4bc824e`, before the chunk API changed (later commits do not run
them as they are). `spikes/17-browser/` (`browser.mjs` drives the installed Chrome 158 headless through
`playwright-core`; `node.mjs` runs the same `common.mjs` on Node 26.14), on macOS, 2026-12-03.
The runtime is the packed `packages/untainer/dist` with `worker: true`, the images are
`dist/postgres-17-alpine` and `dist/node-24-alpine` served over HTTP from localhost by
`server.mjs` (cross-origin isolated). Chrome 158 has no `DecompressionStream('zstd')`, so the
spike decompresses with `fzstd` (JavaScript) in both hosts. One run per row unless a range is
given.

**It works.** In the tab: `crossOriginIsolated` is true, `checkSupport()` is ok (JSPI,
memory64), the kernel is a `WorkerKernel` with the `shared` transport, the boot-time mount of
`/run/unc/bin` (an object tree) crosses to the worker, the layer files are mounted after boot
with reads that fetch and decompress chunks on the page's thread, `unc-helper loop` attaches them
with direct I/O (`dio=1`), and Postgres and Node run side by side (a 20,000-row table in
Postgres, 20 HTTP requests to Node).

**One 9p read, measured** (an `Fs` serving a file from memory, read in the guest with
`dd iflag=direct`, so every `read()` is one request; host time around the command minus the same
command with no reads, median of 3, 400 reads):

| Host | Kernel | 4 KiB | 64 KiB | 128 KiB |
| --- | --- | --- | --- | --- |
| Node | inline | 26 us | 44 us | 69 us |
| Node | worker | 46 us | 69 us | 119 us |
| Chrome | inline | 29 us | 54 us | 76 us |
| Chrome | worker | 59-60 us | 82-86 us | 142-145 us |

**Postgres, then Node, in one VM with 1024 MiB** (measured; guest memory from `/proc/meminfo`
with both running, `MemTotal - MemFree` and `Cached`; Chrome's memory is the resident size from
`ps` of the renderer process and of all the browser's processes):

| Host | Loop device | Postgres ready | Node ready | Guest used / page cache | Renderer / all Chrome |
| --- | --- | --- | --- | --- | --- |
| Chrome, worker | direct I/O | 6181-6214 ms | 1068-1072 ms | 172 / 143 MiB | 1208 / 1588 MiB |
| Chrome, worker | no direct I/O | 6193-6302 ms | 1088-1212 ms | 278 / 249 MiB | 1320 / 1700 MiB |
| Chrome, worker | direct I/O, read-ahead 512 KiB | 6316 ms | 1081 ms | 193 / 164 MiB | |
| Chrome, inline | direct I/O | 6243 ms | 1068 ms | 172 / 143 MiB | 1310 / 1686 MiB |
| Node, worker | direct I/O | 5965-6075 ms | 968-975 ms | 172 / 143 MiB | (process RSS 666 MiB) |

- Without direct I/O the guest keeps every layer page twice, as on Node: 106 MiB more here.
- The renderer's resident size hardly follows the guest's memory size: 445-472 MiB right
  after boot, and with both apps 1122 MiB at `memoryMiB` 512, 1208 MiB at 1024, 1276 MiB at 2048.
  `performance.measureUserAgentSpecificMemory()` reports 198-202 MiB for the page and its worker
  (the JavaScript heaps, chunk caches included). What the rest of the renderer holds was not
  broken down.

**Reads of the layer files during the two starts (measured):**

- Read-ahead 128 KiB (the default): Postgres 955 reads, 38 KiB on average (464 of at most 4 KiB,
  255 up to 64 KiB, 236 larger); Node 1044-1053 reads, 49 KiB on average.
- Read-ahead 512 KiB (set on the loop device right after it is attached): Postgres 768 reads,
  59 KiB on average; Node 737-753, 86 KiB. More chunks fetched (Postgres 229 instead of 213, Node
  279-281 instead of 263) and 21 MiB more page cache, no faster start.
- Read-ahead 2048 KiB (Node, inline): 736 and 735 reads, no fewer than with 512 KiB, and 42 MiB
  more page cache than the default.
- A read is at most 128 KiB: unkernel's 9p server offers an msize of 131072 (a constant in its
  host code) and the guest mounts with `msize=131072`; the SDK has no option for it. About half
  of the reads are 4 KiB metadata reads, which read-ahead does not change.

**What the chunks of one start cost on the page's thread** (the chunks Postgres or Node touched,
measured again one at a time after the run):

| Image | Chunks | Compressed / raw | Fetch | zstd (fzstd) | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| postgres:17-alpine | 213 | 21.5 / 55.7 MB | 119-136 ms | 230-247 ms | 19-21 ms |
| node:24-alpine | 263 | 26.2 / 68.9 MB | 137-154 ms | 270-297 ms | 24-25 ms |

On Node the same stages took 12-15 ms (reading the files), 232-291 ms (`fzstd`; the runtime itself
uses `node:zlib`) and 25-30 ms.

**Conclusions:**

- The custom `Fs` works in worker mode in the browser, and Postgres plus Node fit in a 1024 MiB
  guest with direct I/O (172 MiB used). Direct I/O stays: it saves 106 MiB in the tab too.
- Worker mode makes a read 30-70 us dearer than inline, about 30-70 ms over the roughly 1000 reads
  of a start; the start times do not show it.
- Bigger reads do not pay: msize caps a read at 128 KiB, and a larger read-ahead cuts reads by a
  fifth to a quarter but reads more chunks and keeps more page cache, with no faster start. The
  default stays.
- In the tab, decompressing chunks in JavaScript is the largest host cost of a start (230-300 ms
  per image), then fetching; hashing is small. Chrome 158 has no native zstd in
  `DecompressionStream`, so the browser needs a decoder (JavaScript or WebAssembly), and where it
  runs (the page's thread or a worker) is open.
- Measured in Chrome only; Firefox not yet.

### Where a tab's memory goes

**Question:** the renderer's resident size was 1.2 GB with Postgres and Node in a tab. What is
in it, and how much of it is untainer's and how much unkernel's?

**Scripts:** run at commit `b5e0641`, before the chunk API changed. `spikes/18-memory/`
(`browser.mjs` drives Chrome 158 and reads the renderer with
`ps` and `vmmap -w`; `scenario.mjs` runs the apps; `make-ext4.mjs` makes the ext4 images of the
baseline), 2026-12-03, Chrome 158 headless on macOS, guest 1024 MiB, VM in a worker. One run per
row.

**The measure.** What the system charges a process for (and what iOS limits an app by) is its
physical footprint: private dirty pages plus compressed ones. RSS also counts clean and shared
pages. The 1.2 GB of "The runtime in a browser tab" was the RSS of all three renderer processes
together. Measured again the same way (`spikes/17-browser`, which also holds the 64 MiB file of
its read benchmark), with each renderer apart: 1176 MiB in total, of which the tab's renderer
1001 MiB RSS and 590 MiB footprint, and two other renderers of Chrome 113 and 62 MiB RSS (25 and
12 MiB footprint). So the tab costs 590 MiB in that run, and 544 MiB in the scenario below,
which has no read benchmark.

**Footprint (measured, MiB; private dirty plus compressed pages from `vmmap -w`):**

| Scenario | Boot | Apps running | Apps stopped, guest caches dropped | 10 s later |
| --- | --- | --- | --- | --- |
| untainer, Postgres + Node | 119 | 544 | 537 | 537 |
| bare unkernel, ext4, Postgres + Node | 120 | 688 | 689 | 686 |
| untainer, node-hello alone | 117 | 310 | 310 | 307 |
| bare unkernel, ext4, node alone | 119 | 400 | 402 | 401 |

The bare baseline is unkernel without untainer: the same images as ext4 disks (made from the
same erofs images with `mkfs.ext4 -d`), served as HTTP disks, mounted read-only under an overlay
with a tmpfs upper, the apps started with `unshare` and `pivot_root`. Guest memory with both apps
running was the same in both (172 MiB used, 142-143 MiB page cache).

**What it is made of (untainer, Postgres + Node, apps running, 544 MiB):**

| Part | MiB | How it was measured |
| --- | --- | --- |
| The page, its worker, the compiled kernel, the booted guest | 119 | footprint right after boot |
| Guest memory the guest has touched since boot | 160-208 | fill experiment below (at least 160; the 48 MiB left unfilled can only add) |
| Decompressed chunks kept by the host | about 119 | JavaScript heap 134 MiB against 15 at boot (`measureUserAgentSpecificMemory`); the chunk caches held 118.9 MiB |
| Code the JIT generated | about 50 | the same run with `jit: false`: 494 MiB |
| Rest (other heaps; transient buffers, ours among them) | 48-96 | the remainder |

- **Guest memory is committed when the guest first touches it, and never given back.** In a
  bare VM: boot 119 MiB; 300 MiB written to a tmpfs, 418 MiB; the file removed and the caches
  dropped, still 418 MiB; 300 MiB written again, 422 MiB (the same pages); 600 MiB asked for, of
  which the tmpfs (half the guest's memory) took about 500 MiB, 615 MiB. So the
  guest's share is its peak use, not its current use: with both apps stopped (10 MiB used) the
  footprint stays at 537 MiB.
- **How much of the guest is committed (fill experiment):** after the apps stopped, a tmpfs was
  filled with all of the guest's free memory but 48 MiB; the footprint grows only by the pages not
  committed before. Committed guest memory before the fill: untainer both apps about 167 MiB,
  bare both about 169 MiB, untainer node about 68 MiB, bare node about 69 MiB (each to within the
  48 MiB left unfilled). The guest's share is the same with and without untainer.
- **The second doubling is real:** the host keeps decompressed chunks (up to 64 MiB per layer)
  while the guest keeps the same data in its page cache (143 MiB). With the cache cut to one
  chunk the live JavaScript heap fell to 17 MiB, but the footprint stayed at 544 MiB (one run):
  the 119 MiB moved from "chunks" to "rest". Every read then decompressed its chunk again (364 MiB
  decompressed instead of 119); that the engine keeps the pages of those transient buffers is an
  inference from this run, not measured. Starts got slower too (Postgres 7.0 s instead of 6.2 s,
  Node 1.9 s instead of 1.1 s). A smaller cache alone does not lower the footprint.
- **The JIT:** about 50 MiB for Postgres plus Node (12-14 MiB of compiled modules by
  `vm.stats().jit`); without it Postgres took 9.3 s to be ready instead of 6.2 s.
- **untainer's share and unkernel's:** of the 544 MiB, unkernel's are the boot footprint (119),
  the guest's memory (160-208) and the JIT (about 50): 329-377 MiB. untainer's are the
  decompressed chunks (about 119) and the part of the 48-96 MiB rest that is our transient
  buffers (not separated): 119-215 MiB. For node alone (310 MiB): boot 117, guest at least 61,
  chunks about 65, rest and JIT together at most 67 (the JIT was not measured apart there).
- **Against bare unkernel:** bare is larger (688 against 544 MiB with both apps, 400 against
  310 MiB for node alone). Its JavaScript heap was 158 MiB (unkernel's HTTP disk keeps the blocks
  it read) and the guest's share the same as with untainer; its JIT share was not measured.
- Measured in desktop Chrome only; WebKit, Safari and an iPad were not measured.

### Chunk decoders in the browser, and a store of raw chunks

**Question:** which decoder for the chunks in a browser, in which format, on which thread? Should
a persistent store keep chunks decompressed?

**Scripts:** run at commit `b5e0641`, before the chunk API changed (`prepare.mjs` uses it).
`spikes/19-decoders/` (`prepare.mjs` records the 476 chunks a start of Postgres and
Node reads, 124.6 MB uncompressed, and writes them in every candidate format; `browser.mjs` runs
the comparison; `store.mjs` the OPFS part), Chrome 158 headless on macOS, 2026-12-03, chunks
served from localhost. Each variant ran twice; the second run is reported.

`DecompressionStream` formats accepted (detected): Chrome 158 `gzip`, `deflate`, `deflate-raw`;
Playwright's WebKit 27.2 the same and `brotli`. Neither accepts `zstd`.

**Fetch, decode and SHA-256 of the 476 chunks one after another, Chrome (measured):**

| Decoder | Format | Size | Fetch | Decode | Longest decode | SHA-256 | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| fzstd (JavaScript) | zstd, level 3 (as packed) | 47.7 MB | 263 ms | 493 ms | 6 ms | 44 ms | 902 ms |
| fzstd | zstd, level 19 | 41.1 MB | 256 ms | 517 ms | 6 ms | 44 ms | 919 ms |
| zstddec (WebAssembly) | zstd, level 3 | 47.7 MB | 253 ms | 138 ms | 1 ms | 43 ms | 537 ms |
| zstddec | zstd, level 19 | 41.1 MB | 240 ms | 164 ms | 1 ms | 43 ms | 549 ms |
| native `DecompressionStream` | gzip, level 9 | 48.7 MB | 246 ms | 278 ms | 2 ms | 43 ms | 670 ms |
| native | deflate, level 9 | 48.7 MB | 248 ms | 275 ms | 4 ms | 42 ms | 668 ms |
| native | deflate-raw, level 9 | 48.7 MB | 245 ms | 276 ms | 6 ms | 41 ms | 664 ms |

In a dedicated worker, fetching, decoding and hashing there (Chrome, measured): fzstd 936 ms in
total, zstddec 521 ms, native gzip 670 ms, deflate 669 ms, deflate-raw 667 ms; zstd level 19:
fzstd 1001 ms, zstddec 543 ms. With every decoded chunk transferred back to the page's thread
(as the 9p server there needs it): zstddec 492 ms, zstd level 19 559 ms, gzip 658 ms; the page's
handler took 0.1-0.2 ms for all 476 chunks (124.6 MB).

**The same in Playwright's WebKit 27.2 (measured):** decode on the page's thread: fzstd 365 ms,
zstddec 125 ms, gzip 238 ms, deflate 242 ms, deflate-raw 241 ms, Brotli (37.8 MB) 442 ms; fetch
435-462 ms for every format. In a worker with transfer back: zstddec 760 ms in total (decode
135 ms), gzip 899 ms (288 ms); the page's handler 0-0.1 ms. WebKit does not report long tasks, so
blocking was not observed there.

- No variant made a long task (50 ms or more) on the page's thread: one chunk decodes in at most
  6 ms. The decoding is still page-thread time (138-517 ms per start, in small pieces) that an
  app on the page shares; in the worker variant the page's thread only receives the bytes, at no
  cost in total time.
- zstd with the WebAssembly decoder is the fastest in total in both browsers, about 2 times
  faster to decode than their native gzip, with 1 MB less to fetch. Brotli is the smallest
  (21% less than zstd level 3) and the slowest to decode in WebKit; Chrome cannot decode it.

**A persistent store with raw chunks (OPFS in a worker, synchronous access handles, the same 476
chunks, measured, two runs):**

| Stored | On disk | Reading them back | With decoding |
| --- | --- | --- | --- |
| raw | 124.6 MB | 193-196 ms | none |
| zstd | 47.7 MB | 181-182 ms | 302-308 ms with zstddec, 698-797 ms with fzstd |

Raw chunks save about 110 ms per warm start (against zstddec) for 2.6 times the disk space;
reading takes the same time for both, so it is the per-file cost, not the bytes. Chrome only. In
the first attempt the browser closed during this part, after the decoder runs; run on its own
(`store.mjs`) it completed twice. The cause was not found.

### Other browsers

**Script:** `spikes/20-browsers/run.mjs` (start node-hello from `dist/node-24-alpine` with the VM
in a worker, fetch its HTTP answer; zstd through zstddec), 2026-12-03, macOS.

| Browser | Support (`checkSupport()`) | Result |
| --- | --- | --- |
| Chrome 158 | JSPI, memory64, cross-origin isolated | node-hello answers; boot 177 ms, ready 863 ms (measured) |
| Playwright WebKit 27.2 | JSPI, memory64, cross-origin isolated | node-hello answers; boot 215 ms, ready 1074 ms (measured) |
| Safari 27.0 (installed, opened without a driver by `safari.mjs`) | JSPI, cross-origin isolated, no memory64 | node-hello answers; boot 226 ms, ready 1296 ms (measured) |
| Firefox 159 (Playwright's build), on this Mac | not reached | the browser exits at launch ("Could not find profile folder"), also outside any sandbox; no other Firefox on this machine |
| Firefox (Playwright's build) on Linux, in CI (`browser tests (firefox)`) | worker mode works | the hello image starts and answers, a second start fetches only the manifest, a damaged chunk is `ERR_CHUNK_HASH` (2026-12-03) |

Playwright's WebKit is not Safari: Safari 27.0 has no memory64, so it runs the 32-bit kernel.
An iPad was not tested. Firefox is tested in CI on Linux (`pnpm test:browser` with
`UNTAINER_BROWSERS=firefox`).

### The chunk pipeline in a tab: cache bound, buffer pool, chunk size

**What changed** (after "Where a tab's memory goes"): images over HTTP go through a store
(OPFS, else IndexedDB) and a decoder worker (zstd in WebAssembly, SHA-256 there too), and every
image shares one cache of decompressed chunks bounded in bytes, over a pool of reused buffers.

**Script:** `spikes/21-stores/` (`browser.mjs`: Chrome 158 headless, physical footprint from
`vmmap -summary`, the runtime's `cache.stats`), 2026-12-03, Postgres then Node in one VM of
1024 MiB in a worker, cold (an empty store). Two runs per row; ranges are the two runs.

| Cache bound | Footprint, apps running | Postgres ready | Node ready | Decompressions | Decode time | Buffers allocated | Chunks fetched |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 451 MiB | 6746-6793 ms | 1692-1699 ms | 2248 | 896-903 ms | 3 | 737-741 (73.1-73.5 MB) |
| 8 MiB | 415-417 MiB | 6152-6159 ms | 961-1074 ms | 653 | 290-296 ms | 35 | 467 (46.8 MB) |
| 16 MiB (default) | 423-426 MiB | 6114-6127 ms | 967-971 ms | 558 | 253-255 ms | 67 | 467 (46.8 MB) |
| 64 MiB | 471-474 MiB | 6070-6242 ms | 966-971 ms | 467 | 221-224 ms | 259 | 467 (46.8 MB) |

- Before this change the same start took 544 MiB (decompressed chunks up to 64 MiB per layer,
  a new buffer for each). With the 16 MiB cache it takes 423-426 MiB; the JavaScript heap fell
  from 134 to 33 MiB. Starts are as fast as before (Postgres 6.2 s, Node 1.0-1.1 s then).
- Without a cache every read decompresses its chunk again: 4.8 times more decompressions, slower
  starts, and more fetches (a chunk read again before its copy reached the store is fetched
  again). 8 and 16 MiB are within 10 MiB of each other; 16 MiB stays the default (fewer
  decompressions, the same starts). The decode time is spent in the worker, not on the page's
  thread.
- A second start in the same tab (16 MiB, measured once): only the two manifests were fetched;
  every chunk came from the store.

**Chunk size (cache 16 MiB; images built with `--chunk-size`; two runs):**

| Chunk size | Footprint | Postgres ready | Node ready | Chunks fetched | Compressed bytes fetched | Decode time | Both images compressed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 256 KiB | 423-426 MiB | 6114-6127 ms | 967-971 ms | 467 | 46.8 MB | 253-255 ms | 171.6 MB |
| 128 KiB | 424-426 MiB | 6129-6232 ms | 1066-1070 ms | 834 | 43.6 MB | 240-246 ms | 179.9 MB |
| 64 KiB | 431-432 MiB | 6229-6426 ms | 1164-1173 ms | 1530 | 40.5 MB | 294-313 ms | 183.5 MB |

Smaller chunks fetch 7% (128 KiB) and 13% (64 KiB) fewer bytes until ready, for 1.8 and 3.3
times the requests, slower Node starts on localhost, and 5% and 7% larger images; the footprint
does not change. 256 KiB stays the default. Whether fewer bytes pay for more requests on a real
network was not measured.

### Footprint over a long run

**Question:** the host never gets back a guest page, and Linux fills free memory with page
cache. Does the tab's footprint then grow to the guest's memory size?

**Script:** `spikes/21-stores/browser.mjs readall`: after Postgres and Node are ready, every file
of both images is read in the guest (`cat` of each file on the layers' mounts), 2026-12-03,
Chrome, cache 16 MiB, one run per row.

| `memoryMiB` | Footprint, apps running | Footprint after reading everything | Guest used / page cache after |
| --- | --- | --- | --- |
| 512 | 421 MiB | 899 MiB | 480 / 438 MiB (the guest is full) |
| 1024 | 422 MiB | 964 MiB | 548 / 505 MiB |
| 2048 | 444 MiB | 992 MiB | 548 / 505 MiB |

- Yes: the footprint follows the guest's page cache up. Both images together are 459 MB, so with
  1024 and 2048 MiB the guest held all of them and still had free memory; with 512 MiB it filled
  up (480 of 512 MiB) and the footprint stopped at 899 MiB. A guest that reads more than its
  memory ends at about its whole memory. So `memoryMiB` is the real bound of a tab's memory, plus
  the rest of the tab.
- The rest grew too: 258 MiB of footprint besides the guest's used memory while the apps ran,
  416 MiB after the read (125 MB more fetched, decompressed, stored). Not broken down; the fetch
  responses and the OPFS writes are the first suspects.
- **It is a high-water mark, not a leak** (`browser.mjs readall mem=512 starts=2`, with the store
  and with `nostore`, one run each): the apps started, everything read, the apps stopped and
  started again, everything read again. With the store: 419, 898, 891, 902 MiB. Without a store
  (every chunk fetched again, 440 MB in all): 429, 905, 898, 909 MiB. A second pass that fetched
  220 MB more added 4 MiB. With 512 MiB of guest memory the tab stays near 900 MiB.
- No build sets `profile.memoryMiB` by itself yet (only `untainer build --memory`), so a runtime
  still defaults to 1024 MiB in practice. The smallest `memoryMiB` that boots and runs an image
  was not measured.

### zstd level 3 against 19

**Script:** `spikes/22-zstd-level.mjs`: every non-zero 256 KiB chunk of postgres:17-alpine (1112
chunks, 291.5 MB), compressed one after another as `packLayer()` does, Node 26 on an M4 Pro,
2026-12-03, one run.

| Level | Time | Size |
| --- | --- | --- |
| 3 (default) | 644 ms | 110.5 MB |
| 19 | 31,405 ms | 95.5 MB (14% smaller) |
| 19 on 4 threads | 8,804 ms | |

Level 19 compresses about 49 times slower, so it is an option for published images
(`untainer build --zstd-level 19`), not the default. Decoding level 19 chunks took 26 ms more for
a start in Chrome (see "Chunk decoders in the browser").

### OPFS: open risk

In "Chunk decoders in the browser" the browser closed once during the OPFS part, after the
decoder runs; it was not reproduced. The browser tests now stress the store the browser picks
(`pnpm test:browser`: 400 keys of 256 KiB, every key written twice at once, read while written,
4 rounds): no error and no mismatch in Chrome 158 (OPFS) in 7 runs, and in Playwright WebKit 27.2
(IndexedDB) in 3 runs. Playwright's WebKit has `createWritable` but every OPFS write fails there
with `UnknownError`, so `browserStore()` now tests a write and falls back to IndexedDB. The close
stays an open risk until it is seen again.

The stress test found a real problem in Firefox (Linux, CI): a file being written to OPFS exists,
empty, before its data is there, and a read at that moment returned 0 bytes (400 of 400 values
read during the first round). Never an error, so a store read of a layer index would have broken
`loadImage()`. The OPFS store now treats an empty file as missing (no value is ever empty), and a
layer index from a store that does not parse is fetched again.

### A tab's memory without DevTools attached

**The earlier tab numbers were too high.** Playwright drives a page through the DevTools protocol
and enables its Network domain, and Chrome then keeps the bodies of the page's responses for
DevTools. In Chrome's own memory dump (memory-infra) that is PartitionAlloc's `buffer` partition:
228 MiB after the long run under Playwright, 10 MiB without it. Every footprint above measured
with Playwright (`spikes/18-memory`, `spikes/21-stores/browser.mjs`) includes that; it is not
untainer's and not unkernel's.

**Script:** `spikes/21-stores/direct.mjs`: Chrome 158 started directly (headless, no DevTools
on the page); the page asks a local server to measure it (`vmmap -summary` of its renderer) and
posts its result; with `dump`, Chrome's memory dump is taken through the browser target only
(Tracing, nothing attached to the page). 2026-12-03, cache 16 MiB, one run per row.

| Scenario | Under Playwright | Without DevTools |
| --- | --- | --- |
| Postgres + Node running, 512 MiB | 418-421 MiB | 346-351 MiB |
| after reading every file, 512 MiB | 888-899 MiB | 680-698 MiB |
| Postgres + Node running, 2048 MiB | 438-444 MiB | 366 MiB |
| after reading every file, 2048 MiB | 977-996 MiB | 763-782 MiB |

**What the 680-698 MiB at 512 MiB are** (after reading every file; measured, no DevTools):

| Part | MiB | How |
| --- | --- | --- |
| Guest memory | 482-512 | the guest is full (482 MiB used, 11 free); the host has at most all of it |
| malloc | 76-86 | memory dump; it was 31 at boot (the rest grows with the JIT's compiles and the VM's work) |
| PartitionAlloc | 39 | memory dump: 28.8 ArrayBuffers (the 16 MiB chunk cache and its pool among them), 10.3 Blink buffers |
| V8 heaps | 9 | memory dump (JavaScript of the page and its workers: 33 MiB by `measureUserAgentSpecificMemory`, which counts ArrayBuffers too) |
| Shared memory | 5 | memory dump |
| Rest: code (the compiled kernel, the JIT's modules), stacks, guard pages in use | about 50-75 | the remainder; the JIT's share was about 50 MiB in `spikes/18-memory` |

**At 2048 MiB (763-782 MiB):** the guest had 571-619 MiB committed (550 MiB used; filling its
free memory grew the footprint by 1387 MiB for 1408 MiB written, so 21 MiB of free pages had been
touched, to within the 48 MiB left unfilled), the allocators 123 MiB (malloc 73.5, PartitionAlloc
35, V8 8.8, shared memory 5.4), the rest about 20-70 MiB. The boot footprint grows with
`memoryMiB` (89 MiB at 512, 114 MiB at 2048): the kernel's page tables for the guest's memory.

So the growth over a long run is the guest's page cache: our side (allocators) stays within
about 125-140 MiB, and the second pass in "Footprint over a long run" added 4 MiB.

### The smallest guest memory

**Script:** `spikes/23-min-memory.mjs`: bisection of `memoryMiB` (16 MiB steps, then 8): start
the image, wait for its probe, check it (node: an HTTP answer; postgres: `select 1` through
`exec`), and sample MemTotal - MemAvailable every 100 ms. Node 26 on an M4 Pro, 2026-12-03, one
run per value.

| Image | Starts with | Fails with | Peak MemTotal - MemAvailable |
| --- | --- | --- | --- |
| node:24-alpine (node-hello) | 48 MiB | 40 MiB: unkernel refuses to boot ("not enough memory for the 1.5 MiB initrd (have 40 MiB, need at least 46 MiB)") | 20-26 MiB |
| postgres:17-alpine | 96 MiB | 88, 80, 64 MiB: postgres exits with code 1 before it is ready | 67-75 MiB |

The floor of node-hello is unkernel's own (46 MiB). The tab at that memory, in Chrome without
DevTools (`direct.mjs`), after reading every file of the image:

| Image | `memoryMiB` | Footprint running | After reading everything |
| --- | --- | --- | --- |
| node:24-alpine | 48 | 166 MiB | 163-168 MiB |
| postgres:17-alpine | 96 | 255 MiB | 257-279 MiB |

**What the build records** (`untainer build --probe ...`): every start of the build (the one
that lays the image out, and the profiling one) samples MemTotal - MemAvailable until the probe
passes and 2 s more; the build records `memoryFor(max of the peaks)`: the peak rounded up to
32 MiB, twice that, plus 32 MiB (`packages/untainer/src/build/profile.ts`). That gives 96 MiB for
node (floor 48) and 224 MiB for postgres (floor 89-96).

**The same build, ten times.** **Script:** `spikes/25-memory/repeat-build.ts <node|postgres> 10`
(the image's own digest stays the same across the ten), Node 26 on an M4 Pro, 2026-12-04:

| Formula | node:24-alpine | postgres:17-alpine | Peaks of the starts (MiB) |
| --- | --- | --- | --- |
| earlier: the profiling start's peak, twice, plus 32, rounded up to 16 | 96 in 10 of 10 | 192 in 7, 208 in 3 | node 30; postgres 78-82 and 77-85 |
| now: the highest peak of all starts, rounded up to 32, twice, plus 32 | 96 in 10 of 10 | 224 in 10 of 10 | node 30; postgres 77-84 and 79-89 |

Postgres' peak moves by up to 12 MiB from start to start, across the 80 MiB the earlier formula
rounded at. The 32 MiB step puts the measured range (77-89) inside one step (65-96), 7 MiB
below the next. `test/build.vm.test.ts` ("three builds record the same manifest, memory
included") checks it on the hello image.

**Across platforms** (the same script, `postgres 3`, Linux in Docker on macOS, not CI, Node 24,
2026-12-05): Linux arm64 peaks 79-80, Linux x86_64 under emulation 79-82, and 224 MiB recorded in
each of the six builds, as on macOS. The highest peak seen anywhere is 90 (macOS, in a later build with
the memory guard), 6 MiB under the next step at 96.

### A guest that stops answering after running out of memory

**Seen in:** `test/memory.vm.test.ts`, "the kernel kills the largest process": a VM of 256 MiB, one
container's awk holds 192 MiB, a second container's awk grows 1 MiB at a time. unkernel
`0.3.0-261202-b033dc7`.

**Script:** `spikes/29-oom-hang/run.ts [runs] [label]` runs that scenario through the public API,
each run in a child process killed after 180 s, and counts how the guest fared; the results of
every row below are in `spikes/29-oom-hang/results/`. 2026-12-05; macOS: M4 Pro, Node 26.14.0;
amd64: Linux x86_64 under emulation, Docker on macOS (not CI), Node 24, run with nothing else of
ours on the host. A run hangs in one of three ways:

- **silent:** the guest stops answering: `exec()` gets `PtyError: kwtty: no terminal server on
  vsock port 1022 within 30000 ms`, and the console prints nothing more;
- **stuck:** the guest answers, but the growing awk is never killed: it sits out of memory with no
  out-of-memory event for 120 s, until a new `exec()` (kwtty forking) invokes the killer;
- **blocked:** the host's event loop stops: with the kernel on the main thread, the thread stays
  inside its WebAssembly (100% CPU, `WasmReturnPromiseOnSuspend` at the bottom of the stack) and no
  host timer fires, not even the 30 s of kwtty.

"Kernel events" counts the runs with an out-of-memory event that a kernel thread or kwtty invoked
for an allocation of order 1 or more (`kthreadd invoked oom-killer: ... order=2`, a kernel stack
in `kernel_clone`): the last event before every silent hang.

| Runtime | macOS: hangs / runs (silent, stuck, blocked) | Kernel events | amd64: hangs / runs (silent, stuck, blocked) | Kernel events |
| --- | --- | --- | --- | --- |
| before: kills read with `dmesg` in the guest, the command's pid polled after the start | 1 / 60 (1, 0, 0) | 5 | 5 / 30 (4, 0, 1) | 14 |
| a: kills read from the console on the host, no guest command | 3 / 60 (0, 2, 1) | 14 | 6 / 30 (2, 4, 0) | 11 |
| b: a, and a silent guest after running out of memory is `ERR_OOM` | 2 / 60 (0, 2, 0) | 12 | 5 / 30 (1, 1, 3) | 5 |
| c: b, and `vm.min_free_kbytes` 4096 (default 1981) | 0 / 60 | 0 | 0 / 30 | 16 |
| c: b, and `vm.min_free_kbytes` 8192 | 0 / 60 | 6 | 1 / 30 (1, 0, 0) | 15 |
| c: b, and `vm.min_free_kbytes` 16384 | 2 / 60 (0, 1, 1) | 3 | 3 / 30 (2, 0, 1) | 15 |
| c as shipped: 4096 set by `unc init` | 0 / 60 | 2 | 2 / 30 (0, 2, 0) | 18 |

- **a and b** change what the host reads and reports, not the guest: b's row repeats a's and shows
  the noise (5 of 120 and 11 of 60 hangs over the two). Reading the console fixed the attribution
  (a hang no longer loses whose kill it was; before, a silent guest left the second container
  without `oomKilled`). It took away the guest commands that ran while memory was out (the pid
  polling, `dmesg`), and with them their forks, which had made the kernel kill the growing awk
  sooner: the stuck hangs appear only from a on.
- **c** (rows set through the script's `MIN_FREE_KBYTES`, after boot, then as shipped, then once
  more with `VMSTAT=1`): 4096 kB had 3 hangs in 210 runs, against 16 in 180 at the default, and
  no silent or blocked one: the three are stuck, on amd64, where the first container was not
  killed either (no out-of-memory event at all for 120 s). It does not remove the failed order-2 allocations: on amd64
  9 to 18 runs in 30 had one at every value, against 5 to 14 at the default. 8192 was no better (1 in 90), 16384 worse (5 in 90). The runtime sets
  4096 at boot, unless the kernel's own default is higher (it grows with memory: 1981 at 256 MiB,
  4039 at 1 GiB). At 256 MiB it lowers MemAvailable by 3.0 MiB (16384: by 21 MiB); at 1 GiB, where
  the build measures an image's memory, by 0.05 MiB, so the memory builds record does not change
  (`spikes/29-oom-hang/memavailable.mjs`, three runs each, the same to 0.1 MiB).
- **What stuck is:** `VMSTAT=1` adds the guest's reclaim counters before the first container and
  after the run (`c-vmstat-amd64.jsonl`, amd64, 4096 kB: 1 stuck in 30). In the stuck run the
  kernel scanned 749,206 pages in direct reclaim, stalled 13,021 times and reclaimed 379, with 442
  file refaults. Of the 29 runs that went on, 19 scanned at most 2,973 pages without a stall, and 10
  went through the same kind of stretch (3,053 to 447,593 pages scanned, 2 to 10,615 stalls) that
  made the run at most 0.6 s longer. So not a page cache that thrashes, but reclaim that keeps finding a page
  now and then, which counts as progress, so the kernel does not decide it is out of memory; mostly
  that ends soon, once in 30 it did not. A new process (kwtty for `exec()`) needs an order-2
  allocation that reclaim cannot satisfy, which ends it: the guest answers, and the kill follows.
- **Without untainer:** `spikes/28-oom-tty/repro.mjs 40` does the same with plain unkernel
  (`spawn()` of the two awks, `exec()` every 50 ms meanwhile, then `echo ok`): 0 hangs in 40 runs,
  with 2 events invoked by `kthreadd`/`kwtty`. No small reproduction, so a note for unkernel's
  author, not an issue: `docs/upstream/oom-fork-guest-stops-answering.md`.

**The memory guard, and a guest asked nothing while out of memory** (2026-12-05, the same script,
now with `GUARD=<belowKiB>/<forMs>`; "guard" counts the kills the guard asked for, "kernel" the
out-of-memory kills the kernel decided on itself):

| Runtime | macOS: hangs / runs (silent, stuck, blocked) | kills: guard / kernel | amd64: hangs / runs | kills: guard / kernel |
| --- | --- | --- | --- | --- |
| guard 4096 kB / 500 ms, kwtty -1000 | 2 / 60 (2, 0, 0) | 2 / 118 | 0 / 30 | 0 / 60 |
| guard 8192 kB / 1000 ms, kwtty -1000 | 4 / 60 (4, 0, 0) | 4 / 116 | 0 / 30 | 0 / 60 |
| guard 16384 kB / 2000 ms, kwtty -1000 | 1 / 60 (1, 0, 0) | 1 / 119 | 0 / 30 | 0 / 60 |
| guard 8192 / 1000, console shell asked when silent (twice) | 3 / 120 (3, 0, 0) | 3 / 237 | - | - |
| and the cleanup after a kill waits for 2 s without out-of-memory lines (twice) | 0 / 120 | 0 / 240 | - | - |
| that, guard 4096 kB / 500 ms | 0 / 60 | 0 / 120 | 0 / 30 | 0 / 60 |
| that, guard 8192 kB / 1000 ms (the default) | 0 / 60 | 0 / 120 | 0 / 30 | 0 / 60 |
| that, guard 16384 kB / 2000 ms | 0 / 60 | 0 / 120 | 0 / 30 | 0 / 60 |

- The guard ended every stuck run: no stuck one in 270 runs with it. But on macOS every run in
  which it acted was silent afterwards, and it acted only in runs where the second awk was not
  killed within a second, after the first one had been.
- **What silent is:** the console's own shell, which needs no kwtty, showed kwtty alive and
  sleeping with its one socket, and 233 MB of 247 MB available (3 silent runs); killing kwtty
  (init starts it again) did not bring the guest back (1 run). In each, the runtime had started its
  clean-up after the first kill (a new vsock connection, a fork in kwtty) in the second when memory
  was out. The guess: the guest's vsock transport loses what it needs in that second and does not
  recover; the note for unkernel's author has it.
- The runtime now asks the guest nothing after a container's out-of-memory kill until the console
  has said nothing about memory for 2 s (30 s at most): no hang of any kind in 390 runs, and the
  kernel then killed the second awk itself every time, so the guard had nothing to do. `wait()` of
  a container killed this way takes about 2 s longer (median run 5.5 s instead of 3.5 s).
- **With the host asking meanwhile** (`POLL=exec` or `POLL=connect`: a third container is sent an
  `exec()` or a connection every 100 ms while memory runs out; the default guard; macOS, 60 runs
  each): `exec` 11 of 60 silent, `connect` 0 of 60. In every silent run the `exec()` in flight
  when memory ran out was the one that never came back (2 polls each), and the console's shell
  showed kwtty alive with its socket, as before. So the runtime's own clean-up no longer causes
  it, but an application that starts commands while the guest is out of memory still can: what
  protects it then is that the runtime gives up on such a guest (`ERR_OOM`, see `docs/runtime.md`,
  "A guest that stops answering"), not that it never happens. Probes over TCP (`connect`) did not
  cause it.
- **Every call ends, and then: is the guest still there?** With timeouts on every call into the
  guest (`docs/runtime.md`, "Calls into the guest end"), the same `POLL=exec` scenario with each
  poll's `exec()` limited to 10 s (`POLL_TIMEOUT`; 60 runs on macOS each; per run, the host's
  times of each failed poll and of the console's lines, since the second awk started):

  | Runtime | Commit | Runs with a lost call |
  | --- | --- | --- |
  | timeouts, no gate | ebb047a | 4 / 60 |
  | gate from the guard's mark to its kill line and 1 s | e676ee8 | 7 / 60 |
  | gate from any line about memory until 2 s without one (30 s at most), polls jittered (`JITTER=1`) | 28d745b | 0 / 60 |

  In all 11 runs that lost a call, the lost `exec()` was asked 126 to 147 ms after the second awk
  started: 40 to 60 ms after the kernel's kill of the first awk (86 to 90 ms), and about 1.1 s
  before the guard's mark (1208 to 1312 ms), which came because memory ran out again in that
  second. The call failed with `ERR_TIMEOUT` at its 10 s; the polls after it got no answer either
  (each `ERR_TIMEOUT`), and at 30.7 s the lost call's start ran out of unkernel's 30 s, which took
  the VM as gone (`ERR_OOM`): every call in flight ended with it, none hung, and none later
  worked (a raw `exec()` of `echo ok` got no terminal server either). So once a call is lost the
  guest does not come back, and the runtime ending is right.
- **The gate on the guard's mark held nothing:** the calls that were lost were asked a second
  before it. The gate that closes on the kernel's first line about memory and opens once the
  console has been quiet about it for 2 s held one poll in each of the 60 runs, for 1.95 to 2.2 s
  (`slowPolls`), and no call was lost; the guard never had to act (the kernel killed the second
  awk itself, as with the clean-up's same wait above). A call asked before that first line cannot
  be held; it is covered by its timeout and the VM's end only. The polls were jittered in that
  series only, so the rates of the three rows are not of the same polls; what ties the third to
  the gate is that it held a poll in every run.
- **The same on unkernel alone** (`spikes/34-oom-exec-unkernel/run.ts`: the base shell, no
  containers, unkernel's own API, an `exec()` of `true` every 100 ms; macOS): no lost call in 60
  runs from the initramfs, 60 runs with the programs on the ext4 data disk and a 64 MiB file read
  over and over (page cache to reclaim) and a guard in the console's shell (sysrq `f` after 2000
  reads under 8 MiB), and 10 runs with sysrq `f` forced 50 or 150 ms after the second awk started,
  while a call was in flight. There, the kernel killed the second awk 316 to 470 ms after its
  start: memory never stayed near 0 for the second that our guest goes through, so the guard in
  the console's shell never acted. No small reproduction, then.

- The guard stays, for what this scenario no longer shows: forced to act (a threshold above any
  memory, `test/memory.vm.test.ts`), it has the kernel kill the largest process, and the kill is
  attributed as any other. Its default, 8192 kB for 1000 ms, did as well as the others; its time is
  shorter than the 2 s the clean-up waits.
- **Healthy runs, with the default guard:** the VM tests (`pnpm test:vm`) pass with it on, and
  no kill by the guard or the kernel in `examples/compose` and postgres:17-alpine built with a profile under load (352
  MiB recorded) and given the profile's queries 5 times at that memory
  (`spikes/30-guard-healthy/postgres-load.ts 5`: MemAvailable 215-217 MB after each round).
- **Its cost:** 308 kB of the guest's memory (VmRSS, all locked; the heartbeat thread's stack is
  set to 64 KiB, at its default of 8 MiB locked it took 8.4 MB). The memory builds record did not
  change: node:24-alpine 96 MiB in 3 builds of 3 (peaks 30), postgres:17-alpine 224 in 3 of 3
  (peaks 80-90; 90 is the highest seen so far, 6 MiB under the next step)
  (`spikes/25-memory/repeat-build.ts`, macOS).
- **Also seen:** without a volume, a database's files live in the container's writable layer, a
  tmpfs of at most half the VM's memory. The same queries failed with `No space left on device`
  in their third round when each round kept its table, and in the fourth when it dropped it but
  did not `checkpoint` (WAL); nothing was killed. A volume for the data directory avoids it.

### The connection that does not come back

**Seen in:** `test/memory.vm.test.ts`, "a container killed by SIGKILL is not out of memory because
another container was" (a VM of 96 MiB; one container sleeps 3 s and kills itself, another one's
awk grows until it is killed): red in 2 of 4 runs with the VM in a worker on Linux x86_64 under
emulation (2026-12-05), `ERR_OOM` "no heartbeat for 30 s" instead of the second container's exit.

**Scripts:** `spikes/36-oom-worker/run.ts [runs] [label]` runs that test's scenario through the
public API (`UNTAINER_WORKER=0` for the VM on the main thread, `GUARD=<belowKiB>/<forMs>`), sees
the heartbeat through a module hook, and asks the guest afterwards through unkernel's own
`exec()` and through the console's shell, which needs no vsock. `spikes/37-oom-vsock-unkernel/run.ts`
runs the same on unkernel alone (`PROGRAMS=initramfs|9p|layer|layer-mount`, `KILL_AT=MS`).
Linux x86_64 is Linux in Docker on macOS (`tools/linux-in-docker.sh`, `PLATFORM=linux/amd64`),
not CI; macOS is an M4 Pro. 2026-12-06.

- **What breaks is the vsock, not the guest.** In every red run but one, `exec()` of `echo ok`
  through unkernel got no answer in 15 s, while the console's shell answered (asked in 6 of them):
  MemAvailable back at about 72 MB, kwtty sleeping, the guard's main thread sleeping and its
  heartbeat thread in `D`, inside its write to the heartbeat file (9p, over vsock). The heartbeat
  stops because the vsock does; commands and exit statuses stop with it, so the runtime ending is
  right, though "the guest stopped running" was not: the message now says the guest no longer
  answers the host.
- **What decides it is whether the kernel kills at once.** 90 runs of the test's scenario on
  x86_64, by what asked for the first kill (the guard says so on the console):

  | First kill asked by | Runs | Red | Of which the vsock was dead |
  | --- | --- | --- | --- |
  | the kernel itself | 81 | 3 | 2 (both kthreadd, for an order-2 allocation); the third: the guest answered, one exit status never came |
  | the guard (sysrq, after memory stayed under 8 MiB for 1 s) | 9 | 9 | 9 |

  On macOS (60 runs, worker) the kernel killed the awk itself every time, about 260 ms after the
  start, and no run was red.
- **The worker is not the cause.** On x86_64: 7 of 60 red in a worker, 5 of 30 on the main thread.
  On unkernel alone below: 3 of 10 in a worker and 8 of 10 on the main thread, same scenario.
- **The read errors on the layer's loop device are not the cause.** `kernel resource error, dev
  loop0` (a 9p read that got no 128 KiB block, `page allocation failure: order:5, GFP_NOIO`)
  came in 2 of the 90 runs, both green, and in none of the red ones.
- **unkernel alone, with nothing of untainer in the guest**, reproduces it (macOS; the base shell,
  a VM of 96 MiB, programs started through kwtty with `oom_score_adj` 1 and 2): with the base
  shell's BusyBox read from a host file system over 9p and the console's shell asking for the kill
  (sysrq `f`) 1000 ms after the awk started, every run where the kernel did not kill by itself
  first lost its vsock, and none of the others:

  | Variant | Kernel killed first: runs, red | Stalled until sysrq: runs, red |
  | --- | --- | --- |
  | 9p, sysrq at 1000 ms, worker | 7, 0 | 3, 3 |
  | 9p, sysrq at 1000 ms, main thread | 2, 0 | 8, 8 |
  | 9p, sysrq at 150 ms, main thread | 4, 0 | 6, 6 |

  Two more things were needed there for the stall, and we do not know why: something copied from
  a host file system into the guest's tmpfs before (the guard's binary, or 53 KB of random bytes),
  and a loop in the console's shell that runs once a second (`echo` to a file, `sleep 1`; to a
  file in tmpfs instead of 9p: 10 of 10 red on the main thread). Without the loop the kernel
  killed at once in 10 of 10 runs (`BEAT=off`), without the copy in 11 of 11 (variants of the
  draft's script), and with the programs from the initramfs instead of 9p in 5 of 5. The draft's
  script lost the vsock in 3 of 5 runs. In untainer's guest the stall comes without such a loop.

  With the programs in the initramfs, the kernel killed the awk at once in all 60 runs (x86_64,
  30 in a worker, 30 on the main thread), and none was red: the programs' pages on 9p, which the
  kernel can drop and must read again, are what keeps it reclaiming instead of killing.
- **The guard cannot be tuned out of it.** With the programs on an erofs layer through a
  direct-I/O loop device over 9p (as a container's) and the guard at each setting, 10 runs each
  (macOS, worker): 8192 kB/1000 ms 4 red, 8192/250 4, 16384/250 3, 16384/100 3, 32768/100 3,
  65536/100 4 (the main thread at 8192/1000: 5). Red runs had their first kill 72 to 1126 ms
  after the start, green ones 69 to 1117: a kill 150 ms into the stall comes too late already, and
  the guard reads memory every 100 ms. In the test's own scenario on x86_64 (30 runs, worker) with
  the guard at 16384 kB/100 ms, it acted in 1 run, 121 ms after the start, and that run lost its
  vsock too; the kernel killed by itself in the other 29, none red. The default stays.
- **What to do:** nothing on our side brings the vsock back (killing kwtty from the console did
  not, earlier). The draft for unkernel (`docs/upstream/oom-fork-guest-stops-answering.md`) has
  the small reproduction now. The Memory page says that a runtime can end this way and that the
  way out is memory for the largest process.

### Cross-origin isolation

**Script:** `spikes/24-isolation/` (`run.mjs <none|corp|credentialless|sw> <chrome|webkit> [cost]`),
Chrome 158 and Playwright WebKit 27.2, 2026-12-03. The results are in `docs/runtime.md`, "Cross-origin
isolation": the VM runs in a worker without isolation too (transport `messages` instead of
`shared`), at the same start time and the same cost per 9p read; `credentialless` isolates in
Chrome but not in WebKit; a service worker that adds COOP and COEP isolates a page on hosting
without headers; a CORS fetch from raw.githubusercontent.com works under `require-corp`.
`checkSupport()` reported no problem in any variant.

### Bytes until ready against the OCI image

**Script:** `spikes/21-stores/direct.mjs which=<node|postgres> suffix=<""|-z19>`: one image alone,
cold (empty store and cache), in Chrome 158 without DevTools, until its probe passes (node: the
HTTP server of `examples/browser`; postgres: TCP 5432 after initdb). Images built with
`untainer build` at zstd level 3 (default) and 19 (`--zstd-level 19`, directories `-z19`).
2026-12-03, two runs per row; both runs fetched exactly the same chunks.

| Image | zstd | Chunks fetched | Chunk bytes | + manifest and layer index | OCI layers (compressed) | Share |
| --- | --- | --- | --- | --- | --- | --- |
| node:24-alpine | 3 | 254 | 25,359,219 | 25,402,916 | 62,401,389 | 40.71% |
| node:24-alpine | 19 | 254 | 21,912,273 | 21,955,970 | 62,401,389 | 35.19% |
| postgres:17-alpine | 3 | 213 | 21,465,936 | 21,541,554 | 115,182,774 | 18.70% |
| postgres:17-alpine | 19 | 213 | 18,450,338 | 18,525,956 | 115,182,774 | 16.08% |

Not counted: unkernel's own files (the kernel's WebAssembly, about 14.6 MB over HTTP in
`spikes/21-stores`), which every image shares and a browser caches. Packing at level 19 took
21.2 s for node and 33.6 s for postgres (`untainer build --json`, `timings.pack`).

### Images from GitHub, live

**What:** the test image `hello` in a public repository of test images, at the tag
`hello-5ef55c661f82` (commit `781a9da`, pushed by `tools/publish-test-image.ts`), run by
reference: `gh:OskarLebuda/untainer-images/hello#hello-5ef55c661f82` (raw.githubusercontent.com)
and `jsdelivr:OskarLebuda/untainer-images/hello#hello-5ef55c661f82` (cdn.jsdelivr.net).

**Tests (2026-12-03):** `pnpm test:e2e` with `UNTAINER_PUBLIC=1`: `gh:` and `jsdelivr:` on Node
pass; `pnpm test:browser`: `gh:` passes in Playwright's Chromium and WebKit on macOS, and in
Firefox 159 on Linux (Playwright's image, run locally in Docker; Playwright's Firefox does not
start on this Mac): CORS from raw.githubusercontent.com, live. `gh-pages:` was not run.

**Cold start, measured** (`spikes/26-gh-live/`: empty memory store and a new chunk cache each run;
time from `run()` to the probe passing, the chunks fetched lazily in between; two runs each):

| Host | Reference | Ready | Requests to the hosting |
| --- | --- | --- | --- |
| Node 26 | `gh:` | 335, 1472 ms | 7 (manifest, layer index, 5 chunks) |
| Node 26 | `jsdelivr:` | 7212, 1258 ms | 7 |
| Chrome 158 | `gh:` | 372, 619 ms | 7 |
| Chrome 158 | `jsdelivr:` | 316, 442 ms | 7 |
| WebKit 27.2 | `gh:` | 444, 332 ms | 7 |
| WebKit 27.2 | `jsdelivr:` | 773, 758 ms | 7 |
| Firefox 159 (Linux, Playwright's image in Docker) | `gh:` | 1219, 447 ms | 7 |
| Firefox 159 (Linux, Playwright's image in Docker) | `jsdelivr:` | 488, 311 ms | 7 |

The spread is the network and the hostings' caches (both answered `x-cache: MISS` at first; the
7.2 s is jsDelivr's first fetch of the tag from GitHub); two runs say nothing about typical times.

**What the hostings send** (`curl -D -`, 2026-12-03):

| | raw.githubusercontent.com | cdn.jsdelivr.net |
| --- | --- | --- |
| `manifest.json` | 200, `cache-control: max-age=300`, `content-type: text/plain; charset=utf-8`, strong ETag | 200, `cache-control: public, max-age=604800, s-maxage=43200`, `content-type: application/json`, weak ETag |
| a chunk (`.zst`, 121,509 bytes) | 200, `cache-control: max-age=300`, `application/octet-stream` | 200, `cache-control: public, max-age=604800, s-maxage=43200`, `application/octet-stream` |
| both | `access-control-allow-origin: *`, `cross-origin-resource-policy: cross-origin` | the same, and `timing-allow-origin: *` |

- Neither marks chunks immutable: raw.githubusercontent.com lets browsers keep them 5 minutes,
  jsDelivr 7 days. untainer's store keeps them anyway; only the HTTP cache is affected.
- jsDelivr keeps `manifest.json` 7 days in browsers. A tag never changes, so that is right for
  `#tag` references; a branch reference (`#main`) through jsDelivr can serve a week-old manifest.

**Private repository with a token (Node):** checked while the repository was private, before it
was made public: `curl` of a file got 404 without a token and 200 with `Authorization: token ...`
(or `Bearer`), and `packages/untainer/test/github-private.e2e.test.ts` passed end to end
(`UNTAINER_GH_TOKEN` from `gh auth token`, never printed). The repository is public now, so that
test has nothing to run against; it stays skipped without `UNTAINER_GH_TOKEN`.

### Boot bundles

**What:** `untainer build --probe ...` profiles one start of the image and writes, per layer, the
chunks the start read, in the order it first read them, as parts of at most 4 MiB
(`boot/<hash>.bin`, see `docs/format.md`). The runtime fetches every part at once, in read order,
and hands each chunk to the guest as soon as its bytes have arrived.

**Built (measured, 2026-12-04):** node:24-alpine (profiled with a Node HTTP server): 7 parts,
25,380,480 bytes; postgres:17-alpine (`-e POSTGRES_PASSWORD=dev`): 6 parts, 21.5 MB. The profiling
start took 3.0 s and 8.1 s of the build.

**Cold start in Chrome** (`spikes/21-stores/browser.mjs which=<node|postgres> suffix=<""|-boot>`,
Chrome 158 headless through Playwright, cache 16 MiB, an empty store, the images served from
localhost; `LATENCY_MS=40` delays every answer of the server by 40 ms, a **simulated** network
over HTTP/1.1, where Chrome opens at most 6 connections to one host; two runs each):

| Image | Boot bundle | Delay | Ready | Requests for the image | Chunks from the bundle / single |
| --- | --- | --- | --- | --- | --- |
| node:24-alpine | no | 0 | 980, 1102 ms | 256 (254 chunks, manifest, index) | 0 / 254 |
| node:24-alpine | yes | 0 | 801, 801 ms | 9 (7 parts, manifest, index) | 254 / 0 |
| node:24-alpine | no | 40 ms | 11,055, 11,162 ms | 256 | 0 / 254 |
| node:24-alpine | yes | 40 ms | 976, 990 ms | 9 | 254 / 0 |
| postgres:17-alpine | no | 0 | 6,024, 6,151 ms | 215 (213 chunks, manifest, index) | 0 / 213 |
| postgres:17-alpine | yes | 0 | 5,858, 5,891 ms | 8 (6 parts, manifest, index) | 213 / 0 |
| postgres:17-alpine | no | 40 ms | 14,544, 14,598 ms | 215 | 0 / 213 |
| postgres:17-alpine | yes | 40 ms | 6,015, 6,043 ms | 8 | 213 / 0 |

- With the bundle no chunk is fetched on its own until ready, and the start is as fast with the
  simulated 40 ms as without it. Without the bundle each chunk waits for a round trip, six at a
  time: 11 s for node instead of 1 s.
- Reads that come back to a chunk after the cache let it go (58 for node, 33 for postgres) find it
  in the store either way.
- Memory is unchanged: the first version held every delivered chunk for the image's life (JS heap
  57 MiB instead of 32, footprint about 25 MiB more); a chunk is now let go once a read had it and
  the store has it (JS heap 33 MiB, footprint 253-254 MiB against 252-264 MiB without a bundle).
- 40 ms over HTTP/1.1 stands in for a network; a CDN over HTTP/2 multiplexes, so the single-chunk
  case would suffer less there. The measurement on a real network waits for the node image in
  the repository of test images.

### Layout by the start

**What a start reads** (`spikes/22-layout/reads.ts dist/node-24-alpine-boot`, 2026-12-04): the
start of a Node HTTP server in node:24-alpine read 12,269 blocks of 4 KiB (50.3 MB) of the flat
image, 12,252 of them file data. 11,378 blocks (46.6 MB) were of `/usr/local/bin/node` alone, out
of its 31,343 (128.4 MB), spread over the whole file; of the five other files it read (libstdc++,
busybox, the musl loader, libgcc_s, openssl.cnf) it read 874 blocks (3.6 MB). Putting the files a start reads first
in the image cannot help much: the start reads a third of one large file, here and there in it.

**So the build moves blocks, not files.** With a probe, `mkfs.erofs --chunksize=4096` writes the
image chunk-based (each file's data addressed chunk by chunk, in an index after its inode), the
build starts it once, and `layoutByReads()` moves the chunks of file data the start read to the
front of the data area and rewrites the indexes (`docs/format.md`, "Layers"). The tree is the same
(`build.vm.test.ts`: the kernel's view of both images is equal; `spikes/22-layout/compare.ts`
against the flat builds: node:24-alpine 3,496 entries, postgres:17-alpine 3,892, debian:trixie-slim
3,264, 0 differences each). mkfs.erofs gives a
file larger chunks where its data is contiguous anyway (`spikes/22-layout/chunk-sizes.ts`: in
node:24-alpine 2,216 files have chunks of 1 block, 327 larger ones, up to 32 blocks), and shares
identical chunks between files, a file's shorter last chunk even with the start of another's longer
one (seen in debian:trixie-slim; such chunks move together). Four
builds of node:24-alpine gave the same layer digest (`sha256:35fb9651…`), three of
postgres:17-alpine the same (`sha256:d781f63a…`), and two runs of `tools/fingerprint.ts`, each with
a fresh hello image, the same bytes. On Linux (in Docker on the same Mac, linux/arm64, Playwright's
Ubuntu image, `tools/linux-in-docker.sh`, 2026-12-04) node:24-alpine and postgres:17-alpine built
to the same layer digests, the same `manifest.json` (boot bundle parts and memory included) and the
same `profile.json`, and `tools/fingerprint.ts` gave the same bytes as on macOS. Not covered yet:
x86_64 (CI's runners). A probed build is only as reproducible as the set of blocks its start
reads.

**Checks after the layout** (`build.vm.test.ts`, "the checks after the layout"). The build checks a
laid-out image with `fsck.erofs --extract` and by hashing a tar of the whole tree as the guest's
kernel reads it, before and after the layout (`docs/format.md`, "Layers"). fsck.erofs 1.9.1 let
through a superblock whose checksum no longer matched, a chunk index past the end of the image,
and an index pointing at another block of the image (with the checksum written again); the
kernel refused to mount the first ("Bad message"), could not read the second, and the tree hash
of the third differed.

**Before and after** (`spikes/22-layout/build.ts`, `spikes/22-layout/count.ts`; boot bundle parts of
at most 4 MiB, zstd level 3, chunks of 256 KiB):

| Image | Layout | Chunks until ready | Boot bundle | Share of the compressed OCI image |
| --- | --- | --- | --- | --- |
| node:24-alpine | flat | 254 of 640 | 25,380,480 B, 7 parts | 40.7% of 62,401,389 B |
| node:24-alpine | by the start | 192 of 646 | 19,193,865 B, 5 parts | 30.8% |
| postgres:17-alpine | flat | 213 of 1,112 | 21,483,752 B, 6 parts | 18.7% of 115,182,774 B |
| postgres:17-alpine | by the start | 143 of 1,094 | 14,458,960 B, 4 parts | 12.6% |

The chunk-based image is a little larger (node: 169,230,336 B instead of 167,546,880 B; the chunk
indexes after the inodes are a likely cause, not measured apart), and the build starts the image
twice (node: 3.3 s and 3.1 s, postgres: 10.5 s and 8.5 s).

**Bytes to ready against the compressed OCI image** (`spikes/22-layout/count.ts`: the boot bundle,
the manifest and the layer index, which is all a cold start fetches; 2026-12-04; OCI: node:24-alpine
62,401,389 B, postgres:17-alpine 115,182,774 B):

| Image | zstd 3 (default) | zstd 19 |
| --- | --- | --- |
| node:24-alpine | 19,239,164 B, 30.8% (bundle 5 parts) | 16,600,881 B, 26.6% (4 parts) |
| postgres:17-alpine | 14,534,835 B, 12.6% (4 parts) | 12,390,007 B, 10.8% (3 parts) |

`--slim` does not change these: it removes what the start does not read, and the start reads the
same. What it changes is the image's size (chunk files, before and after; "Slim" below):
node:24-alpine 60.3 MB, 51.7 MB with `--slim`, 19.4 MB with `--slim=chunks`; postgres:17-alpine
110.4 MB, 31.1 MB and 14.5 MB. A warm start fetches only the manifest: 1,985 B for node:24-alpine, 2,545 B
for postgres:17-alpine; slimmed (`--slim=chunks`), 3,903 B and 6,536 B, once lists of chunk indexes
are written on one line (postgres's took 15,015 B before).

**Cold start in Chrome** (`spikes/21-stores/browser.mjs which=<node|postgres> suffix=<-boot|-laid>`,
as in "Boot bundles", two runs each, `LATENCY_MS` a **simulated** delay; "HTTP" is what the page
downloaded under `/dist/`, the images and untainer's own files):

| Image | Layout | Delay | Ready | Requests | HTTP |
| --- | --- | --- | --- | --- | --- |
| node:24-alpine | flat | 0 | 809, 916 ms | 15 | 40.1 MB |
| node:24-alpine | by the start | 0 | 917, 792 ms | 13 | 33.9 MB |
| node:24-alpine | flat | 40 ms | 1,086, 1,098 ms | 15 | 40.1 MB |
| node:24-alpine | by the start | 40 ms | 1,048, 1,111 ms | 13 | 33.9 MB |
| postgres:17-alpine | flat | 0 | 6,230, 6,568 ms | 14 | 36.2 MB |
| postgres:17-alpine | by the start | 0 | 5,938, 5,925 ms | 12 | 29.2 MB |
| postgres:17-alpine | flat | 40 ms | 6,082, 6,057 ms | 14 | 36.2 MB |
| postgres:17-alpine | by the start | 40 ms | 6,273, 6,475 ms | 12 | 29.2, 25.1 MB |

Every chunk came from the bundle in every run, none on its own. On localhost the time to ready
does not change beyond the spread of two runs: the bundle's parts already arrive at once, and the
start is bound by the guest. What changes is what is downloaded: 6.2 MB less for node, 7 MB less
for postgres, which a real network with limited bandwidth would turn into time; not measured yet.
The 25.1 MB of the last run is as measured. Repeated (`LATENCY_MS=40 spikes/21-stores/repeat.mjs 20
which=postgres suffix=-laid`, twice): once in 40 runs the page counted 25.0 MB, with the same 12
requests and no size lookup still pending; the missing 4.2 MB is exactly one full boot bundle part.
In the second 20 runs, which record every response counted as empty, it did not happen. The runtime
made the same requests every time; what is left unexplained is the count, most likely one part's
size reported as nothing to the page's measurement, not a different download. `browser.mjs` now
reports the server's own count of the same requests too (`serverRequests`, `serverMB`; one run: 12
and 29.3 MB against the page's 12 and 29.2 MB, the difference being the decoder worker's script,
which the page counts as empty).

### Bases

**What it is** (`docs/format.md`, "Images over a base"): `untainer base alpine:3.24` builds a base;
a build of an image whose layers start with the base's (`source.layers`, OCI `diff_ids`) keeps the
base's layer as its first and puts only what it adds into a second, with overlayfs whiteouts for
what it removes. node:24-alpine and postgres:17-alpine both start with alpine:3.24's layer
(`3d971ddb…`); postgres:17 and node:24-trixie-slim with debian:trixie-slim's (`1f75ccad…`), while
node:24-bookworm-slim is on debian:bookworm-slim (`dffde27e…`) (`spikes/23-bases/layers.ts`,
2026-12-04). Laid over its base with overlayfs in the VM, an image over a base is the whole image:
node:24-alpine 3,496 paths, postgres:17 over debian:trixie-slim 10,318, 0 differences, the same hard
links (`spikes/23-bases/tree.ts`).

**Two images over one base** (`spikes/23-bases/shared.ts`: both started in Node over HTTP from
localhost, one after the other, with one chunk store, as a page with OPFS would; built with
`untainer base` and `untainer build --base ... --probe ...`, 2026-12-04, one run each):

| Base | First image | Base fetched | Own fetched | Second image | Base fetched | Own fetched |
| --- | --- | --- | --- | --- | --- | --- |
| alpine:3.24 (bundle 1 part) | node:24-alpine, ready 719 ms | 1 file, 4,179,365 B | 5 files, 18,394,324 B | postgres:17-alpine, ready 6,085 ms | 0 | 3 files, 11,922,382 B |
| debian:trixie-slim (bundle 7 parts) | node:24-trixie-slim, ready 810 ms | 7 files, 28,036,530 B | 4 files, 15,309,033 B | postgres:17, ready 6,105 ms | 0 | 3 files, 9,655,127 B |

- With a base's bundle made only from a start of its shell (the first version), the second image
  still fetched what the first had not read: postgres:17-alpine 22 single base chunks, 2,699,479 B.
  A base's bundle now holds the whole base, the shell's chunks first, so the first image over a
  base brings all of it and the second fetches nothing of it.
- The price is the whole base on the first start: 4.2 MB for alpine:3.24, 28.0 MB for
  debian:trixie-slim. So a whole-base bundle is now made only for a base of at most 8 MiB of
  compressed chunks; over a larger one an image lists the base chunks its start reads
  (`layers[0].prefetch`), and the runtime fetches those the store does not have as the image
  loads (`docs/format.md`, "Images over a base"). With the first version node:24-alpine fetched 1,165,534 B of the base (its
  part of 0.76 MB and 3 single chunks); its whole start over the base is now 4,179,365 B of base and
  18,394,324 B of its own, against 19,193,865 B for node:24-alpine built without a base.
- Measured in Node with a chunk store in a directory, not yet in a browser with OPFS. Over
  Debian, a bundle of what the images over the base actually read would be smaller; it needs a
  profile of several images and is in `docs/ideas.md`.
- Building over a base costs one more erofs build and a comparison of the two trees on the host;
  node:24-alpine over alpine:3.24 built in 12.8 s, with its two starts (CLI summary).

**Debian at 40 ms, whole bundle against prefetch** (`LATENCY_MS=40 spikes/23-bases/shared.ts
dist/node-24-trixie-slim-based dist/postgres-17-based`: Node over HTTP from localhost, every request
delayed 40 ms, a **simulated** network, at most 6 requests at once; the whole-bundle images built at
`f7c8b6c`, the prefetch ones at `7811425`; three runs each, 2026-12-04):

| | First image (node:24-trixie-slim): base / own | Time to ready | Second image (postgres:17): base / own | Time to ready |
| --- | --- | --- | --- | --- |
| Whole base bundle | 28,036,530 B / 15,309,033 B | 1,062, 1,088, 1,054 ms | 0 / 9,655,127 B | 6,567, 6,584, 6,700 ms |
| Prefetch | 3,067,897 B (30 chunks) / 15,309,033 B | 1,131, 1,055, 1,142 ms | 8,407,150 B (84 of its 114 chunks; 30 in the store) / 9,655,127 B | 6,600, 6,396, 6,667 ms |

The two images fetch 36.4 MB instead of 53.0 MB; the second fetches the base chunks the first did
not need, not the ones it did. The times do not differ beyond the spread of three runs ("time to
ready" counts from `loadImage`).

### Slim

`untainer build --probe ... --slim` (`docs/format.md`, "Slim") removes content of the image's own
layer that its start does not need, and starts the image again, which must get ready. Two modes,
`--slim` (whole files, the default) and `--slim=chunks` (CLI summaries, 2026-12-04, `untainer build
node:24-alpine --slim[=chunks] --probe http:3000/ -- node -e "<server on 3000>"` and `untainer build
postgres:17-alpine --slim[=chunks] --probe tcp:5432 -e POSTGRES_PASSWORD=dev`):

| Image | Mode | Chunks removed | Chunk files left | Before |
| --- | --- | --- | --- | --- |
| node:24-alpine | files | 118 of 646 | 51.7 MB | 60.3 MB |
| node:24-alpine | chunks | 452 of 646 | 19.4 MB | 60.3 MB |
| postgres:17-alpine | files | 798 of 1,094 | 31.1 MB | 110.4 MB |
| postgres:17-alpine | chunks | 950 of 1,094 | 14.5 MB | 110.4 MB |

All four started again and passed their probes. A keep list without what the start needs
(`--slim --no-trace --keep /usr/local/bin/node`) fails with `ERR_SLIM`: "the start read a part of
/bin/busybox, /etc/group, /etc/passwd and 2 more that --slim removed: keep them with --keep
/bin/busybox --keep /etc/group --keep /etc/passwd"; a `--keep` path the image does not have fails
with "--keep /usr/lib/no-such-lib.so: the image has no such path".

**Beyond the probe** (`spikes/23-bases/slim-work.ts`: node:24-alpine runs a different server, whose
handler uses zlib, crypto and fs; postgres:17-alpine answers `psql -c 'select 40 + 2'`):

- `--slim` (files): node's other server answered (`{"z":29,"h":"2d711642","f":15}`), postgres
  answered 42 (one run each).
- `--slim=chunks`: postgres answered 42 in every run (20 before the fix below, but one run that my
  own edit of the code broke, and 20 after). Node
  did not start the other script, every time: node's binary is read page by page and the other
  script reads other pages of it, which were removed (194 of 646 chunks kept). The guest gets an
  I/O error; node, which maps its binary, dies with SIGBUS (exit code 135). The container now says
  so: `ready()` fails with `ERR_SLIM`, "container node read what --slim removed from its image:
  /usr/local/bin/node. Build the image with --keep /usr/local/bin/node, or with --slim (whole files)
  instead of --slim=chunks.", `wait()` returns `slimMissing: ['/usr/local/bin/node']`, and `untainer
  run` prints it (`test/slim.e2e.test.ts`).

**An error nothing caught.** In 2 of 20 runs of the spike before the fix (runs that were not my
own editing), the script ended with an unhandled rejection, `PtyError: kwtty: the session was lost
before the program exited`, from the runtime's cleanup after a container exited (`unc rm`,
rewriting the hosts file, releasing layers): the spike shut the runtime down as soon as `ready()`
reported the exit, the VM went away under that cleanup, and the rejected exit promise had no one
waiting for it. `shutdown()` now waits for exited containers' releases, and a cleanup the VM
cannot finish no longer rejects the exit (whose status is known by then). 20 runs after the fix:
no uncaught error.

### On a real network

node:24-alpine, laid out, with its boot bundle, published at `node-24-alpine-35fb96518a92` in the
repository of test images (2026-12-04; every README-linked release asset downloads,
`tools/check-release-assets.ts`). Cold starts in Chrome (headless, a fresh browser each run: no
HTTP cache, no OPFS) from a Mac in Poland; the page and untainer from localhost, the image from
GitHub or jsDelivr; time from `loadImage` to ready (`spikes/24-network/run.mjs`, `noboot` hides the
boot bundle from the runtime):

| Host | Boot bundle | Ready (in run order) | Requests | Downloaded |
| --- | --- | --- | --- | --- |
| gh: (raw.githubusercontent.com) | yes | 8,796, 7,520, 1,660 ms | 8 | 19.2 MB |
| gh: | no | 54,727, 17,816, 16,980 ms | 195 | 19.3 MB |
| jsdelivr: | yes | 2,452, 1,874, 2,077, 2,736 ms | 8 | 19.2 MB |
| jsdelivr: | no | none of 5 runs got ready | | |
| gh-pages: (oskarlebuda.github.io) | yes | 7,671, 2,239, 1,795, 6,190, 2,192 ms | 8 | 19.2 MB |

- With the bundle a cold start over the network is 1.7 to 2.7 s once the host has the files at hand;
  the first two runs from raw.githubusercontent.com took 7.5 to 8.8 s. Without it, 192 chunks one
  by one took 17 s and more.
- **jsDelivr and the 50 MB package limit.** At that tag the repository holds 81.6 MB, more than
  jsDelivr's limit for a GitHub repository at one ref (50 MB). jsDelivr answered 403 "Package size
  exceeded the configured limit of 50 MB" for files it had not served before (single chunks among
  them); the same file answered 200 some time later. Without the bundle the start needs such files
  and failed every time; the guest got an I/O error and node died with SIGBUS or SIGSEGV (exit
  codes 135 and 139), which untainer reports only as an exit before ready. The first jsdelivr runs
  with the bundle printed no result at all; their error was not kept. The image directory alone is
  about 80 MB, so it does not fit under 50 MB at any tag.
- GitHub Pages (`gh-pages:`, the repository's `main` with an empty `.nojekyll`, built 82.8 s after
  the push) answers manifest and chunks with `cache-control: max-age=600`, an ETag and
  `access-control-allow-origin: *`; it serves the whole 80 MB image, but only the branch as it is
  now (`docs/runtime.md`). Each run's one console error is the local page's own `favicon.ico`.
- Fetches that may pass are now tried again (up to 3 tries) and a chunk that cannot be fetched is
  reported as `ERR_FETCH` with its URL, status and files (`test/fetch.vm.test.ts`,
  `test/fetch-retry.test.ts`).

**Chunk size after the layout** (`spikes/22-layout/count.ts`, builds with `--chunk-size 64k|128k`,
2026-12-04): smaller chunks make the boot bundle larger, not smaller. The layout already packs the
start's data to 4 KiB, so smaller chunks only compress worse.

| Image | 64 KiB | 128 KiB | 256 KiB |
| --- | --- | --- | --- |
| node:24-alpine | 20,443,384 B, 5 parts (+6.5%) | 20,037,418 B, 5 parts (+4.4%) | 19,193,865 B, 5 parts |
| postgres:17-alpine | 15,138,580 B, 4 parts (+4.7%) | 15,072,796 B, 4 parts (+4.2%) | 14,458,960 B, 4 parts |

256 KiB stays the default.

**What the boot bundle costs a host** (`spikes/22-layout/dedup.ts`): its chunks are also stored one
by one. node:24-alpine takes 79.5 MB in 651 files (chunks 60.3 MB, bundle 19.2 MB); with the
bundled chunks only in the bundle's parts it would take 60.3 MB in 459 files (24.1% less).
postgres:17-alpine: 124.9 MB in 1,098 files, 110.4 MB in 955 files without the copies (11.6% less). A
chunk kept only in a part would be fetched alone with a byte range of the part
(`spikes/24-network/range.sh`, 2026-12-04): raw.githubusercontent.com and GitHub Pages answered
100,000 bytes asked of a part with 206 and 100,000 bytes; jsDelivr answered 200 with the whole
part, 4,144,523 bytes.

## Baseline measurements

### OCI image sizes for linux/arm64

**Source:** Docker Hub, 2026-12-03, `05-oci-sizes`.

| Image | Index digest | arm64 digest | Layers | Compressed |
| --- | --- | --- | --- | --- |
| node:24-alpine | `sha256:da569d43…` | `sha256:19923885…` | 4 | 62,401,389 B |
| postgres:17-alpine | `sha256:f9cf3e1f…` | `sha256:e5f8ac60…` | 9 | 115,182,774 B |

### Start time after a plain unpack onto ext4

**Method** (`06-baseline`):
- The OCI layers are unpacked in the guest onto ext4 with BusyBox `tar`, handling whiteouts
  (`.wh.` and `.wh..wh..opq`).
- Then two cold starts, each in a fresh VM: the ext4 rootfs read-only, an overlay with tmpfs,
  namespaces and `pivot_root` as in `manual-container`.
- Ready = the first successful `vm.connect(port)`, measured from `spawn`.

| Image | Unpack | Size | Ready (2 runs) | Check |
| --- | --- | --- | --- | --- |
| node:24-alpine (HTTP server in `node -e`) | 10.6 s | 168 MB | 343 ms, 339 ms | `vm.fetch` returns `ok` |
| postgres:17-alpine (`docker-entrypoint.sh postgres`, with initdb) | 17.7 s | 286 MB | 5861 ms, 5636 ms | `nsenter` + `gosu postgres psql -c 'select 1'` returns `1` |

Postgres 17 on Alpine uses `gosu` (`/usr/local/bin/gosu`), not `su-exec`.

### How much of an image does a start read?

**Method** (`08-lazy`):
- The unpacked rootfs is repacked as uncompressed erofs and served as a lazy disk.
- The 256 KiB chunks read until the app is ready are recorded.
- Each chunk is compressed with Node's `zstdCompressSync` at the default level.
- No profiling, no file layout by read order, no base layers, no slimming.

| Image | erofs | All chunks, zstd | Read at start | Of the OCI image |
| --- | --- | --- | --- | --- |
| node:24-alpine | 167 MB | 61.1 MB | 24.2 MB (243 chunks) | **38.8%** |
| postgres:17-alpine | 291 MB | 110.4 MB | 22.8 MB (225 chunks) | **19.8%** |

**Conclusions:**
- erofs with zstd chunks is about the size of the OCI image (61.1 MB against 62.4 MB, 110.4 MB
  against 115.2 MB), so the format costs nothing.
- The target of at most 40% of the compressed OCI image on a cold start is already met in Node.
  It counts as met only once measured in the browser, with network and worker overhead.
  Laying files out by read order and boot bundles should improve it clearly, since today's chunks
  carry a lot of unneeded data next to the needed bytes.
- Node reads a lot because the `node` binary alone is over 100 MB and is read in scattered
  places. Smaller chunks are the lever here (see Design decisions).
- Starting from lazy erofs is comparable to ext4: postgres 5.9 s against 5.6-5.9 s, node 584 ms
  against 340 ms. The node difference was not investigated; candidates are the asynchronous reads
  in the spike and a different data layout in erofs. Network fetches were not simulated; the data
  sat in host memory.

### The VM in a worker at start (Node)

`spikes/35-worker-start/measure.ts 10` (macOS, M4 Pro, Node 26; the hello image cached; a fresh
process per run, inline and worker alternating): from `createRuntime()` to the first answer of
the container's server, inline 353-359 ms (median 358), in a worker 368-380 ms (median 375):
17 ms more, about 5%. `createRuntime()` alone 166 against 185 ms. The main thread's longest
stall meanwhile (a 10 ms interval, late): 48-60 ms inline, 2-7 ms in a worker. A kernel that
blocks its thread (the "blocked" hangs above, 7 in 660 runs, all inline) holds only the worker's
thread there; the heartbeat (`test/dead.vm.test.ts`, also in a worker) then ends the runtime with
`ERR_VM` after 30 s. A blocked kernel in a worker has not been seen, as no series ran in a worker:
that it ends in `ERR_VM` rests on the heartbeat test, not on a blocked run.

## Hosting images

Checked on 2026-12-03 with live `curl -sI` and in the documentation.

| Host | File limit | CORS | Cache-Control | Range |
| --- | --- | --- | --- | --- |
| raw.githubusercontent.com | 100 MB (git's limit) | `*`, preflight refused (403) | `max-age=300`, also for SHAs | yes |
| GitHub Pages | 100 MB; site up to 1 GB | `*`, OPTIONS 405 | `max-age=600` | yes, but with `Accept-Encoding: gzip` the range applies to the gzipped body |
| jsDelivr `/gh/` | **20 MB** (confirmed: 21.1 MB gives 403) | `*`, preflight OK | branch 12 h at the edge; tag and full SHA 1 year, `immutable` | **no** (always 200 with the whole file) |
| jsDelivr `/npm/` | no per-file limit; package up to 150 MB | `*` | 1 year, `immutable` | no |
| unpkg | none seen (32 MB works) | `*` | 1 year | no |
| GitHub Releases | none | **none** on the final redirect | - | yes |

**Also:**
- GitHub repositories: a warning for files from 50 MiB, a hard block from 100 MiB, pushes up to
  2 GB.
- A repository should stay under 1 GB, and under 5 GB is strongly recommended.
- **A directory shows at most 3,000 entries**, so chunks must be sharded, for example by the
  first two characters of the hash.

**Conclusions:**
- **One boot bundle per layer does not fit jsDelivr `/gh/`.** A start reads 23-26 MB per image
  today, and the limit is 20 MB. Boot bundles are split into parts (see Design decisions).
- No Range support on jsDelivr and unpkg does not matter, because chunks are separate files.
- Requests stay simple GETs without Range or custom headers, because preflight fails on raw and
  Pages.
- `gh:` (raw) has `max-age=300` even for SHAs, so durable caching comes only from the client-side
  chunk store.
- `jsdelivr:` with a tag or a full SHA is a real CDN with `immutable` caching. A short SHA is
  treated as a branch.
- GitHub Releases work for Node only.
- GitHub gives no number for the unauthenticated rate limit on raw.githubusercontent.com.
  **Not verified.**

## Related project: iddar/uncontainer

**State:** MIT, 7 stars, created and last updated on 2026-11-28. Pins unkernel
`0.2.0-261127-3b71fa5`. A Bun CLI, about 3.4k lines of TypeScript.

**How it runs Docker:**
- It installs `docker.io`, `containerd`, `crun` and `docker-compose` in Debian, with no
  configuration of its own.
- The work is done by scripts in unkernel's Debian image: the `docker` shim and
  `kw-docker-runtime` (both **GPL-2.0-or-later**, not MIT, so not to be copied).
- They set `iptables: false`, `bridge: none`, `default-cgroupns-mode: host` and the `crun`
  runtime.
- `config.json` is patched with sed: device rules become "allow everything", because the kernel
  has no BPF; `blockIO` is dropped, because only the `pids` controller exists.
- `data-root` sits on tmpfs, because overlay2 cannot put its upper layers on the root overlay.
- Networking is always `--network host`, and `-p` is ignored.
- Newer unkernel versions (from `0.2.0-261128`) enable the bridge with iptables-nft.

**Numbers (quoted from upstream notes, not measured by us):**
- `debian-docker.erofs` is 126 MiB.
- The first `docker run --rm alpine` takes 58 s, later ones 1-3 s.
- dockerd + containerd take about 130 MB RSS.
- Their only Docker test is `docker run` with `echo ready` (43 s in CI, image build included).

**Their workarounds** (MIT, can be followed with attribution):
- **Ports:** forwarding through `net.createServer` on the host and `vm.connect(port)`
  (`src/worktree.ts`, `bridge()`).
- **Network:** an allow-list with name resolution on the host (`src/network.ts`).
- **Files:** copying a workspace through `tar` on the stdin of `vm.spawn` (`copyWorkspace()`).
- **Downloads:** distros fetched with a checksum and a cross-process lock in SQLite.
- **Offline Alpine image build:** `.apk` files with pinned checksums pushed into the guest through
  stdin, the image read back from stdout (`src/alpine.ts`).
- They use no data disks, `mounts`, snapshots or worker mode.

**Comparison with our own runtime of shell scripts:**
1. Docker in the guest needs a Debian image (126 MiB) and dockerd/containerd in memory, which
   rules out micro-images and a tight browser-tab memory budget.
2. A first start takes tens of seconds, against 0.3-0.6 s for our node container.
3. Docker still gets images by unpacking OCI layers in the guest, so it gives no lazy loading.
4. Their workarounds (all devices allowed, host network, tmpfs data-root) show that Docker in the
   guest gives no isolation beyond what we have anyway.

Docker in the guest makes sense for 1:1 compatibility with the Docker CLI. That is a different
product, uncontainer's.

## Name

- **GitHub:** there is no user or organisation `untainer` (`gh api users/untainer` and
  `orgs/untainer` return 404). Apart from this repository there is only the unrelated
  `jw3/example-untainers`.
- **npm:** `untainer` is taken by this project's own placeholder (`0.0.0-stage` and `0.0.0`,
  published 2026-12-03).

## Vite+

- `vp` 1.0.0; the `vite:monorepo` template uses pnpm 12.26.0 and TypeScript 7 (`tsgo`).
- **One config at the root works**, but only when `vp pack` and `vp test` run from the repository
  root. From the package directory, `vp pack` resolves its entries relative to the package and
  fails. The Vite+ template has one `vite.config.ts` per package; with a single published package,
  one root config is simpler, and every command runs from the root.
- `vp config --hooks` installs the dispatcher (`core.hooksPath`), and the hook scripts live in
  `.vite-hooks/`.
- **Vite+ has no built-in commit message check.** `commit-msg` is a short shell script in the
  repository, with no dependencies.

## Design decisions

### Format

1. **Layers are uncompressed erofs; compression is zstd per chunk.**
   - Decompression happens once, on the host.
   - `mkfs.erofs -T0 -U<fixed uuid>` for deterministic images.
   - The lz4 bug is drafted for upstream in `docs/upstream/erofs-lz4-vmap-enomem.md`.
2. **Boot bundles are split into parts.**
   - Parts are fetched in parallel and ordered by first read, so the kernel can start after the
     first part arrives.
   - The maximum part size is a **manifest field** (for example `bootPartSize`), not a constant,
     because the 20 MB limit belongs to one host (jsDelivr `/gh/`). The default is to be chosen
     when boot bundles are built.
   - The goal is one request per part, with the parts in parallel, instead of one request per
     layer.

### Runtime and API

3. **Layers are files on 9p mounts with a direct-I/O loop device, not disks.**
   - The double page cache is gone with direct I/O, measured in `10-pagecache`.
   - The lazy layer is an `Fs` implementation with one file per layer.
   - **`images` in `createRuntime` stays as an optional hint** to prefetch manifests and boot
     bundles. `rt.run()` also accepts images that are not on the list, so there is no
     "image not attached" error.
   - **`unc-helper loop FILE MOUNTPOINT` sets up the loop device and mounts it** (MIT C), instead
     of `losetup` from util-linux (GPL); see the helper section above. The same binary also runs a
     container's command (`unc-helper run`): it switches to the image's user and, by default, stays
     as PID 1 to forward signals and reap orphans (see `docs/runtime.md`).
   - The helper reaches the guest through the same mount as the guest scripts, so it needs no
     layer of its own. Files from an SDK object tree have mode 0644, so the scripts copy the
     helper to tmpfs with `install -m 755`.
   - **Confirmed in the browser** (Chrome, worker mode): Postgres plus Node take 172 MiB of guest
     memory with direct I/O and 278 MiB without (see "The runtime in a browser tab").
   - **The VM can run in a worker** (`createRuntime({ worker: true })`): the API is the same, the
     layers are still served from the calling thread.
   - **Not a tree of files over 9p:** serving the image file by file was no faster on Node, made
     up to 6 times more 9p requests, and loses xattrs and special files (see "The root file system
     as a tree over 9p").
4. **Networking uses the pod model:** all containers share the VM's network namespace. A network
   per container (netns + veth + bridge, which the kernel supports) is an option for later, in
   `docs/ideas.md`.
5. **No memory or CPU limits** (only the `pids` controller exists). `pids.max` and `cgroup.kill`
   are used to stop a container reliably. Guest scripts target BusyBox in the VM's base shell
   (no `unshare --kill-child`).
6. **The runtime boots unkernel's bundled base shell, with no distro image.**

### Build

7. **Runtime and builder get separate tooling.**
   - **The runtime** gets no tools layer. `unc-helper` (45 KB), delivered with the guest scripts,
     is all it needs, so browsers never download build tools.
   - **The builder** gets a pinned layer with `erofs-utils` and `e2fsprogs`, without Python.
     - Builds work offline and are reproducible.
     - The `.apk` files with their sha256 are **mirrored by the project** (a separate repository
       or a release), because Alpine removes old package versions after updates.
     - The layer is built from those files and published in untainer's own image format.
   - **`unc-helper` is built with Zig 0.16.0**, the version unkernel's own build uses.
     - **The binary is committed**, so nobody who leaves the helper alone needs Zig. Zig is needed
       only in one CI job, which rebuilds the helper and checks that it matches the committed
       binary.
     - **The `.c` source ships in the npm package next to the binary**, with a header line saying
       how to rebuild it.
     - musl is MIT; the start-up code and libc that `zig cc` links come from musl. Not reviewed by
       a lawyer.
8. **The build never unpacks layers onto a disk.** The host downloads blobs (in parallel,
   large ones in ranges, cached by digest), decompresses them (gzip and zstd, by media type) and
   checks both the blob digest and the config's `diff_ids` of the decompressed tar. The builder
   VM makes one erofs image per layer tar (`mkfs.erofs --tar=f --aufs`), merges them with
   overlayfs and runs one `mkfs.erofs -T0 --mkfs-time` of the merge, which keeps file mtimes.
   `--incremental` is not used: it corrupts real layers (draft report:
   `docs/upstream/erofs-utils-incremental-tar-corruption.md`).
   - The root directory takes mode, owner and mtime from the topmost layer that has an entry for
     `./`; without one it is 0755, root, mtime 0.
   - The unpack path stays until the new path is checked on the build's own test images with
     `15-extended-compare`-style checks (xattrs, hard links, special files, mtimes, no
     `trusted.overlay.*`).
9. **No fanotify tracer and no Python in the builder.**
   - Python was needed only to call `fanotify_init` and `fanotify_mark` in `04-fanotify`; a shell
     script cannot make those calls.
   - Following "the guest is dumb", the files a start reads are worked out **on the host**, in
     TypeScript:
     - from the block reads that the lazy layer `Fs` already tracks, plus a map of file extents in
       the uncompressed erofs, where each file's data is one contiguous run of blocks. The map is
       computed when the image is built.
     - False positives (read-ahead pulls in neighbouring blocks) are safe: they keep a file.
     - Images are built with `-E noinline_data`, so every file has blocks of its own.
   - **Slimming works on chunks, not files** (to be validated):
     - The erofs image stays as it is: every file exists and `stat` returns real sizes. Only data
       chunks nobody read are left out of the published image.
     - That closes the gap that file-level slimming leaves: a file the app only checks (`stat`,
       an existence test) is still there.
     - Reading a removed chunk gives a clear error naming the file from the extent map: "file X was
       removed by slimming, add it to keep".
     - No erofs rebuild after slimming, which keeps verification simple.
     - Still to decide: what exactly the app sees when it reads a removed chunk (EIO from the `Fs`,
       plus a message on the host).
   - With lazy loading, slimming does not speed up a start; it only reduces the space taken on the
     host (GitHub and jsDelivr limits). It is lower priority than boot bundles, file layout and
     chunk size.

### Targets

10. **Slimming is measured by total image size, with no cold-start target.** Slimming removes files
   a start does not read, and lazy loading does not fetch those anyway, so it cannot make a cold
   start smaller. The total-size target is to be set when slimming exists.
11. **Cold starts are reduced through chunk size.** Chunks of 64, 128 and 256 KiB are to be
    compared (bytes, requests, time). With scattered reads of the `node` binary, 256 KiB chunks
    pull in a lot of unneeded data.
12. **The 40% cold-start target counts as met only when measured in the browser.** The numbers here
    are from Node, without a network.

### Other

13. **Our own runtime instead of Docker in the guest.**
14. **The adapter always passes `user: 'root'` to `vm.exec`, and always shuts down with `sync`,
    `vm.sync()` and `poweroff`.** This changes no API; it is required adapter behaviour.

## Upstream drafts

- `docs/upstream/erofs-lz4-vmap-enomem.md`: reading lz4/lz4hc erofs fails with `-ENOMEM` (vmap of
  non-contiguous pages).
- `docs/upstream/disks-silently-truncated.md`: disks beyond the 16th disappear without an error.

### Against container2wasm

**Script:** `spikes/32-c2w/convert.sh` (container2wasm v0.8.5, its default target: amd64 under
Bochs, 512 MiB for the guest) and `spikes/32-c2w/measure.ts` (both tools, three runs each, on one
Linux arm64 host: Docker on macOS, not CI, M4 Pro; c2w's images with wasmtime 27.0.0, untainer's
with its CLI; local files, no network during the runs), 2026-12-05. Results:
`spikes/32-c2w/results.jsonl`, `convert-results.jsonl`.

| | untainer | container2wasm |
| --- | --- | --- |
| Make node:24-alpine | `untainer build`: 3.8 s with its layers cached, 43.6 s from an empty cache on 2026-12-03, download included and before a fix that took about 15 s off its build step ("The real build, measured") | `c2w`: 1,046 s the first time (it compiles its emulator and kernel), 8 s again with Docker's build cache |
| Size of node:24-alpine | 61.2 MB on disk, read as needed | one 278.6 MB `.wasm`, read whole |
| Size of postgres:17-alpine | 125.1 MB on disk (chunks and its boot bundle), read as needed | one 396.4 MB `.wasm` |
| `node -e "console.log(process.version)"` | 0.97-0.99 s | 12.1-12.3 s (the same with wasmtime's compile cache) |
| postgres:17-alpine ready (initdb, then the server) | 6.8-6.9 s | does not start: initdb fails, `shmget`: "Function not implemented" (its kernel has no System V shared memory) |

- Not the same machine code: untainer runs the images' linux/arm64 variant (aarch64 user space,
  emulated), c2w the linux/amd64 variant under Bochs; c2w's aarch64 target would add a QEMU user
  emulation on top of its RISC-V emulator.
- "Ready" is the time from the command to the line that says so, VM boot included, from local
  files: nothing here measures a download. untainer's start of node reads 33.9 MB of its image in
  Chrome over HTTP (`docs/findings.md`, "Cold start in Chrome"); c2w's needs its whole `.wasm`.
- c2w's images are made by Docker (`buildx`) on the machine that converts; untainer builds in its
  own VM and needs no Docker.

**The other targets** (2026-12-06, the same host): `spikes/32-c2w/convert-variants.sh`
(`--target-arch`) and `convert-js.sh` (`--to-js`, with a derived image whose command is built in:
`to-js/*.Dockerfile`) made them; `measure.ts` with `C2W_ARCH=riscv64|aarch64 C2W_ONLY=1` and
`measure-js.ts` (c2w's page and untainer's web entry in the same Chromium, a fresh context per
run, COOP and COEP sent) ran them, three runs each. Results: `results-riscv64.jsonl`,
`results-aarch64.jsonl`, `results-js.jsonl` and `results-js-2.jsonl` (the browser runs twice), `convert-variants-results.jsonl`,
`postgres-aarch64-run.txt`, `postgres-riscv64-run.txt`.

| Target | Runs the image on | node: `node -e` | postgres:17-alpine ready |
| --- | --- | --- | --- |
| riscv64 | TinyEMU (RISC-V), wasmtime | not converted | does not start: initdb fails as with amd64 (`shmget`: "Function not implemented"), exit after 43.7-44.5 s |
| aarch64 | QEMU user mode inside TinyEMU, wasmtime | 147.6-149.3 s | does not start: a Go program stops at once, `fatal error: runtime: cannot allocate memory` (in `runtime.persistentalloc`) |
| `--to-js` | QEMU's TCG, compiling guest code to WebAssembly, in Chromium | 175.6 and 307.5 s in 2 runs of 6; the other 4 showed nothing on c2w's terminal within 1200 s | not measured: its conversion was stopped before it ended, as it held the machine for too long |
| untainer, Chromium | unkernel, the VM in a worker | 1.26-1.38 s (6 runs) | 6.70-6.87 s (6 runs) |

- Sizes: riscv64 postgres 326.3 MB, aarch64 node 233.3 MB and postgres 340.3 MB, `--to-js` node
  294 MB of files (QEMU's `.wasm` and the saved state).
- Conversion times, with the machine busy with other runs meanwhile, so only a rough guide:
  riscv64 postgres 3,010 s; aarch64 node 49 s and postgres 57 s (Docker's build cache from the
  riscv64 build); `--to-js` node 1,165 s.
- Why four `--to-js` runs showed nothing is not known: the page had its terminal, the tab did
  not crash, and the page reported nothing but a failed WebSocket to `127.0.0.1:8888` (c2w's
  network helper, not running here), which the two runs that printed the version reported too
  (`results-js-2.jsonl`).
