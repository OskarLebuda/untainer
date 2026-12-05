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

## Without our setup

No small reproduction yet. The same scenario on the plain base shell, with nothing of ours in
the guest, lost no call:

| Variant (macOS, an `exec()` of `true` every 100 ms) | Runs | Lost calls |
| --- | --- | --- |
| the two awks from the initramfs | 60 | 0 |
| the programs on the data disk (ext4, page cache), a 64 MiB file read over and over, and a watchdog in the console's shell: sysrq `f` after 2000 reads of MemAvailable under 8 MiB | 60 | 0 |
| sysrq `f` from the console 50 or 150 ms after the second awk started, while a call is in flight | 10 | 0 |

The difference we see: there, the kernel kills the second awk 316 to 470 ms after its start, and
memory never stays near 0; in our guest it stays near 0 for about a second first (our programs
live on an erofs image on a loop device over 9p, page cache the kernel can drop and must read
again). The script, in full:

```js
import { createKernel } from 'unkernel/node';

const HOLD = 'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }';
const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
const kernel = await createKernel({ memoryMiB: 256 });
const hold = await kernel.spawn('/bin/awk', [HOLD], { pty: false, user: 'root' });
await new Promise((r) => setTimeout(r, 3000));
let polling = true;
const polls = [];
(async () => {
  while (polling) {
    const p = { at: Date.now() };
    polls.push(p);
    await kernel.exec('/bin/true', [], { user: 'root' }).then(() => (p.ok = true), () => (p.ok = false));
    await new Promise((r) => setTimeout(r, 100));
  }
})();
const grow = await kernel.spawn('/bin/awk', [GROW], { pty: false, user: 'root' });
await Promise.all([hold.ended, grow.ended]);
await new Promise((r) => setTimeout(r, 30000));
polling = false;
console.log('unanswered polls:', polls.filter((p) => p.ok === undefined).length);
console.log(await kernel.exec('/bin/echo', ['ok'], { user: 'root' })); // no terminal server, when lost
```

unkernel `0.3.0-261202-b033dc7`, Node 26 on macOS arm64.

## What would help

- Whether a guest out of memory can loop inside the kernel without yielding to the host, which
  would explain the blocked thread.
- Whether kwtty needs an order-2 allocation (a fork) to accept a connection, so that it cannot
  answer once memory is fragmented.
