# Runtime behaviour

How a container started with `rt.run()` behaves, and where that differs from Docker.

## PID 1 and init

By default every container runs a small init as PID 1 (`unc-helper run --init`, built into the
package). It starts the image's command as its child, forwards every signal it receives to that
child, reaps orphaned processes, and exits with the child's exit code, or with 128 plus the signal
number if a signal killed it (143 for SIGTERM, as Docker reports it).

**This differs from Docker**, where an init is opt-in (`docker run --init`). The reason: the
Linux kernel delivers to PID 1 only the signals it has installed a handler for. Most simple
programs install none, so as PID 1 they ignore SIGTERM, and `stop()` has to wait for its timeout
(10 s by default) before it kills them. With init, they are the child, SIGTERM reaches them with
its default action, and they stop at once. Containers in untainer start and stop all the time (in
tests, in demos in a browser tab), so the default matters more than it does for Docker.

Pass `init: false` for images that bring their own init (tini, dumb-init, s6, systemd), or when
the command must be PID 1 itself:

```ts
const c = await rt.run("my-image", { init: false });
```

Then the command is PID 1. A command without a SIGTERM handler ignores `stop()`'s signal and is
killed with SIGKILL after the timeout.

## Users

The container runs as the image's `User` from its OCI config, or as `run({ user })`. All OCI forms
work: `user`, `uid`, `user:group`, `uid:gid`.

- Names are looked up in the container's own `/etc/passwd` and `/etc/group`, after its root is
  in place.
- Supplementary groups are every group in `/etc/group` that lists the user's name, plus the
  primary group. They are set first, then the gid, then the uid, and the result is checked
  (including that the process cannot become root again).
- `HOME` comes from the passwd entry unless the image or `run({ env })` sets it; for a uid that
  has no entry it is `/`.
- **Any failure is fatal**: an unknown user or group, or a failed switch, ends the container with
  exit code 125 and a message in its logs. The command never runs as root as a fallback.
- `container.exec()` runs as the container's user too, or as `exec(file, args, { user })`.
- A working directory that the image does not have is created and given to the container's user,
  so that a non-root command can write where it starts.

## Privileges

File capabilities (`security.capability`) and setuid/setgid bits work as on Linux: a non-root
container user who runs a file with `cap_net_bind_service+ep` can bind a port below 1024, and a
setuid root file runs with effective uid 0. Nothing turns them off behind the image's back:

- untainer's init and user switch do not set `no_new_privs`;
- the container's root (the overlay) is mounted without `nosuid`;
- `/tmp` is not a separate mount: as in Docker, it is the image's own directory, and writes to it
  go to the container's writable layer like any other write.

As in Docker, `/dev` and `/dev/shm` are tmpfs mounts with `nosuid`. Containers keep the full
capability set of root and run without a seccomp filter; there is no isolation between containers
beyond namespaces, and the security boundary is the WebAssembly sandbox of the whole VM.

## Volumes

`rt.run(image, { volumes: { '/path': volume } })` puts a volume at an absolute path of the
container. Each writable volume's root is given to the container's user, as Docker does for a new
named volume, so that an image that runs as `postgres` (uid 70) can write its data directory.

| Volume | Where its files live | Shared | Lasts |
| --- | --- | --- | --- |
| `tmpfsVolume({ sizeMiB })` | the guest's memory | no: one per container | while the container runs |
| `memoryVolume()` | this process's memory (a browser tab's) | by every container it is given to | while the process runs |
| `hostVolume(dir)` (Node) | a directory of the host | by every container it is given to | on the host's disk |
| `diskVolume(name)` | a directory of the runtime's disk: IndexedDB (browser), a file (Node) | by every container it is given to | until the disk is removed |

A host directory's files belong to the host's user, whom the guest does not know: the container
sees every file in a host volume as owned by the user the volume was given to (the last container
to start with it), and permission bits as they are on the host. `{ readOnly: true }` makes a
memory or host volume read-only (not given to the user). `untainer run -v HOST:CONTAINER[:ro]`
mounts a host directory and `--tmpfs CONTAINER[:MiB]` a tmpfs. Tests: `test/volumes.vm.test.ts`.

A disk volume needs a runtime with a disk: `createRuntime({ disk: { name } })` attaches an ext4
disk at boot (unkernel attaches disks only then), which the guest mounts at `/data`, and each disk
volume is a directory there, `/data/untainer/volumes/<name>`. ext4 keeps owners and modes, so
files keep theirs from one runtime to the next. In a browser the disk is unkernel's data disk in
the origin's IndexedDB (`untainer-<name>`), made from the ext4 template the kernel carries
(4 GiB, sparse); on Node it is the file `~/.cache/untainer/disks/<name>.ext4` made from the same
template. One runtime at a time has a disk: a Web Lock in browsers (across tabs) and a lock file
with the pid on Node; another runtime gets `ERR_UNSUPPORTED`. The VM syncs before it powers off,
so `shutdown()` leaves every write on the disk. Tests: `test/volumes.vm.test.ts` (Node),
`test/browser.browser.test.ts` (the data is there after a reload).

## Publishing ports (Node)

The guest has no network the host can reach, so a container's ports are inside the VM.
`publishPort(container, { hostPort, containerPort })` (and `untainer run -p HOST:CONTAINER`)
listens on `127.0.0.1:HOST` and passes each connection to the container's port through the VM
(`container.connect()`). Only this machine reaches it; `host` changes the address. A taken host
port is `ERR_PORT_IN_USE` (`untainer run` checks before it boots the VM). A browser cannot
listen; there, `container.fetch()` and `container.connect()` reach a container.

## Network

Without `net`, the guest has no network but its loopback. `net: policyBackend(directBackend())`
(the CLI's `--net`) gives it the internet only; `site/2.concepts/6.security.md` says what is
refused and how it is checked.

All containers of a runtime share the VM's network namespace (one pod). A container reaches the
others by their names, which `/etc/hosts` maps to 127.0.0.1. So a port belongs to one container:
the runtime holds the ports of each container that runs (`RunOptions.ports`; by default the
image's exposed ports when its own command runs, none when `cmd` or `entrypoint` replaces it), and
`run()` of a container that would listen on a held port is `ERR_PORT_IN_USE`, before it starts,
naming the container that holds it. The port is free again once that container has exited.

The image's probe belongs to its command too: with `cmd` or `entrypoint`, `ready()` waits for
nothing unless `probe` is given. Without this rule, an image's `http:8080/` probe would pass for
another command because another container answered on 8080. Tests: `test/ports.vm.test.ts`.

## Services: `rt.up()` and `untainer up`

`rt.up({ db: { image, env, ... }, api: { image, dependsOn: ['db'], ... } })` starts a container
per service, named after it (the others reach it under that name). A service starts once every
service it depends on is ready (its probe passed); the independent ones start at once. A
dependency on an unknown service or a cycle is `ERR_UNSUPPORTED` before anything starts. When a
service fails to start or to get ready, the ones already started are stopped and `up()` throws
that service's error. `onStart` sees each container as soon as it runs, to follow its logs.

`untainer up [-f FILE]` reads a compose file and runs its services in one VM. It reads this
subset, and warns about every other key, by its path (`services.web.healthcheck is not
supported, and ignored`):

| Key | Read as |
| --- | --- |
| `image` | an image directory (`./` and `../` relative to the file), a reference (`gh:`, `npm:`, `https://`), or an OCI reference, built into the cache on the first run |
| `environment` | a map, or a list of `KEY=VALUE`; a key without a value takes the host's |
| `ports` | `C`, `H:C`, `IP:H:C`, `{ target, published }`: the container listens on C, and H is published on 127.0.0.1. UDP and ranges are ignored |
| `volumes` | `./dir:/path[:ro]` a host directory, `name:/path` a named volume (a directory under `~/.cache/untainer/volumes/<project>/`), `/path` alone or `type: tmpfs` a tmpfs |
| `depends_on` | a list or a map; every condition means ready (its probe passed) |
| `command` | a list, or a string split as a shell would, without expansions |

There is no `build`, `healthcheck` (a service's probe is its image's), `restart`, `networks` or
`profiles`. Each service's output follows, after its name; Ctrl-C stops them all and `up` exits
with 130, else with the first non-zero exit code. `-p NAME` names the project (its named
volumes). Tests: `test/compose.test.ts`, `test/up.vm.test.ts`, `test/cli-containers.vm.test.ts`;
example: `examples/compose` (a Node API on Postgres).

## Containers in the background: `untainer run -d`

There is no daemon. `untainer run -d` starts `untainer run` again as a background process, which
holds the container in a VM of its own, and returns once the container runs, printing its name
(`--name`, else the image's name, then `-2`, `-3`...). That process writes a state file and the
output (the container's stdout and stderr, and untainer's own lines) to
`~/.cache/untainer/containers/<name>.json` and `.log`:

- `untainer ps` lists the containers that run, `-a` also the ones that exited (with the exit
  code); one whose process died without writing its end (SIGKILL, a reboot) shows as gone.
- `untainer logs NAME [-f]` prints the output, and with `-f` follows it until the container exits.
- `untainer stop NAME...` sends SIGTERM to the process, which stops the container as Ctrl-C
  does (SIGKILL after 10 s) and shuts its VM down; after 30 s it is killed (see "Stopping").
- `untainer prune` removes the state and output of the containers that exited.

A container that cannot start (a bad option, an image that does not load) fails `run -d` with its
output's last lines and its exit code. Tests: `test/cli-containers.vm.test.ts`.

## Calls into the guest end

Every call into the guest ends, whatever the guest does: at its timeout, on its `AbortSignal`,
or once the VM is taken as gone (below, "A guest that stops answering"), which ends every call
then in flight with that error.

| Call | Default timeout | `signal` |
| --- | --- | --- |
| `exec()` | 5 min for the whole command; `timeout: 0` for none | aborts it |
| `spawn()` | 30 s for the command to start | aborts the start; kills the command once it runs |
| the runtime's own steps (create, mount, stop a container) | 60 s each | |
| a build's steps in the builder VM (mkfs.erofs, checks) | 30 min each | |
| `ready()` | 60 s; each probe at most 10 s of it | |

At its timeout a call fails with `ERR_TIMEOUT` and its command is killed; the runtime goes on:
a command that takes too long is not a VM that is gone. An abort rejects with the signal's
reason. Either kills everything the command started, not only its first process: each command
runs in a session of its own in the guest, and the runtime signals the whole session
(`kill -- -<session>`), since a command in a container is a child of `nsenter`, which would leave
it running. The same goes for `kill()` of a process from `spawn()`. Tests:
`test/deadline.vm.test.ts`.

`run()` returns once the container's PID 1 runs in the container's root, after its mounts and
its pivot, so an `exec()` right after it enters the container (before, it could find PID 1 still
in the VM's root and fail with exit code 1).

## Stopping

`stop()` sends SIGTERM (or `signal`) to PID 1, waits `timeout` ms (10 s by default), then kills
every process of the container through its cgroup. `wait()` resolves once the container has
exited and its mounts are released.

The CLI stops a container the same way, with the same 10 s: Ctrl-C in `untainer run` and
`untainer up`, and `untainer stop` for a container run with `-d`. The 30 s of `untainer stop`
are not the container's: they are how long it waits for the untainer process that holds the VM,
which takes the container's 10 s, then flushes the guest's disks and powers it off (up to 5 s
each). Only a host process that hangs is killed with SIGKILL after them, and then the container
goes down with its VM.

## Where the VM runs

By default the VM runs in a worker: a worker thread on Node, a Web Worker in a browser.
`worker: false` runs it on the thread that called `createRuntime()`. `rt.worker` says which.

| | In a worker (default) | On this thread (`worker: false`) |
| --- | --- | --- |
| A busy guest | never blocks this thread: its longest stall at start 2-7 ms | can: 48-60 ms at start |
| A guest kernel that loops (the "blocked" hangs, `docs/findings.md`) | holds the worker's thread only; the heartbeat stops and the runtime ends with `ERR_VM` after 30 s | holds this thread for minutes: no timer of the process runs, not even the runtime's |
| Start to the first answer of a container (Node) | 375 ms (median) | 358 ms: 17 ms, about 5%, less |
| A read of a layer | crosses to this thread and back: a few tens of microseconds more | |
| Network | specs only (`directBackend()`) | also a `policyBackend()` network or an unkernel backend object |
| `rt.vm`, unkernel's handle | its `WorkerKernel`: the console, `exec()`, `sync()`, `stop()`, no low-level `kernel` | its `KernelInstance`, all of it |

Measured in `spikes/35-worker-start/` (macOS, Node 26); the layer reads in `docs/findings.md`,
"The runtime in a browser tab".

**When the runtime runs the VM on this thread by itself:** when `worker` is not given and the
network has to stay on this thread, that is a `policyBackend()` network (the CLI's `--net`) or an
unkernel backend object: unkernel hands only network specs to a worker, and the policy is code of
this thread. `worker: true` with such a network is `ERR_UNSUPPORTED`, which says so, rather than a
VM without the policy. On Node, `UNTAINER_WORKER=0` in the environment makes this thread the
default (the test suite runs once in each mode that way).

In a browser, a worker needs no special headers: on a page that is not cross-origin isolated
unkernel passes the console and input as messages instead of shared memory
(`tools/tarball-check.sh` and `test/guides.e2e.test.ts` run it on a plain page). COOP and COEP
let it share memory, which matters for more than one CPU.

## Images, chunks and stores

`loadImage()` gives the runtime an image. The guest reads a layer through a loop device from a
file the host serves; every read of that file is answered from the layer's chunks, which are
loaded the first time a read touches them.

```ts
import { createRuntime, loadImage } from 'untainer';

const local = await loadImage('./dist/postgres-17-alpine'); // Node: an image directory
const remote = await loadImage('https://cdn.example/postgres-17-alpine/'); // over HTTP
```

A chunk is loaded from a **store** when the store has it, else from the image's **source** (its
directory, or HTTP), and then kept in the store. It is decompressed and checked against its
SHA-256 before any byte of it is used: a damaged chunk is `ERR_CHUNK_HASH`, never data, and a
damaged copy in a store is fetched again from the source.

| Store | Where | Default for |
| --- | --- | --- |
| `memoryStore({ maxBytes })` | memory, least recently used first out | |
| `dirStore(dir)` (Node) | one file per chunk in a directory | images loaded over HTTP on Node, in `~/.cache/untainer/chunks` |
| `opfsStore()` (browser) | the origin private file system | images loaded over HTTP in a browser that can write OPFS files |
| `indexedDbStore()` (browser) | IndexedDB | browsers without writable OPFS files |
| `browserStore()` (browser) | OPFS, else IndexedDB, else memory | |

Stores keep chunks compressed, as they were fetched. A store is any object with `get`, `put` and
`has` (`ChunkStore`); its keys are chunk hashes and `index-<layer hex>` for layer indexes, so a
second start fetches only `manifest.json`.

**Decompressed chunks** go through one cache shared by every image that is not given another
(`defaultChunkCache()`, 16 MiB): a least recently used cache bounded in bytes, over a pool of
buffers that are reused instead of allocated for each chunk. The guest keeps what it read in its
own page cache, so this cache only covers reads that come back to a chunk soon. Pass
`cache: createChunkCache({ maxBytes })` to `loadImage()` for another bound; `maxBytes: 0` keeps
none. `cache.stats` counts hits, decompressions, allocations and the bytes read from the store and
the source.

**Decoding** happens on Node with `node:zlib`, and in a browser in a dedicated worker
(`decoder-worker.mjs` next to the web entry, zstd in WebAssembly), so that decompressing and
hashing never take the page's thread.

A chunked layer's `read()` may return a view of a buffer the cache reuses: its bytes are valid
until the next macrotask. Copy them if you keep them longer (unkernel's 9p server copies them at
once). A chunk that cannot be fetched is `ERR_FETCH`; a manifest or layer index that cannot be is
`ERR_IMAGE_NOT_FOUND`.

`createRuntime({ store, cache })` sets the store and the cache for the images the runtime loads
itself, by reference in `images` or in `run()`.

## References

`loadImage()`, `createRuntime({ images })` and `rt.run()` take references besides directories
and URLs. A reference expands to the base URL of the image's `manifest.json`; from there it is
loaded as over HTTP, and every chunk is checked as always, so the host does not have to be
trusted.

| Reference | Expands to |
| --- | --- |
| `gh:owner/repo/path#ref` | `https://raw.githubusercontent.com/owner/repo/ref/path/` (`ref` defaults to `main`) |
| `gh-pages:owner/repo/path` | `https://owner.github.io/repo/path/` (no `#ref`: see below) |
| `jsdelivr:owner/repo/path#tag` | `https://cdn.jsdelivr.net/gh/owner/repo@tag/path/` |
| `npm:package/path@version` | `https://cdn.jsdelivr.net/npm/package@version/path/` (scoped packages too) |
| `https://...` | itself |
| `./dir`, `/dir`, `file:` (Node) | the image directory |

```ts
const rt = await createRuntime({ images: ['gh:user/images/postgres-17#v1'] });
const db = await rt.run('postgres', { env: { POSTGRES_PASSWORD: 'dev' } });
```

Pin a tag or a commit (`#v1`, `#3f2a9c1`). Whoever publishes images should treat a published tag
as immutable: never moved and never deleted, so that every reference pinned to it keeps working; a
new version of an image is a new tag (the repository of test images does so). A branch can move
under a running application, and
hosts cache what a branch held (measured 2026-12-03, `docs/findings.md`, "Images from GitHub,
live"):

- `gh:` with a branch: raw.githubusercontent.com answers `cache-control: max-age=300`, so a push
  to the branch can take 5 minutes to show.
- `jsdelivr:` with a branch (or with no `#ref`, which means the default branch): jsDelivr answers
  `cache-control: public, max-age=604800, s-maxage=43200`, so its CDN can serve the old files for
  up to 12 hours and a browser for up to 7 days. The resolver asks GitHub's API whether the ref is
  a branch and then warns (`onWarning`, `console.warn` by default; `untainer run` prints it).
  The question is best-effort, since GitHub's anonymous API allows few requests: it is asked once
  per ref and process (or page), the answer is kept, and a 403 or 429 (its rate limit), any error
  or no answer within 1.5 s mean no warning. It never fails the load, and holds it up by at most
  1.5 s, once per ref.
  jsDelivr caches tags that are not semver (such as `hello-<digest>`) the same way, which is
  harmless as long as a tag is never moved; a full commit SHA is cached as immutable.
- `jsdelivr:` has a size limit: jsDelivr serves a GitHub repository only up to **50 MB at one
  ref** (the whole tree at that tag or commit, not one image's directory). Beyond it, it answers
  files it has not served before with 403 "Package size exceeded the configured limit of 50 MB",
  sometimes 200 for the same file a while later (measured 2026-12-04, `docs/findings.md`, "On a
  real network"). untainer tries such a 403 again, like a 5xx (below), and then fails with
  `ERR_FETCH` quoting jsDelivr and naming other hosts. For an image of more than 50 MB (node:24-alpine
  with its boot bundle is about 80 MB), use `gh:`, `gh-pages:` or a host of your own.
- `gh-pages:` serves what the Pages branch holds **now**: GitHub Pages has no tags or commits, so a
  `gh-pages:` reference cannot be pinned. `gh-pages:owner/repo/path#v1` is refused (`ERR_UNSUPPORTED`)
  rather than quietly loading the branch. Pages answers `cache-control: max-age=600`, so a push
  shows within 10 minutes; a running application can see an image change under it. It has no 50 MB
  limit (files up to 100 MB, as git on GitHub), which makes it the way for large images from GitHub
  when a pin is not needed; to pin, use `gh:` with a tag. A repository that Pages serves wants an
  empty `.nojekyll` at its root, so that Pages serves its files as they are.

**Fetching.** A request that fails in a way that may pass (an error of the request itself such as
a dropped connection, a 5xx, a 429, and jsDelivr's 403 above) is tried again, up to 3 tries, 250 ms
and 1 s apart. A chunk that still cannot be fetched gives the guest an I/O error, and a program
that maps the file dies with SIGBUS; untainer reports it as it reports running out of memory:
`wait()` and `stop()` return `fetchFailed` (for each chunk: the URL, the host's status and message,
and the files of the image with data in it, found by reading the image's metadata), `ready()` fails
with `ERR_FETCH` naming them, and `untainer run` prints the same.

**Private repositories (Node only).** `loadImage(ref, { auth: { token } })` and
`createRuntime({ auth: { token } })` send `Authorization: token <token>` to the image's own
origin (raw.githubusercontent.com accepts a GitHub token there), never to another host a manifest
points at. Take the token from the environment. A browser refuses `auth` with `ERR_UNSUPPORTED`:
whatever a page holds, its visitors can read; serve the image publicly or through a server of
your own. jsDelivr and GitHub Pages serve public repositories only.
Other prefixes are resolvers (`ImageResolver`: `name`, `match(ref)`, `resolve(ref)` returning
`{ baseUrl, headers }`), passed as `resolvers` and tried before the built-in ones.

## Memory

`memoryMiB` is the guest's memory. The host commits a page of it when the guest first touches
it and never gets it back, and the guest's page cache keeps what it reads, so over a long run the
guest's share grows to `memoryMiB` (measured in `docs/findings.md`, "Footprint over a long run").
In a browser it is, in effect, the bound of the tab's memory for the VM, plus the rest of the tab.

Without `memoryMiB`, a runtime given images up front boots with the sum of their
`profile.memoryMiB` when every one of them has it, else with 1024 MiB. `createRuntime({ memoryMiB })`
overrides it.

`profile.memoryMiB` is a profile of the image's **start, not of its work under load**:
`untainer build --probe ...` starts the image once, samples MemTotal - MemAvailable until the probe
passes and 2 s more, and records the highest peak of its starts rounded up to 32 MiB, twice that, plus
32 MiB (`--memory`
sets it by hand). An application that needs more once it serves real traffic needs a larger
`memoryMiB`, or a profile under load: `--profile-script '<sh>'` runs a script in the container
once the probe passes, in every start of the build, and what it takes and reads counts (memory,
layout, boot bundle, what `--slim` keeps). postgres:17-alpine with a script of queries recorded 352
MiB instead of the 224 of its tcp probe alone (`test/profile.e2e.test.ts`, 2026-12-04); its boot
bundle grew only when the script reached more of the image (an extension, `pg_dump`: 14.46 MB to
14.69 MB), since plain SQL reads nothing of it the start did not. For a database, then, a profile
of the start alone records about two thirds of the memory it needs once it does work: build it
with a `--profile-script` that runs a few representative queries, for example

    untainer build postgres:17-alpine --probe tcp:5432 -e POSTGRES_PASSWORD=dev \
      --profile-script "psql -U postgres -c 'create table t as select g from generate_series(1, 200000) g' -c 'select count(*) from t'"

**Out of memory. Memory is one pool for the whole VM.** The guest has no memory controller, so
there is no limit per container: every container draws on the VM's `memoryMiB`, and when it runs
out, the guest kernel kills the process with the largest memory use in the whole VM, which may be
in a container other than the one that allocated (measured: an idle container holding 197 MiB was
killed when another one grew; `test/memory.vm.test.ts`). A container whose command was killed so
ends with exit code 137 (SIGKILL under init), `wait()` and `stop()` return `oomKilled: true` with
the kernel's line in `oomMessage`, and `ready()` fails with `ERR_OOM`, naming the VM's memory.
untainer reads the kernel's lines from the console on the host, from boot on, and asks the guest
nothing for them: a guest out of memory may not have the memory to start a process. Every process
the container's command starts carries the container's tag as its `oom_score_adj` (1 for the
first container, the smallest free one for the next; processes started with `exec()` carry none),
and the kernel's line prints it (`Killed process <pid> (<name>) ... oom_score_adj:<tag>`), so the
line names its container even when several containers run the same program. The tag adds
tag / 1000 of the VM's memory to a process's score when the kernel picks what to kill (0.1% for
the first container), so the largest process is still the one killed but for a difference that
small. A process that sets its own `oom_score_adj` is matched by its name instead. After such a
kill the runtime asks the guest nothing (no clean-up of the container) until the console has said
nothing about memory for 2 s, so `wait()` returns about 2 s later than the kill: a command sent
while memory is still out can cost the guest its terminal server for good (docs/findings.md). A kill ends the
container only when it is the command's (a worker of a server killed this way does not end it);
when the command ends by SIGKILL, `oomMessage` is the last kill line of the container since it
started of a process named as the command, else its last kill line. The VM and the other
containers keep running.

**The memory guard.** A guest close to out of memory can also sit there: the kernel keeps
reclaiming a page now and then, which counts as progress, so it does not kill anything, for
minutes (docs/findings.md, "A guest that stops answering after running out of memory"). As
earlyoom or systemd-oomd do on a Linux host, a small process started with the VM
(`unc-helper guard`) watches the guest's memory: when MemAvailable stays under `belowKiB` for
`forMs` while tasks stall on memory (`/proc/pressure/memory`), it has the kernel kill the largest
process at once (sysrq `f`). It needs nothing at that moment: its memory is locked and everything
it uses is opened at the start, it starts no process, and the kernel never picks it
(`oom_score_adj` -1000). It takes 308 kB of the guest's memory (VmRSS, all of it locked). The kill is the kernel's own,
reported as above (`oomKilled`, `ERR_OOM`); the console also says the guard asked for it
(`unc-guard: MemAvailable ... asking the kernel to kill`). `createRuntime({ memoryGuard })` sets
the two values (default `{ belowKiB: 8192, forMs: 1000 }`) or, with `false`, turns it off. The runtime also keeps
4096 kB free for the guest kernel (`vm.min_free_kbytes`; the kernel's default is lower under 1 GiB)
and gives the guest's terminal server `oom_score_adj` -1000, so a kill never takes away the way
commands reach the guest (the commands it starts get 0 again; one started with the raw kernel's
`exec()`, `rt.vm.exec()`, keeps -1000).

**A guest that stops answering.** When the guest gives no answer at all to a command (unkernel's
30 s run out), when its heartbeat stops (the guard writes one to the host once a second; none for
30 s) or when its kernel exits, the runtime is done: the error goes to the call that found it,
`wait()` and `stop()` of every container end with it (the containers' ends are not known), and
every later call on the runtime or its containers fails with it at once, saying to create a new
runtime. Nothing more is asked of the guest: no clean-up, no 30 s wait per step; `shutdown()` stops
the kernel. The error is `ERR_OOM` ("the guest no longer answers the host", after it ran out of memory) when
the console said memory ran out within the last 120 s (and 200 lines), naming the kernel's line
and the VM's memory, else `ERR_VM`. The same goes for a single call the guest does not answer
right after running out of memory: `exec()`, `spawn()`, `stop()` and untainer's own steps, and
`fetch()` and `connect()` unless nothing listens on the port; a probe that does not pass in time
then fails `ready()` with `ERR_OOM` instead of `ERR_PROBE_TIMEOUT`. Tests: `test/dead.vm.test.ts`.

**Slimmed images.** An image built with `--slim=chunks` (or a `--keep` list that misses something)
has had content removed (`docs/format.md`, "Slim"). A container that reads it gets an I/O error
in the guest, and a program that maps the file (any binary) dies with SIGBUS. untainer reports it
as it reports running out of memory: `wait()` and `stop()` return `slimMissing` with the files the
removed content was in, `ready()` fails with `ERR_SLIM` naming them and the `--keep` that would
keep them, and `untainer run` prints the same. A container that hangs instead of exiting is
reported so when its probe times out.

## Building for publishing

`untainer build --zstd-level 19` makes chunks about 14% smaller than the default level 3, for
about 50 times the compression time (postgres:17-alpine: 31 s instead of 0.6 s). Readers decode
every level the same way.

## Cross-origin isolation (COOP and COEP)

A page does **not** have to be cross-origin isolated to run untainer, the VM in a worker
included. Measured in Chrome 158 and WebKit 27.2 (`spikes/24-isolation`, 2026-12-03):

| Page headers | `crossOriginIsolated` | VM in a worker | Transport |
| --- | --- | --- | --- |
| none | false | works | `messages` (postMessage) |
| `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` | true | works | `shared` (SharedArrayBuffer) |
| COOP + `Cross-Origin-Embedder-Policy: credentialless` | true in Chrome, false in WebKit | works | `shared` in Chrome, `messages` in WebKit |
| none, with the service worker below | true | works | `shared` |

With or without isolation, node-hello was ready in the same time (Chrome 864-865 ms without,
860-965 ms with; WebKit 1082-1083 ms against 1078-1080 ms), and a 9p read of the layers cost the
same (Chrome 60-62 us for 4 KiB without, 57-68 us with). The `messages` transport is enough for
one CPU. Isolation is needed for more than one CPU (`cpus`, which unkernel runs in threads on
shared memory) and for unkernel's shared-memory console and frames.

**Under `require-corp`**, every cross-origin request of the page needs CORS or a
`Cross-Origin-Resource-Policy` header. untainer fetches chunks with `fetch()` in CORS mode, so a
host that sends `Access-Control-Allow-Origin` works: raw.githubusercontent.com answered 200 under
`require-corp` in both browsers. A CDN without CORS headers cannot serve images to any page on
another origin, isolated or not.

**Hosting without control over headers** (GitHub Pages): nothing is needed for one CPU. For
isolation, a service worker can add the headers to the page's own responses: register it, reload
once, and the page is isolated (`examples/browser/public/coi-sw.js` does this; it touches only
same-origin requests).

`untainer serve` sends `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy:
cross-origin` with every file, so pages on other origins can load its images. It sends no COOP or
COEP unless asked with `--isolate`: most static hosts send none, and local work should behave as
production does.
