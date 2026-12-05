// The out-of-memory scenario of spikes/29-oom-hang with a host polling exec() every 100 ms, on
// unkernel alone: its bundled base shell, its own API, nothing of untainer in the guest. Does an
// exec() that is in flight while the guest runs out of memory get lost, and do later ones fail?
//
//   node spikes/34-oom-exec-unkernel/run.ts [runs] [label]
//   TRIGGER=sysrq node spikes/34-oom-exec-unkernel/run.ts 60 sysrq
//   PROGRAMS=9p TRIGGER=sysrq node spikes/34-oom-exec-unkernel/run.ts 60 9p-sysrq
//
// A VM of 256 MiB; one awk holds 192 MiB; 3 s later the host polls `/bin/true` through exec()
// every 100 ms and a second awk grows 1 MiB at a time until the kernel kills it. TRIGGER=sysrq
// also has the console's shell (which needs no exec()) ask the kernel to kill the largest
// process (`echo f > /proc/sysrq-trigger`) once MemAvailable has stayed under 8 MiB for 1 s, a
// loop of shell builtins only, as a memory guard in the guest would. PROGRAMS=9p runs both awks
// and the polled `true` from a copy of the guest's BusyBox on a host file system (a MemoryFs
// mounted at /x over 9p) instead of from the initramfs: their pages are then page cache, which
// the kernel can drop and must read again, as for programs of a disk image. READER=1 (with
// PROGRAMS=9p) also puts a 64 MiB file there and has the guest read it over and over, so that
// the kernel has page cache to take back while memory runs out: it then reclaims for a while
// instead of killing at once, as with a container's image. PROGRAMS=disk does the same on
// unkernel's own data disk (ext4 on a sparse file, made from the template the kernel carries,
// mounted at /data), whose reads go through the page cache, which 9p's do not.
// TRIGGER=sysrq-at:MS has the console's shell ask for that kill MS milliseconds after the second
// awk started, whatever memory is left (so while a poll is in flight).
//
// Each run is a child process, killed after 180 s. Per run: `lost`: a poll exec() that had not
// settled 30 s after both awks ended; `echo`: what a new exec() of `echo ok` gives then
// (unkernel's own 30 s limit); `connect`: whether a TCP connection over vsock to a port nothing
// listens on is refused (the guest answered) or times out. Times are host milliseconds since the
// second awk started, so the lost call can be placed against the console's lines.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const CHILD_LIMIT = 180_000;

if (process.argv[2] === '--child') await child();
else await parent();

/**
 * Run the child once per run and sum up.
 *
 * @returns Nothing.
 */
async function parent(): Promise<void> {
  const runs = Number(process.argv[2] ?? 10);
  const label = process.argv[3] ?? 'run';
  const sum = { lost: 0, echoFailed: 0, killed: 0 };
  for (let run = 1; run <= runs; run++) {
    const p = spawn(process.execPath, [import.meta.filename, '--child'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let result: Record<string, unknown> | undefined;
    createInterface({ input: p.stdout! }).on('line', (line) => {
      try {
        result = (JSON.parse(line) as { result?: Record<string, unknown> }).result ?? result;
      } catch {
        // not ours
      }
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), CHILD_LIMIT);
    await new Promise((resolve) => p.on('exit', resolve));
    clearTimeout(timer);
    const out = result ?? { killed: true };
    out.run = run;
    sum.lost += out.lost ? 1 : 0;
    sum.echoFailed += out.echo !== 'ok' ? 1 : 0;
    sum.killed += out.killed ? 1 : 0;
    console.log(JSON.stringify(out));
  }
  console.log(
    JSON.stringify({
      label,
      trigger: process.env.TRIGGER ?? 'none',
      programs: process.env.PROGRAMS ?? 'initramfs',
      reader: process.env.READER === '1' || undefined,
      runs,
      ...sum,
    }),
  );
}

/**
 * One run.
 *
 * @returns Nothing; it prints its result and exits.
 */
async function child(): Promise<void> {
  const unkernel = await import('unkernel/node');
  const { createKernel, MemoryFs } = unkernel;
  const disk = `${process.env.TMPDIR ?? '/tmp'}/oom-exec-${process.pid}.ext4`;
  if (process.env.PROGRAMS === 'disk') {
    const module = await unkernel.loadKernelModule(unkernel.bundledKernelUrl);
    await unkernel.createImageFromKwsparse(disk, unkernel.bundledBoot(module).datadisk!);
  }
  const HOLD =
    'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }';
  const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
  const kernel = await createKernel({
    memoryMiB: 256,
    log: () => {},
    ...(process.env.PROGRAMS === 'disk' ? { disks: [{ kind: 'file' as const, path: disk }] } : {}),
  });
  const result: Record<string, unknown> = {};
  let t0 = Date.now();
  const at = () => Date.now() - t0;
  const lines: string[] = [];
  let rest = '';
  const decoder = new TextDecoder();
  kernel.onOutput((bytes: Uint8Array) => {
    rest += decoder.decode(bytes, { stream: true });
    const parts = rest.split('\n');
    rest = parts.pop()!;
    for (const line of parts) {
      if (/invoked oom-killer|Killed process|sysrq|GUARD/.test(line)) {
        lines.push(`${at()} ${line.trim().slice(0, 160)}`);
      }
    }
  });
  /**
   * Wait for a promise, at most `ms`.
   *
   * @param p - The promise.
   * @param ms - Milliseconds.
   * @returns Its value, or 'timeout'.
   */
  const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(resolve, ms, 'timeout');
      }),
    ]);
  };
  try {
    if (process.env.TRIGGER === 'sysrq') {
      // the console's shell: builtins only (read, test, arithmetic), so it forks nothing
      kernel.write(
        'low=0; while :; do while read k v u; do [ "$k" = MemAvailable: ] && break; done < /proc/meminfo; ' +
          'if [ "$v" -lt 8192 ]; then low=$((low+1)); else low=0; fi; ' +
          'if [ "$low" -ge 2000 ]; then echo GUARD $v; echo f > /proc/sysrq-trigger; low=0; fi; done &\n',
      );
    }
    let bin = '/bin/';
    if (process.env.PROGRAMS === 'disk') {
      await kernel.exec(
        '/bin/sh',
        [
          '-c',
          'set -e; mkdir -p /x; cp /bin/busybox /x/busybox.tmp 2>/dev/null || true; ' +
            'cp /bin/busybox /data/busybox; mount --bind /data /x; ' +
            (process.env.READER === '1' ? 'dd if=/dev/urandom of=/x/big bs=1M count=64 2>/dev/null; sync; ' : '') +
            'echo 3 > /proc/sys/vm/drop_caches',
        ],
        { user: 'root' },
      );
      bin = '/x/busybox ';
      if (process.env.READER === '1') {
        const reader = await kernel.spawn(
          '/x/busybox',
          ['sh', '-c', 'while :; do /x/busybox cat /x/big > /dev/null; done'],
          { pty: false, user: 'root' },
        );
        void reader.stdout.cancel();
        void reader.stderr.cancel();
      }
    }
    if (process.env.PROGRAMS === '9p') {
      const busybox = await kernel.exec('/bin/cat', ['/bin/busybox'], {
        user: 'root',
        encoding: 'buffer',
      });
      const fs = new MemoryFs();
      fs.writeFile('/busybox', busybox.stdout as Uint8Array, { mode: 0o755 });
      if (process.env.READER === '1') {
        const big = new Uint8Array(64 << 20);
        for (let i = 0; i < big.length; i += 4096) big[i] = i & 0xff;
        fs.writeFile('/big', big, { mode: 0o644 });
      }
      await kernel.mount('/x', fs, { readOnly: true });
      bin = '/x/busybox ';
      result.busyboxBytes = (busybox.stdout as Uint8Array).length;
      if (process.env.READER === '1') {
        const reader = await kernel.spawn(
          '/x/busybox',
          ['sh', '-c', 'while :; do /x/busybox cat /x/big > /dev/null; done'],
          { pty: false, user: 'root' },
        );
        void reader.stdout.cancel();
        void reader.stderr.cancel();
      }
    }
    const hold = await kernel.spawn(bin === '/bin/' ? '/bin/awk' : '/x/busybox', bin === '/bin/' ? [HOLD] : ['awk', HOLD], {
      pty: false,
      user: 'root',
    });
    void hold.stdout.cancel();
    void hold.stderr.cancel();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    t0 = Date.now();
    const polls: { issued: number; settled?: number; how?: string }[] = [];
    let polling = true;
    const pollLoop = (async () => {
      while (polling) {
        const poll: { issued: number; settled?: number; how?: string } = { issued: at() };
        polls.push(poll);
        await (bin === '/bin/'
          ? kernel.exec('/bin/true', [], { user: 'root' })
          : kernel.exec('/x/busybox', ['true'], { user: 'root' })
        ).then(
          () => (poll.how = 'ok'),
          (error: Error & { code?: string }) => (poll.how = error.code ?? error.message.slice(0, 60)),
        );
        poll.settled = at();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();
    const at_ = /^sysrq-at:(\d+)$/.exec(process.env.TRIGGER ?? '');
    if (at_) {
      setTimeout(() => kernel.write('echo f > /proc/sysrq-trigger\n'), Number(at_[1]));
    }
    const grow = await (bin === '/bin/'
      ? kernel.spawn('/bin/awk', [GROW], { pty: false, user: 'root' })
      : kernel.spawn('/x/busybox', ['awk', GROW], { pty: false, user: 'root' }));
    void grow.stdout.cancel();
    void grow.stderr.cancel();
    const ends = await within(Promise.all([hold.ended, grow.ended]), 120_000);
    result.ends = ends === 'timeout' ? 'timeout' : ends.map((e) => JSON.stringify(e));
    result.endedAt = at();
    polling = false;
    await within(pollLoop, 30_000);
    const unsettled = polls.filter((p) => p.settled === undefined);
    result.polls = polls.length;
    result.lost = unsettled.length > 0;
    if (unsettled.length) result.lostIssuedAt = unsettled.map((p) => p.issued);
    result.failedPolls = polls.filter((p) => p.how && p.how !== 'ok').map((p) => `${p.issued}:${p.how}`);
    result.echo = await within(
      kernel.exec('/bin/echo', ['ok'], { user: 'root' }).then(
        (r: { stdout: string }) => r.stdout.trim(),
        (error: Error) => `error: ${error.message.slice(0, 70)}`,
      ),
      35_000,
    );
    result.connect = await within(
      kernel.connect(9, { timeout: 10_000 }).then(
        (s: { close(): void }) => {
          s.close();
          return 'connected';
        },
        (error: Error & { code?: string }) => error.code ?? error.message.slice(0, 60),
      ),
      15_000,
    );
    result.console = lines;
  } catch (error) {
    result.error = (error as Error).message.slice(0, 200);
  }
  process.stdout.write(`${JSON.stringify({ result })}\n`);
  await within(kernel.stop().catch(() => {}), 5000);
  if (process.env.PROGRAMS === 'disk') (await import('node:fs')).rmSync(disk, { force: true });
  process.exit(0);
}
