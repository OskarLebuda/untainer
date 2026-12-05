#!/bin/sh
# Rebuild packages/untainer/guest/unc-helper.aarch64 from unc-helper.c with Zig 0.16.0, in Docker
# (nothing installed on the host; Zig is kept in the Docker volume untainer-zig). The result is
# byte for byte what CI builds (nightly.yml, "rebuild committed binaries").
#
#   sh tools/build-helper.sh
set -eu
cd "$(dirname "$0")/../packages/untainer/guest"
docker run --rm -v "$PWD":/src -v untainer-zig:/zig debian:bookworm-slim sh -euc '
  zig=/zig/zig-$(uname -m)-linux-0.16.0/zig
  if [ ! -x "$zig" ]; then
    apt-get update -qq > /dev/null && apt-get install -y -qq curl xz-utils > /dev/null
    curl -fsSL "https://ziglang.org/download/0.16.0/zig-$(uname -m)-linux-0.16.0.tar.xz" | tar -xJ -C /zig
  fi
  cd /src && "$zig" cc -target aarch64-linux-musl -Os -s -static -o unc-helper.aarch64 unc-helper.c
  sha256sum unc-helper.aarch64'
