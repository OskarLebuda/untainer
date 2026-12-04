#!/bin/sh
# Run checks on Linux in Docker, as a stand-in for CI when CI cannot run: the committed tree
# (git archive HEAD, no host node_modules) in Playwright's image (Ubuntu, Node and the browsers),
# with pnpm installed as CI does. Caches (~/.cache: toolbox, test images, OCI layers, unkernel)
# live in the Docker volume untainer-linux-cache. On an Apple Silicon Mac this is linux/arm64;
# CI's ubuntu-latest is x86_64.
#
#   sh tools/linux-in-docker.sh 'pnpm exec vp check && pnpm exec vp test'
#   sh tools/linux-in-docker.sh 'pnpm test:vm'
#   sh tools/linux-in-docker.sh 'UNTAINER_BROWSERS=chromium,firefox pnpm test:browser'
#
# Files the command writes to /out in the container land in $OUT (default: ./linux-out).
set -eu
IMAGE=mcr.microsoft.com/playwright:v1.65.2-noble
OUT=${OUT:-$(pwd)/linux-out}
mkdir -p "$OUT"
archive=$(mktemp -t untainer-src).tar
git archive --format=tar -o "$archive" HEAD
trap 'rm -f "$archive"' EXIT
docker run --rm --init --ipc=host \
  -e HOME=/root -e CI=1 \
  -v "$archive":/src.tar:ro \
  -v "$OUT":/out \
  -v untainer-linux-cache:/root/.cache \
  "$IMAGE" bash -euc "
    mkdir -p /work && tar -xf /src.tar -C /work && cd /work
    npm install -g --silent pnpm@12.26.0 > /dev/null
    pnpm install --frozen-lockfile --reporter=silent
    echo \"linux \$(uname -m), node \$(node --version), pnpm \$(pnpm --version)\"
    $1
  "
