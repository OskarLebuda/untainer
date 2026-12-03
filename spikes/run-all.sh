#!/bin/sh
# Reproduce every spike measurement from an empty out/. Results land in results/<spike>.txt.
# Needs network (Alpine packages, Docker Hub) and about 2 GiB free disk.
set -u
cd "$(dirname "$0")"
[ -d node_modules/unkernel ] || npm install
rm -rf out results && mkdir -p out results
# local paths are replaced so results can be committed: the spikes dir becomes ".", $HOME becomes "~"
run() {
  name=$1; shift; echo "== $name"
  { echo "# node $* ($(date -u +%FT%TZ), $(node -v))"; node "$@"; echo "# exit $?"; } 2>&1 \
    | sed -e "s#file://$PWD#.#g" -e "s#$PWD#.#g" -e "s#$HOME#~#g" > "results/$name.txt"
  tail -1 "results/$name.txt"
}
run 00-boot 00-boot.mjs
run 01-mkfs-erofs 01-mkfs-erofs.mjs
run 02-disks 02-disks.mjs
run 02b-exec 02b-exec.mjs
run 02c-lz4 02c-lz4.mjs
run manual-container manual-container.mjs
run 03-loop-9p 03-loop-9p.mjs
export WORKER=1; run 03-loop-9p-worker 03-loop-9p.mjs; unset WORKER
run 04-fanotify 04-fanotify.mjs
run 05-oci-sizes 05-oci-sizes.mjs --download
run 06-baseline-node 06-baseline.mjs node-24-alpine 2
run 06-baseline-postgres 06-baseline.mjs postgres-17-alpine 2
run 07-seccomp 07-seccomp.mjs
run 08-lazy-node-block 08-lazy.mjs node-24-alpine block
run 08-lazy-node-loop 08-lazy.mjs node-24-alpine loop
run 08-lazy-postgres-block 08-lazy.mjs postgres-17-alpine block
run 08-lazy-postgres-loop 08-lazy.mjs postgres-17-alpine loop
run 09-worker-blockdevice 09-worker-blockdevice.mjs
run 10-pagecache-block 10-pagecache.mjs block
run 10-pagecache-loop 10-pagecache.mjs loop
run 10-pagecache-loop-dio 10-pagecache.mjs loop-dio
run 10-pagecache-loop-nocache 10-pagecache.mjs loop-nocache
run 11-loop-helper 11-loop-helper.mjs
run 12-no-distro 12-no-distro.mjs
run 13-mkfs-tar 13-mkfs-tar.mjs
run 13b-mkfs-tar-overwrite 13b-mkfs-tar-overwrite.mjs
run 14-tar-vs-unpack-node 14-tar-vs-unpack.mjs node-24-alpine
run 14-tar-vs-unpack-postgres 14-tar-vs-unpack.mjs postgres-17-alpine
run 13c-mkfs-incremental 13c-mkfs-incremental.mjs
run 15-extended-compare-synth 15-extended-compare.mjs synth
export BREAK=mtime; run 15-extended-compare-synth-break-mtime 15-extended-compare.mjs synth; unset BREAK
export BREAK=xattrs; run 15-extended-compare-synth-break-xattrs 15-extended-compare.mjs synth; unset BREAK
export BREAK=hardlinks; run 15-extended-compare-synth-break-hardlinks 15-extended-compare.mjs synth; unset BREAK
run 15-extended-compare-node 15-extended-compare.mjs node-24-alpine
run 15-extended-compare-postgres 15-extended-compare.mjs postgres-17-alpine
export BREAK=hardlinks; run 15-extended-compare-postgres-break-hardlinks 15-extended-compare.mjs postgres-17-alpine; unset BREAK
