#!/bin/sh
# The other configurations of container2wasm v0.8.5 for the same images, besides its default
# (amd64 under Bochs, convert.sh), in Docker as convert.sh does:
#   postgres:17-alpine --target-arch=riscv64   TinyEMU, riscv64 natively ("recommended", with the
#                                              kernel pre-booted by wizer); the image has riscv64
#   node:24-alpine     --target-arch=aarch64   TinyEMU, with the aarch64 user space under QEMU
#                                              user-mode inside it (node:24-alpine has no riscv64)
#   postgres:17-alpine --target-arch=aarch64   the same, for postgres
#   sh spikes/32-c2w/convert-variants.sh [outdir]     (default: ./linux-out/c2w)
# Prints one line per conversion: seconds and the output's bytes.
set -eu
OUT=${1:-$(pwd)/linux-out/c2w}
mkdir -p "$OUT"
docker run --rm --platform linux/arm64 -v untainer-c2w:/c2w debian:bookworm-slim sh -c '
  [ -x /c2w/c2w ] || { apt-get update -qq > /dev/null && apt-get install -y -qq curl ca-certificates > /dev/null &&
    curl -fsSL https://github.com/container2wasm/container2wasm/releases/download/v0.8.5/container2wasm-v0.8.5-linux-arm64.tar.gz | tar -xz -C /c2w; }'
for spec in postgres:17-alpine:riscv64 node:24-alpine:aarch64 postgres:17-alpine:aarch64; do
  arch=${spec##*:}
  img=${spec%:*}
  name=$(echo "$img" | tr ':/' '--')-$arch
  start=$(date +%s)
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v untainer-c2w:/c2w:ro \
    -v "$OUT":/out docker:28-cli sh -c \
    "/c2w/c2w --target-arch=$arch --build-arg VM_MEMORY_SIZE_MB=512 $img /out/$name.wasm" > "$OUT/$name.log" 2>&1 || true
  end=$(date +%s)
  bytes=$(wc -c < "$OUT/$name.wasm" 2>/dev/null || echo 0)
  echo "{\"image\":\"$img\",\"targetArch\":\"$arch\",\"convertSeconds\":$((end - start)),\"bytes\":$bytes}"
done
