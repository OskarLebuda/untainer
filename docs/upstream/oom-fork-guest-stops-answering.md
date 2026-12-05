# Note: a guest out of memory that stops answering

Status: draft, not sent. A short note for the author of pithings/unkernel, not a formal issue.

## What happens

A guest of 256 MiB with two processes that use up its memory: one holds 192 MiB, the other grows
1 MiB at a time. The kernel kills the first one, as it should. In a few runs out of a hundred, what
follows is one of:

- `exec()` gets no answer: `PtyError: kwtty: no terminal server on vsock port 1022 within 30000
  ms`, and the console prints nothing more (not even `reboot: Power down` at shutdown);
- the growing process is never killed, and the guest sits out of memory, without another
  out-of-memory event, until something else allocates (minutes later, a new `exec()`);
- with the kernel on the main thread (no `worker`), the host's event loop stops: the thread stays
  inside the kernel's WebAssembly (`WasmReturnPromiseOnSuspend` at the bottom of the stack, 100%
  CPU) and no host timer fires, so not even the 30 s of `kwtty` run out.

In each case where the guest stopped answering, the last out-of-memory event on the console was
invoked by a kernel thread or by kwtty, for an order-2 allocation in `kernel_clone` (a kernel
stack for a new process):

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
in these runs, but not the failed order-2 allocations (43 of 90 runs on x86_64 had one, and all
but the stuck ones went on). 8192 was no better (1 hang in 90), 16384 worse (5 in 90).

In a stuck run (x86_64, 4096) the kernel's counters after it read: `pgscan_direct 749206`,
`allocstall_normal 13021`, `pgsteal_direct 379`, `workingset_refault_file 442`. Of 29 runs that
went on, 19 scanned at most 2973 pages without a stall, and 10 went through the same kind of
stretch (3053 to 447593 pages scanned, 2 to 10615 stalls) that made the run at most 0.6 s longer. Reclaim keeps finding a
page now and then, so no out-of-memory event comes, until a fork asks for an order-2 page.

## Without our setup

The same two processes on the plain base shell (`spawn()` of the two awks, `exec()` of `true` every
50 ms meanwhile, then `echo ok`) did not hang in 40 runs on macOS, with 2 order-2 events from
kthreadd/kwtty among them. So there is no small reproduction yet; we do not know which part of the
setup above matters.

```js
const HOLD = 'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }'
const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }'
const vm = await createKernel({ memoryMiB: 256 })
// spawn('/bin/awk', [HOLD]); 3 s later spawn('/bin/awk', [GROW]); exec('true') every 50 ms
```

## What would help

- Whether a guest out of memory can loop inside the kernel without yielding to the host, which
  would explain the blocked thread.
- Whether kwtty needs an order-2 allocation (a fork) to accept a connection, so that it cannot
  answer once memory is fragmented.
