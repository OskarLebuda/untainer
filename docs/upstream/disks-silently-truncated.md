# Draft issue: disks beyond the 16th are dropped without an error

Status: draft, not sent. Target: pithings/unkernel.

## What happens

`createKernel({ distro, disks })` with 30 entries in `disks` boots without an error or a log
line, but the guest only sees `/dev/wda` to `/dev/wdp` (16 devices, the distro image being
`wda`). The other 15 disks are silently missing.

## Reproduce

unkernel `0.3.0-261202-b033dc7`, Node 26.14.0, macOS arm64.

```js
import { createKernel, fetchDistro, openDisk } from 'unkernel'
const disks = []
for (let i = 0; i < 30; i++) disks.push(await openDisk('small.erofs', { readOnly: true }))
const vm = await createKernel({ distro: await fetchDistro('alpine'), disks })
console.log((await vm.exec('sh', ['-c', 'ls /sys/block | wc -l'])).stdout) // 16
```

## Expected

Either `createKernel()` rejects with a `BootError` naming the limit, or a log line says which
disks were left out (as `skippedDisks` does for optional disk specs in worker mode). The limit
itself (16 including the distro) would also be worth a line in the README section "Add disks".

## Why it matters

A program that attaches many read-only disks (for example one per image layer) hits the cap
silently, and the failure shows up much later as a confusing "No such device" in the guest.
