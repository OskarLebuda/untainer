// What the VM in a worker costs at start, on Node: the hello image (cached) from createRuntime()
// to the first answer of its server, with the VM on the main thread (inline) and in a worker
// thread, each run in a fresh process, alternating. Also how long createRuntime() alone takes,
// and the main thread's longest stall meanwhile (a 10 ms interval, late).
//   node spikes/35-worker-start/measure.ts [runs]
import { spawnSync } from 'node:child_process';

const runs = Number(process.argv[2] ?? 10);

if (process.argv[2] === '--child') {
  const { createRuntime } = await import('../../packages/untainer/src/node.ts');
  const { helloImage } = await import('../../packages/untainer/test/support/images.ts');
  const worker = process.argv[3] === 'worker';
  const image = await helloImage();
  let stall = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const now = performance.now();
    stall = Math.max(stall, now - last - 10);
    last = now;
  }, 10);
  const t0 = performance.now();
  const rt = await createRuntime({ images: [image], worker });
  const booted = performance.now();
  const web = await rt.run('hello');
  await web.ready();
  const text = await (await web.fetch('/')).text();
  const answered = performance.now();
  clearInterval(beat);
  await rt.shutdown({ timeout: 1000 });
  console.log(
    JSON.stringify({
      mode: worker ? 'worker' : 'inline',
      createMs: Math.round(booted - t0),
      firstAnswerMs: Math.round(answered - t0),
      maxStallMs: Math.round(stall),
      ok: text === 'hello from untainer\n',
    }),
  );
  process.exit(0);
}

for (let run = 1; run <= runs; run++) {
  for (const mode of ['inline', 'worker']) {
    const r = spawnSync(process.execPath, [import.meta.filename, '--child', mode], {
      encoding: 'utf8',
    });
    const line = r.stdout.trim().split('\n').at(-1);
    console.log(line ? JSON.stringify({ run, ...JSON.parse(line) }) : JSON.stringify({ run, mode, error: r.stderr.slice(-300) }));
  }
}
