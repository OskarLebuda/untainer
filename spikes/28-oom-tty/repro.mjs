// Spike: after the guest runs out of memory twice (two processes killed), does exec() still
// reach the guest's terminal server? A VM of 256 MiB; one awk holds 192 MiB, a second grows 1 MiB
// at a time until it is killed too, while exec() runs `true` every 50 ms (as a host that polls the
// guest does); then `echo ok` through exec(), given 30 s.
//   node spikes/28-oom-tty/repro.mjs [runs]
// Prints one line per run, and the console after the last kill for a run that hangs.
import { createKernel } from 'unkernel'

const runs = Number(process.argv[2] ?? 20)
const HOLD = 'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }'
const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }'
// a process's output must be read, or it blocks (and its end is not reported)
const drain = (p) => {
  for (const stream of [p.stdout, p.stderr]) void stream.pipeTo(new WritableStream()).catch(() => {})
  void p.stdin.close().catch(() => {})
  return p
}
const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((resolve) => setTimeout(resolve, ms, 'timeout'))])
let hangs = 0
for (let run = 1; run <= runs; run++) {
  const vm = await createKernel({ memoryMiB: 256, log: () => {} })
  const reader = vm.output.getReader()
  let consoleText = ''
  const decoder = new TextDecoder()
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      consoleText += decoder.decode(value, { stream: true })
    }
  })().catch(() => {})
  const started = performance.now()
  const victim = drain(await vm.spawn('/bin/awk', [HOLD], { pty: false, user: 'root' }))
  await new Promise((r) => setTimeout(r, 3000))
  const hog = drain(await vm.spawn('/bin/awk', [GROW], { pty: false, user: 'root' }))
  let polling = true
  const poll = (async () => {
    while (polling) {
      await withTimeout(vm.exec('/bin/true', [], { user: 'root' }).catch(() => {}), 5_000)
      await new Promise((r) => setTimeout(r, 50))
    }
  })()
  const ends = await withTimeout(Promise.all([victim.ended, hog.ended]), 60_000)
  polling = false
  await poll
  const ok = await withTimeout(
    vm.exec('/bin/echo', ['ok'], { user: 'root' }).then((r) => r.stdout.trim(), (e) => `error: ${e.message}`),
    30_000,
  )
  const kills = consoleText.match(/(\S+) invoked oom-killer|Killed process \d+ \(\w+\)/g) ?? []
  const line = { run, ends: ends === 'timeout' ? 'timeout' : ends.map((e) => `${e.type}:${e.signal ?? e.code}`), exec: ok, ms: Math.round(performance.now() - started), kills }
  console.log(JSON.stringify(line))
  if (ok !== 'ok') {
    hangs++
    console.log(consoleText.split('\n').filter((l) => /oom|Killed|Power/.test(l)).slice(-12).join('\n'))
  }
  await withTimeout(vm.stop(), 10_000)
}
console.log(`exec hung or failed after the kills in ${hangs} of ${runs} runs`)
