/**
 * The guest side of `untainer build`: one POSIX sh script for unkernel's base shell. The host
 * mounts the build toolbox at /run/unc/toolbox and each layer tar at /run/unc/tars/N/layer.tar,
 * then runs `build image N UID GID MODE MTIME [CHUNKSIZE]`. The script turns each tar into an erofs
 * image, merges them with overlayfs (which applies whiteouts and opaque directories), gives the
 * root the attributes the host found, and writes one deterministic erofs image of the merge to
 * /run/unc/work/image.erofs: flat, or with CHUNKSIZE chunk-based (every file's data addressed
 * chunk by chunk, so that the host can move its blocks). `build layer [CHUNKSIZE]` writes the
 * erofs image of the one tar at /run/unc/tars/0/layer.tar as it is, its AUFS whiteouts turned into
 * overlayfs ones (a layer that goes over a base). `build check IMAGE` runs fsck.erofs on an image
 * the host rewrote, `build treesum IMAGE` prints a hash of its tree as the kernel reads it.
 * `build cleanup` unmounts everything again.
 */
export const BUILD_SCRIPT = `#!/bin/sh
set -eu
T=/run/unc/toolbox
W=/run/unc/work
UUID=00000000-0000-0000-0000-000000000000
mkfs() { $T/lib/ld-musl-aarch64.so.1 --library-path $T/lib:$T/usr/lib $T/usr/bin/mkfs.erofs "$@"; }
fsck() { $T/lib/ld-musl-aarch64.so.1 --library-path $T/lib:$T/usr/lib $T/usr/bin/fsck.erofs "$@"; }
cmd=$1
shift
case $cmd in
image)
  # image N UID GID MODE MTIME [CHUNKSIZE]
  n=$1
  chunks=\${6:+--chunksize=$6}
  /bin/mkdir -p $W
  /bin/mount -t tmpfs tmpfs $W
  lower=
  i=0
  while [ $i -lt $n ]; do
    mkfs -T0 -U$UUID --mkfs-time --tar=f --aufs $W/l$i.erofs /run/unc/tars/$i/layer.tar > /dev/null
    /bin/mkdir $W/m$i
    /bin/mount -t erofs -o ro,loop $W/l$i.erofs $W/m$i
    lower=$W/m$i\${lower:+:$lower}
    i=$((i + 1))
  done
  /bin/mkdir $W/u $W/w $W/merged
  /bin/mount -t overlay overlay -o lowerdir=$lower,upperdir=$W/u,workdir=$W/w $W/merged
  /bin/chown $2:$3 $W/merged
  /bin/chmod $4 $W/merged
  /bin/touch -d @$5 $W/merged
  mkfs -T0 -U$UUID --mkfs-time $chunks $W/image.erofs $W/merged > /dev/null
  ;;
layer)
  # layer [CHUNKSIZE]
  chunks=\${1:+--chunksize=$1}
  /bin/mkdir -p $W
  /bin/mount -t tmpfs tmpfs $W
  mkfs -T0 -U$UUID --mkfs-time --tar=f --aufs $chunks $W/image.erofs /run/unc/tars/0/layer.tar > /dev/null
  ;;
check)
  # check IMAGE: fsck.erofs checks the superblock's checksum and reads every file
  fsck --extract "$1" > /dev/null
  ;;
treesum)
  # treesum IMAGE: the kernel mounts the image; SHA-256 of a tar of the whole tree
  set -o pipefail
  /bin/mkdir -p $W/sum
  /bin/mount -t erofs -o ro,loop "$1" $W/sum
  (cd $W/sum && /bin/tar -cf - . | /bin/sha256sum) || { /bin/umount $W/sum; exit 1; }
  /bin/umount $W/sum
  ;;
cleanup)
  /bin/umount -l $W/merged 2> /dev/null || true
  for m in $W/m*; do /bin/umount -l $m 2> /dev/null || true; done
  /bin/umount -l $W 2> /dev/null || true
  ;;
*)
  echo "build: unknown command $cmd" >&2
  exit 2
  ;;
esac
`;
