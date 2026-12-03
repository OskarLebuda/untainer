# Draft issue: `mkfs.erofs --tar --incremental=data` corrupts the image on a real OCI layer

Status: draft, not sent. Target: erofs-utils (linux-erofs mailing list or the GitHub mirror).

## What happens

Building one image from the layers of a container image, one `--incremental=data` step per layer,
gives an image that `fsck.erofs` rejects after the second layer. Reading it fails with EUCLEAN
("Data consistency error") for files from both layers, and the next incremental steps fail.

Small synthetic layers (a file overwritten by a later layer, a whiteout, an opaque directory) work,
so it seems to need a layer of some size or shape. The second layer here has 2,989 entries and
about 155 MB.

## Environment

- erofs-utils 1.9 (Alpine 3.24 package `erofs-utils` 1.9.1-r0), aarch64.
- The image is checked with `fsck.erofs` from the same build, so the result does not depend on the
  kernel that mounts it (mounting it shows the same errors).

## Reproduce

The four layers of `node:24-alpine` for linux/arm64 (image index
`sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c`, arm64 manifest
`sha256:199238858e367555d672fd76710f86c08a9209bca9d12913053979aa16eb8d3f`):

| Layer | Compressed digest | Size | Entries | Uncompressed tar |
| --- | --- | --- | --- | --- |
| 1 | `sha256:b90627b8f4292fd3cb63f0f27f0b11c37f04ba88ef3b78d4948ea0ace18c85e9` | 4,190,595 | 514 | 8,939,008 |
| 2 | `sha256:edda8a9ece86460f14b30699b5ce59bc62ac5bb800c3f56420e074dbcfa34f5a` | 56,947,420 | 2,989 | 155,378,176 |
| 3 | `sha256:970948e1fe9fa0c6fbd0856560884b923f4155712b00095ca0b3f7f428849376` | 1,262,930 | 36 | 5,394,432 |
| 4 | `sha256:f921110bde19ab2de1791ea127dd79a81fa3fa7d430a915c490bd7826e9a9aa9` | 444 | 4 | 3,584 |

```sh
# fetch the layers, for example with skopeo, and decompress them
skopeo copy --override-arch arm64 docker://docker.io/library/node:24-alpine dir:node
i=1; for d in b90627b8 edda8a9e 970948e1 f921110b; do gunzip -c node/$d* > layer-$i.tar; i=$((i+1)); done

U="-T0 -U00000000-0000-0000-0000-000000000000"
mkfs.erofs $U --tar=f --aufs --ovlfs-strip=1 img.erofs layer-1.tar
fsck.erofs img.erofs                       # ok
mkfs.erofs $U --tar=f --aufs --ovlfs-strip=1 --incremental=data img.erofs layer-2.tar   # exit 0
fsck.erofs img.erofs                       # <E> erofs: Found some filesystem corruption, exit 1
mkfs.erofs $U --tar=f --aufs --ovlfs-strip=1 --incremental=data img.erofs layer-3.tar
# <E> erofs: Could not format the device : [Error 117] Data consistency error
```

After the second step, a mount shows 227 entries instead of about 3,500, and `/etc/passwd`,
`/etc/apk`, `/home`, `/lib`, `/usr` and `/var` fail with "Data consistency error". Layer 2 contains
`/etc/passwd`, which layer 1 also has (it adds a user), and many files under `/etc/apk`, `/usr` and
`/lib`. Without `--aufs` and `--ovlfs-strip=1` the result is the same: `fsck.erofs` fails after
the second step (these layers have no whiteouts, so the flags should not matter).

## Expected

Either a correct merged image, or an error from the second `mkfs.erofs` instead of exit code 0
with an image that `fsck.erofs` rejects.

## What works instead

One image per layer (`mkfs.erofs --tar=f --aufs`), the images stacked with overlayfs, and one plain
`mkfs.erofs` of the merged directory. Its result matches the layers file by file (owners, modes,
mtimes, xattrs, hard links, devices).
