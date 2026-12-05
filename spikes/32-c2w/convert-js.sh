#!/bin/sh
# container2wasm v0.8.5's browser target (--to-js: QEMU compiled with emscripten, its TCG JIT
# compiling guest code to WebAssembly, the VM resumed from a state saved at build time), for the
# same two tasks. The page runs the image's own command and takes no arguments, so each task is
# an image whose command is the task's (to-js/*.Dockerfile, amd64, c2w's default target). The
# page is c2w's example (examples/emscripten/htdocs/index.html at v0.8.5), downloaded, with one
# line added that exposes its terminal (`window.xterm`) for measure-js.ts; its networking script
# (dist/stack.js) is an empty file, as no network is asked for.
#   sh spikes/32-c2w/convert-js.sh [outdir]     (default: ./linux-out/c2w)
set -eu
OUT=${1:-$(pwd)/linux-out/c2w}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"
docker run --rm --platform linux/arm64 -v untainer-c2w:/c2w debian:bookworm-slim sh -c '
  [ -x /c2w/c2w ] || { apt-get update -qq > /dev/null && apt-get install -y -qq curl ca-certificates > /dev/null &&
    curl -fsSL https://github.com/container2wasm/container2wasm/releases/download/v0.8.5/container2wasm-v0.8.5-linux-arm64.tar.gz | tar -xz -C /c2w; }'
for task in node postgres; do
  docker build -q --platform linux/amd64 -t "c2w-bench-$task" -f "$HERE/to-js/$task.Dockerfile" "$HERE/to-js" > /dev/null
  dir="$OUT/js-$task"
  rm -rf "$dir" && mkdir -p "$dir"
  start=$(date +%s)
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v untainer-c2w:/c2w:ro \
    -v "$OUT":/out docker:28-cli sh -c \
    "/c2w/c2w --to-js --build-arg VM_MEMORY_SIZE_MB=512 c2w-bench-$task /out/js-$task/" > "$OUT/js-$task.log" 2>&1 || true
  end=$(date +%s)
  curl -fsSL https://raw.githubusercontent.com/container2wasm/container2wasm/v0.8.5/examples/emscripten/htdocs/index.html |
    sed 's|xterm.open(document.getElementById("terminal"));|&\n      window.xterm = xterm;|' > "$dir/index.html"
  mkdir -p "$dir/dist" && : > "$dir/dist/stack.js" && : > "$dir/xterm.css"
  bytes=$(du -sk "$dir" | cut -f1)
  echo "{\"image\":\"c2w-bench-$task\",\"toJs\":true,\"convertSeconds\":$((end - start)),\"kib\":$bytes,\"files\":\"$(ls "$dir" | tr '\n' ' ')\"}"
done
