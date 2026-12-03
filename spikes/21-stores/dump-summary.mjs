// The memory breakdown of a run of browser.mjs with dump (and fill): per phase, the footprint
// beside the allocators of Chrome's memory dump, the guest and the JIT counters.
import { readFileSync } from 'node:fs';
for (const f of process.argv.slice(2)) {
  const j = JSON.parse(readFileSync(f, 'utf8').split('\n').find((l) => l.startsWith('{')));
  console.log(`${f.split('/').pop()}: memoryMiB ${j.memoryMiB}, jit ${j.jit}, fill ${JSON.stringify(j.fill)}`);
  for (const p of j.phases) {
    const d = p.host.dump?.detail ?? {};
    const pa = d['partition_alloc'] ?? 0;
    console.log(`  ${p.phase.padEnd(16)} footprint ${p.host.footprintMiB} | guest used ${p.guest.usedMiB} cache ${p.guest.cachedMiB} free ${p.guest.freeMiB} | jit ${p.jitMiB} MiB modules | v8 ${d.v8 ?? 0} pa ${pa} (array_buffer ${d['partition_alloc/partitions/array_buffer'] ?? 0}, buffer ${d['partition_alloc/partitions/buffer'] ?? 0}) malloc ${d.malloc ?? 0} blink_gc ${p.host.dump?.top?.blink_gc ?? 0} shm ${d.shared_memory ?? 0} | js ${p.host.jsMiB}`);
  }
}
