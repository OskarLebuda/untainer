// MemAvailable before and after vm.min_free_kbytes 4096, at 256 MiB and 1 GiB.
//   cd spikes && node 29-oom-hang/memavailable.mjs
import { createKernel } from 'unkernel'
for (const mib of [256, 1024]) {
  const vm = await createKernel({ memoryMiB: mib, log: () => {} })
  const r = await vm.exec('/bin/sh', ['-c', 'cat /proc/sys/vm/min_free_kbytes; grep MemAvailable /proc/meminfo; echo 4096 > /proc/sys/vm/min_free_kbytes; grep MemAvailable /proc/meminfo'], { user: 'root' })
  console.log(mib, r.stdout.replace(/\s+/g, ' '))
  await vm.stop()
}
