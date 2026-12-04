#!/bin/sh
# Whether each host answers a byte range of a boot bundle part with 206 and only those bytes
# (what a chunk stored only inside a part would need), for the published node:24-alpine.
#   sh spikes/24-network/range.sh
set -eu
TAG=node-24-alpine-35fb96518a92
PART=$(node -e "console.log(require('./dist/node-24-alpine-laid/manifest.json').layers[0].boot.parts[1].hash)")
for base in \
  "https://raw.githubusercontent.com/OskarLebuda/untainer-images/$TAG" \
  "https://oskarlebuda.github.io/untainer-images" \
  "https://cdn.jsdelivr.net/gh/OskarLebuda/untainer-images@$TAG"; do
  curl -s -o /dev/null -r 1000000-1099999 -w "%{http_code} %{size_download} B for 100000 asked  $base\n" \
    "$base/node-24-alpine/boot/$PART.bin"
done
