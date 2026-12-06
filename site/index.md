---
description: "untainer turns OCI images into lazily loaded micro-images and runs them as containers in a Linux VM compiled to WebAssembly, in Node and in the browser."
---

# untainer

untainer runs containers from OCI images (the images Docker runs) in a Linux VM compiled to
WebAssembly. The same images run in Node and in a browser tab, with no Docker and no server: an
image is a directory of static files, and only the parts a container reads are downloaded.

- [Getting started](/guide): install it, build an image and run a container.
- [Concepts](/concepts): images, chunks, the runtime, memory, network and security.
- [Guides](/guides): Postgres in the browser, a VM in Vitest tests, hosting images, compose and
  plugins.
- [Reference](/reference): the CLI, the SDK, the image format, the limits and a comparison.
