# Draft issue: reading lz4-compressed erofs fails with -ENOMEM (vmap of non-contiguous pages)

Status: draft, not sent. Target: pithings/unkernel.

## What happens

An erofs image built with `mkfs.erofs -zlz4` or `-zlz4hc` mounts fine, small inline files read
fine, but reading compressed data fails: `cat` gets `Out of memory`, `cmp` gets `I/O error`, and
executing a binary from it segfaults. Uncompressed erofs and the zstd-compressed distro image work.
The same happens whether the disk is a file (`openDisk`) or a custom `BlockDevice`, so it looks
like the kernel side.

```
WARNING: mm/vmalloc-flat.c:222 at 0x0000000000000000, CPU#0: kworker/u5:0/22
vmap: cannot map 3 non-contiguous pages
Workqueue: erofs_worker 0x0000000000000bbd
Call trace (host):
    at vmlinux.unstripped.vmap
    at vmlinux.unstripped.z_erofs_lz4_decompress
    at vmlinux.unstripped.z_erofs_decompress_queue
erofs (device wdb): failed to decompress (lz4) -ENOMEM @ pa 8192 size 4096 => 8192
erofs (device wdb): read error -12 @ 1 of nid 198
erofs (device wdc): failed to decompress (lz4) -ENOMEM @ pa 32768 size 4096 => 4676
```

(`wdb` is lz4, `wdc` is lz4hc.) It seems the flat vmalloc implementation cannot `vmap()` the
non-contiguous output pages that the lz4 decompressor maps when the output spans several pages.

## Reproduce

unkernel `0.3.0-261202-b033dc7`, Node 26.14.0, macOS arm64, Alpine 3.24 guest (`erofs-utils`
1.9 from `community`).

In the guest:

```sh
mkdir -p /tmp/t && cp /bin/busybox /tmp/t/
mkfs.erofs -zlz4 /tmp/lz4.erofs /tmp/t
```

Copy `lz4.erofs` to the host, then:

```js
import { createKernel, fetchDistro, openDisk } from 'unkernel'
const vm = await createKernel({
  distro: await fetchDistro('alpine'),
  disks: [await openDisk('lz4.erofs', { readOnly: true })],
})
const r = await vm.exec('sh', ['-c', 'mkdir -p /m && mount -t erofs -o ro /dev/wdb /m && cat /m/busybox | wc -c; dmesg | tail'], { user: 'root' })
console.log(r.stdout, r.stderr) // "cat: read error: Out of memory", 4096 instead of 919304
```

## Related

- `mkfs.erofs -zdeflate` images do not mount at all: `algorithm 2 isn't enabled on this kernel`.
  Probably intentional (config), but worth a line in the docs next to "erofs" if so.
- Alpine's `erofs-utils` is built without zstd, so the only compression a stock Alpine guest
  can produce for this kernel today is none.
