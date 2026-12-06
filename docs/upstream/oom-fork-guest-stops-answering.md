# Note: a guest out of memory that stops answering

Status: draft, not sent. A short note for the author of pithings/unkernel, not a formal issue.

## What happens

A guest of 256 MiB with two processes that use up its memory: one holds 192 MiB, the other grows
1 MiB at a time. The kernel kills the first one, as it should. In a few runs out of a hundred,
what follows is one of three things, which we count apart:

- **silent:** the guest stops answering. `exec()` gets `PtyError: kwtty: no terminal server on
  vsock port 1022 within 30000 ms`, and the console prints nothing more (not even
  `reboot: Power down` at shutdown).
- **stuck:** the guest answers, but the growing process is never killed. The guest sits out of
  memory with no out-of-memory event, until something else allocates (minutes later, a new
  `exec()`). The reclaim counters below show the kernel reclaiming a page now and then, which
  counts as progress. This looks like ordinary Linux behaviour close to out of memory, the case
  earlyoom and systemd-oomd exist for, and we handle it in our own userspace. It is listed here
  only so it is not mixed up with the other two.
- **blocked:** with the kernel on the main thread (no `worker`), the host's event loop stops. The
  thread stays inside the kernel's WebAssembly (`WasmReturnPromiseOnSuspend` at the bottom of the
  stack, 100% CPU), and no host timer fires, so not even the 30 s of `kwtty` run out.

In each silent case, the last out-of-memory event on the console was invoked by a kernel thread or
by kwtty, for an order-2 allocation in `kernel_clone` (a kernel stack for a new process):

```
[    3.885451] kthreadd invoked oom-killer: gfp_mask=0x400dc0(GFP_KERNEL_ACCOUNT|__GFP_ZERO), order=2, oom_score_adj=0
[    3.888747]     at kernel_clone (wasm://wasm/vmlinux.unstripped-030c243e:1:118185)
[    3.889383] Normal free:2644kB boost:4096kB min:6076kB low:6568kB high:7060kB ... all_unreclaimable? yes
[    3.890020] oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),task=awk,pid=130,uid=0
[    3.890488] Out of memory: Killed process 130 (awk) total-vm:197868kB, anon-rss:196676kB, ...
(nothing more on the console)
PtyError: kwtty: no terminal server on vsock port 1022 within 30000 ms
```

The same order-2 event also comes in runs that go on fine, so it comes with the hang but does not
cause it alone.

**What the guest looks like when it is silent.** The base shell on the console still works, so we
asked it, in 3 silent runs on macOS: kwtty (the server, pid 61) is there, sleeping (`State: S`),
with its one socket; no other kwtty process; MemFree 239 MB and MemAvailable 233 MB of 247 MB. So
memory is back and the server listens, but the host's connections get no answer. Killing kwtty
from the console (`kill -9`; it is started again; tried in one of the three) did not bring the
answers back either. It looks
as if the vsock transport, not kwtty, stopped delivering after the allocation failures, for
example receive buffers that were not refilled. In these runs the host had started a command
(a new vsock connection, a fork in kwtty) in the second when memory was out; when the host waited
until the kernel's out-of-memory lines had been quiet for 2 s before its next command, there was
no silent run in 120.

## How often

unkernel `0.3.0-261202-b033dc7`, the bundled kernel and base shell, `memoryMiB: 256`, one VM per
run. Our setup on top of the base shell puts each of the two processes in its own mount and PID
namespace and cgroup, with its files on an erofs image through a loop device.

Per run: **silent** (the guest stops answering), **stuck** (the guest answers, but the growing
process is not killed for 120 s), **blocked** (the host thread does not come back from the kernel).
"Order-2 events" counts the runs with an out-of-memory event that kthreadd or kwtty invoked for an
allocation of order 1 or more.

| Host | Setting | Hangs / runs (silent, stuck, blocked) | Runs with order-2 events |
| --- | --- | --- | --- |
| macOS arm64 (M4 Pro, Node 26) | host polls the guest with `exec()` during it | 1 / 60 (1, 0, 0) | 5 |
| macOS arm64 | no `exec()` during it | 5 / 120 (0, 4, 1) | 26 |
| macOS arm64 | no `exec()`, `vm.min_free_kbytes` 4096 | 0 / 120 | 2 |
| Linux x86_64 under emulation (Node 24) | host polls the guest with `exec()` during it | 5 / 30 (4, 0, 1) | 14 |
| Linux x86_64 under emulation | no `exec()` during it | 11 / 60 (3, 5, 3) | 16 |
| Linux x86_64 under emulation | no `exec()`, `vm.min_free_kbytes` 4096 | 3 / 90 (0, 3, 0) | 43 |

`vm.min_free_kbytes` 4096 (the default at 256 MiB is 1981) took the silent and blocked cases away
in these runs (0 silent in 210), but not the failed order-2 allocations (43 of 90 runs on x86_64
had one, and all but the stuck ones went on). 8192 was no better (1 hang in 90), 16384 worse (5
in 90). It did not hold: with two more changes on our side (a memory watchdog in the guest, and
kwtty given `oom_score_adj` -1000), silent runs came back on macOS, 10 in 300 at 4096, while
none came on x86_64 (0 in 90). They went away only when the host stopped starting commands while
memory was out (below).

In a stuck run (x86_64, 4096) the kernel's counters after it read: `pgscan_direct 749206`,
`allocstall_normal 13021`, `pgsteal_direct 379`, `workingset_refault_file 442`. Of 29 runs that
went on, 19 scanned at most 2973 pages without a stall, and 10 went through the same kind of
stretch (3053 to 447593 pages scanned, 2 to 10615 stalls) that made the run at most 0.6 s longer. Reclaim keeps finding a
page now and then, so no out-of-memory event comes, until a fork asks for an order-2 page.

**A command in flight when memory runs out.** With everything else as in the last row above
(macOS), a third process was started with `exec()` every 100 ms while memory ran out: 11 of 60
runs went silent, each time with the `exec()` that was under way when memory ran out never
answered; a TCP `connect()` every 100 ms instead: 0 of 60. That points at what kwtty or the vsock
transport does for a new session (a fork, buffers) when an allocation fails.

Timed on the host, in 11 such runs: the lost `exec()` was started 126 to 147 ms after the second
process, 40 to 60 ms after the kernel killed the first one, and about 1.1 s before memory ran out
again (our watchdog asked for the second kill 1.2 to 1.3 s after the start). Every later `exec()`
got no terminal server, for as long as we waited (over 30 s). When our side starts no new
command from the kernel's first out-of-memory line until the console has said nothing about memory
for 2 s, no call was lost in 60 runs: what loses a session is starting it in that window.

## Two observations about unkernel itself

These two do not depend on our setup, and may be worth a look on their own:

1. **The kernel on the main thread can hold the host's event loop for minutes.** In a blocked run
   the Node process sat at 100% CPU for more than 10 minutes, with the main thread inside the
   kernel's WebAssembly (`Builtins_WasmReturnPromiseOnSuspendAsm`, then wasm frames only, in
   `sample` on macOS). No timer of the host ran meanwhile, including kwtty's own 30 s timeout, so
   the host cannot even report the hang. In our runs it happened only with the kernel close to out
   of memory: 0 to 3 times in 30 or 60 runs per setting (7 in 660 over all of them).
2. **`vm.min_free_kbytes` is about 2 MB in small VMs.** The kernel's default is
   sqrt(16 × memory in kB): 1981 kB at 256 MiB, 4039 kB at 1 GiB. With 4096 kB set at boot,
   hangs became rarer (3 in 210 against 16 in 180 at the default) and none was silent in those
   210 runs; silent runs came back later with other changes of ours (see above), so this helps
   but is not the whole answer. It costs 3.0 MiB of MemAvailable at 256 MiB. A floor in the base
   shell's init, or a line in the documentation for small `memoryMiB`, might save others the
   same search.

## A small reproduction

With the base shell alone and the programs read from a host file system over 9p, it reproduces
(unkernel `0.3.0-261202-b033dc7`, macOS arm64, Node 26): a VM of 96 MiB, one program that sleeps
3 s and kills itself, one awk that grows until memory runs out, and the console's shell asking the
kernel for a kill (sysrq `f`) a while after the awk started. Two more things make the kernel go on
reclaiming instead of killing the awk at once, and we do not know why either matters: a file of
53 KB copied from another host file system into the guest's tmpfs before, and a loop in the
console's shell that runs once a second (`echo` to a file, `sleep 1`). Without the loop, the
kernel killed the awk at once in 10 of 10 runs; without the copy, in 11 of 11; with the programs
from the initramfs instead of 9p, in 5 of 5. With all three, in every run where the kernel did not
kill the awk by itself first, the guest's vsock was gone for good afterwards, and in none of the
others. The table is from our fuller version of the script below (the loop writes to a host file
system over 9p, and the copied file is a 53 KB program of ours):

| Variant | Kernel killed first: runs, vsock gone | Stalled until sysrq: runs, vsock gone |
| --- | --- | --- |
| sysrq at 1000 ms, `worker: true` | 7, 0 | 3, 3 |
| sysrq at 1000 ms, on the main thread | 2, 0 | 8, 8 |
| sysrq at 150 ms, on the main thread | 4, 0 | 6, 6 |

"Gone": an `exec()` of `echo ok` gets no answer within 15 s, while the console's shell answers:
MemAvailable is back (about 72 MB of 96 MiB), kwtty sleeps, and (in the fuller version) the loop's
write to the host file system over 9p sits in `D`. With the programs in the initramfs
instead, the kernel kills the awk at once (60 runs on x86_64 under emulation, in a worker and on
the main thread, and 5 of 5 with the script below) and nothing is lost: it takes the programs'
pages on 9p, which the kernel drops and reads again, so that it reclaims instead of killing, and
memory stays at zero for a while. 150 ms of that is enough.

```js
import { randomBytes } from 'node:crypto';
import { createKernel, MemoryFs } from 'unkernel/node';

const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
// a host file system with one file of 53 KB, mounted at boot (any content)
const files = new MemoryFs();
files.writeFile('/f', randomBytes(54600), { mode: 0o644 });
const kernel = await createKernel({ memoryMiB: 96, mounts: { '/u': { fs: files, readOnly: true } } });
await kernel.exec('/bin/sh', ['-c', 'cp /u/f /run/f; echo 4096 > /proc/sys/vm/min_free_kbytes; for p in $(pidof kwtty); do echo -1000 > /proc/$p/oom_score_adj; done'], { user: 'root' });
// the base shell's BusyBox, served back to the guest over 9p
const bb = new MemoryFs();
bb.writeFile('/busybox', (await kernel.exec('/bin/cat', ['/bin/busybox'], { user: 'root', encoding: 'buffer' })).stdout, { mode: 0o755 });
await kernel.mount('/bb', bb, { readOnly: true });
// a loop in the console's shell that forks once a second
kernel.write('while :; do echo b > /run/beat; sleep 1; done &\n');
await new Promise((r) => setTimeout(r, 1500));
const opts = { pty: false, user: 'root' };
const sleeper = await kernel.spawn('/bin/sh', ['-c', "echo 1 > /proc/self/oom_score_adj; exec /bb/busybox sh -c 'sleep 3; kill -9 $$'"], opts);
const grow = await kernel.spawn('/bin/sh', ['-c', `echo 2 > /proc/self/oom_score_adj; exec /bb/busybox awk '${GROW}'`], opts);
for (const p of [sleeper, grow]) for (const s of [p.stdout, p.stderr]) void s.cancel();
setTimeout(() => kernel.write('echo f > /proc/sysrq-trigger\n'), 1000);
console.log(await Promise.race([Promise.all([grow.ended, sleeper.ended]), new Promise((r) => setTimeout(r, 40000, 'no exit status'))]));
console.log(await kernel.exec('/bin/echo', ['ok'], { user: 'root', signal: AbortSignal.timeout(15000) }).catch((e) => e.code)); // ABORTED when gone
kernel.write('grep MemAvailable /proc/meminfo; pidof kwtty\n'); // the console still answers
```

The script below lost the vsock in 3 of 5 runs (macOS, the kernel on the main thread, as
`createKernel()` has it by default). What we tried before, on the base shell with programs from the initramfs or on the ext4 data disk
and a VM of 256 MiB, lost nothing: there the kernel killed at once.

## What would help

- Whether a guest out of memory can loop inside the kernel without yielding to the host, which
  would explain the blocked thread.
- Whether kwtty needs an order-2 allocation (a fork) to accept a connection, so that it cannot
  answer once memory is fragmented.
- Whether the vsock transport drops what it cannot allocate a buffer for while memory is at zero,
  and then never delivers again: the reproduction above loses it within 150 ms of such a stall,
  in a worker and on the main thread alike.
