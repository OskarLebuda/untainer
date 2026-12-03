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

## Network

All containers of a runtime share the VM's network namespace (one pod). A container reaches the
others by their names, which `/etc/hosts` maps to 127.0.0.1. Two servers on the same port
collide: the second one fails to bind.

## Stopping

`stop()` sends SIGTERM (or `signal`) to PID 1, waits `timeout` ms (10 s by default), then kills
every process of the container through its cgroup. `wait()` resolves once the container has
exited and its mounts are released.
