#!/bin/sh
# Convert node:24-alpine and postgres:17-alpine with container2wasm v0.8.5 (its default target,
# amd64 under Bochs), in Docker: c2w runs in a docker:cli container that uses the host's Docker
# through its socket (c2w builds with buildx). Nothing is installed on the host.
#   sh spikes/32-c2w/convert.sh [outdir]     (default: ./linux-out/c2w)
# Prints one line per image: seconds the conversion took, and the output's bytes.
set -eu
OUT=${1:-$(pwd)/linux-out/c2w}
mkdir -p "$OUT"
docker run --rm --platform linux/arm64 -v untainer-c2w:/c2w debian:bookworm-slim sh -c '
  [ -x /c2w/c2w ] || { apt-get update -qq > /dev/null && apt-get install -y -qq curl ca-certificates > /dev/null &&
    curl -fsSL https://github.com/container2wasm/container2wasm/releases/download/v0.8.5/container2wasm-v0.8.5-linux-arm64.tar.gz | tar -xz -C /c2w; }'
for img in node:24-alpine postgres:17-alpine; do
  name=$(echo "$img" | tr ':/' '--')
  start=$(date +%s)
  # 512 MiB for the guest: c2w's default of 128 is too little for postgres' initdb
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v untainer-c2w:/c2w:ro \
    -v "$OUT":/out docker:28-cli sh -c \
    "/c2w/c2w --build-arg VM_MEMORY_SIZE_MB=512 $img /out/$name.wasm" > "$OUT/$name.log" 2>&1
  end=$(date +%s)
  echo "{\"image\":\"$img\",\"convertSeconds\":$((end - start)),\"bytes\":$(wc -c < "$OUT/$name.wasm")}"
done
