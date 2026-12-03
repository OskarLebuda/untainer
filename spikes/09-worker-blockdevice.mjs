// Spike: is a custom BlockDevice accepted with worker: true?
import { createKernel, fetchDistro, BaseDisk } from 'unkernel'
const base = { size: 1 << 20, identity: 'spike:zero', read: (off, len) => new Uint8Array(len) }
try {
  const vm = await createKernel({ distro: await fetchDistro('alpine'), worker: true, disks: [new BaseDisk(base)], log: () => {} })
  const r = await vm.exec('sh', ['-c', 'ls /sys/block'])
  console.log('accepted:', r.stdout.trim())
  await vm.stop()
} catch (e) { console.log('rejected:', e.constructor.name, e.code ?? '', e.message) }
