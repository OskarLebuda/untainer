[![untainer: Docker images, running in a browser tab](docs/public/banner.png)](https://untainer.dev)

# untainer

Run containers from OCI images (the images Docker runs) in a Linux VM compiled to WebAssembly,
in Node and in the browser. No Docker, no server: an image is a directory of static files, and
only the parts a container reads are downloaded, checked against their hash.

> [!IMPORTANT]
> **Early stage.** This is 0.1, the first release. The API and the image format may change before
> 1.0; the [Limits](https://untainer.dev/reference/limits) page says what untainer does not do,
> or does at a cost.

```bash
$ pnpm add untainer
```

**[Documentation](https://untainer.dev)** · [Getting started](https://untainer.dev/guide) ·
[Guides](https://untainer.dev/guides) · [Reference](https://untainer.dev/reference)

## Node

```ts [node.ts]
import { createRuntime } from 'untainer';

const rt = await createRuntime({
  images: ['gh:OskarLebuda/untainer-images/hello#hello-78fc67baa844'],
});
const web = await rt.run('hello');
await web.ready();
console.log(await (await web.fetch('/')).text()); // hello from untainer
await rt.shutdown();
```

## Browser

```ts [browser.ts]
import { createRuntime } from 'untainer';

const rt = await createRuntime({
  worker: true,
  memoryMiB: 256,
  images: ['gh:OskarLebuda/untainer-images/hello#hello-78fc67baa844'],
});
const web = await rt.run('hello');
await web.ready();
document.body.textContent = await (await web.fetch('/')).text();
```

`worker: true` (the default, written out) keeps the VM off the page's thread. The image is the published `hello` test image;
`untainer build node:24-alpine` makes one of your own (Node 24.20 or newer, for the CLI).

## More

- Documentation: [untainer.dev](https://untainer.dev): getting started, concepts, guides, the
  CLI and SDK reference, and [Limits](https://untainer.dev/reference/limits).
- `docs/` in the repository: the site's source.
- `examples/`: a page, a Node server, compose, plugins.

## Credits

- [unkernel](https://github.com/pithings/unkernel): the Linux kernel compiled to WebAssembly that
  untainer runs every container on, with its emulated aarch64 user space, its 9p and vsock.
- [eStargz](https://github.com/containerd/stargz-snapshotter): lazy pulling, a container that
  starts before its image is downloaded, and prefetching what the start reads first.
- [Nydus](https://github.com/dragonflyoss/nydus): images as content-addressed chunks with their
  metadata apart, on an EROFS file system.
- [uncontainer](https://github.com/iddar/uncontainer): the first containers on unkernel; its port
  forwarding through the host and its pinned Alpine packages showed the way for ours.

## License

MIT, see `LICENSE`. unkernel, installed with it, has its own license (its kernel side is GPL);
`THIRD-PARTY.md` lists what the package ships of others.
