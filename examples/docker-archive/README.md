# An image built with Docker, from a file

untainer builds from a finished image, not from a Dockerfile. An image you build yourself does not
have to go through a registry for that: `docker save` writes it to a file, and
`untainer build oci-archive:FILE` reads the file.

```sh
pnpm build                                        # at the repository root: the untainer package
cd examples/docker-archive
docker build --platform linux/arm64 -t app:v1 .   # the guest runs linux/arm64 images
docker save -o app.tar app:v1                     # an OCI image layout in a tar (Docker 25 or newer)
untainer build oci-archive:app.tar --probe http:3000/
untainer run dist/app -p 3000:3000                # http://127.0.0.1:3000/
```

The micro-image takes the name and tag the archive records (`app`, `v1`); the output directory is
named after the file (`dist/app`). The layers are checked against their digests as they are read
from the file and kept in the cache, as layers from a registry are.

`docker buildx build --output type=oci,dest=app.tar` writes the same layout. Tried with Docker
29.1.3 (containerd image store), Docker 27.5.1 (classic image store) and buildx 0.30.1.
