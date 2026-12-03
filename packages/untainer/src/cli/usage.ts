/** `untainer --help`. */
export const USAGE = `Usage: untainer build REF [-o DIR] [--chunk-size SIZE] [--probe PROBE] [--mirror URL]... [--json]
       untainer run IMAGE [-e KEY=VALUE]... [--name NAME] [--user USER] [--workdir DIR]
                    [--no-init] [--memory MiB] [-- COMMAND [ARG]...]
       untainer inspect DIR [--json]

untainer turns OCI images into micro-images (an erofs file system cut into
compressed chunks, read lazily) and runs them as containers in an unkernel VM,
with no Docker and no server. \`untainer COMMAND --help\` describes a command.

Examples:
  untainer build postgres:17-alpine -o ./images/postgres
  untainer run ./images/postgres -e POSTGRES_PASSWORD=dev
  untainer run node:24-alpine -u node -- node -e "console.log(1)"

Exit codes: 0 success (run: the container's exit code), 1 a usage error or a
bad image, 2 a build, registry or probe failure, 3 a VM failure.`;

/** `untainer build --help`. */
export const BUILD_USAGE = `Usage: untainer build REF [-o DIR] [--chunk-size SIZE] [--probe PROBE] [--mirror URL]... [--json]

Builds a micro-image from the linux/arm64 variant of REF, an OCI image in a
registry (postgres:17-alpine, ghcr.io/org/app:v1, localhost:5000/app@sha256:...),
and writes it to DIR (default: ./NAME-TAG): manifest.json, one index per layer
in layers/, and the chunks in chunks/. Any static file host can serve DIR.

The layers are downloaded on the host, checked against their digests, and kept
in ~/.cache/untainer by digest ($XDG_CACHE_HOME/untainer), so a second build of
the same image downloads nothing. They are merged into one erofs image in an
unkernel VM, with no distro image and no network in the guest.

  -o, --out DIR        where to write the image
  --chunk-size SIZE    bytes per chunk, or with k or m (default: 256k)
  --probe PROBE        readiness probe to record: tcp:PORT, http:PORTPATH or
                       exec:COMMAND
  --mirror URL         a Docker Hub mirror to use when Docker Hub answers 429
                       (repeatable)
  --json               print the result (timings, sizes, manifest) as JSON`;

/** `untainer run --help`. */
export const RUN_USAGE = `Usage: untainer run IMAGE [-e KEY=VALUE]... [--name NAME] [--user USER] [--workdir DIR]
                    [--no-init] [--memory MiB] [-- COMMAND [ARG]...]

Runs IMAGE in a container and streams its output until it exits; Ctrl-C stops
it. IMAGE is an image directory, or a reference, which is built into
~/.cache/untainer/images first. A COMMAND after -- replaces the image's command.
untainer's own messages go to stderr, so the container's stdout can be piped.
The process exits with the container's exit code (128 + N for signal N).

  -e, --env KEY=VALUE   add to the environment (repeatable)
  --name NAME           container name
  -u, --user USER       user, uid, user:group or uid:gid (default: the image's)
  -w, --workdir DIR     working directory (default: the image's)
  --no-init             run the command itself as PID 1 instead of under
                        untainer's init (which forwards signals and reaps
                        orphans)
  --memory MiB          guest memory (default: 1024)`;

/** `untainer inspect --help`. */
export const INSPECT_USAGE = `Usage: untainer inspect DIR [--json]

Prints what the image directory DIR holds: its source, each layer with its size
and how many of its chunks are stored, the compressed size of the chunks on
disk, and the configuration (command, user, working directory, ports, probe).

  --json    print the manifest and the layer sizes as JSON`;
