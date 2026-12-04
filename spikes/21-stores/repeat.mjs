// Run browser.mjs N times with the same arguments and print, per run, the time to ready, the
// requests and bytes under /dist/, and how many size lookups were still pending when the bytes
// were read (see httpSizesPending in browser.mjs).
//   LATENCY_MS=40 node spikes/21-stores/repeat.mjs 20 which=postgres suffix=-laid
import { execFileSync } from 'node:child_process';

const [n = '20', ...args] = process.argv.slice(2);
for (let i = 1; i <= Number(n); i++) {
  let line;
  try {
    const out = execFileSync('node', ['spikes/21-stores/browser.mjs', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1 << 26,
      timeout: 900_000,
    });
    const result = JSON.parse(out.trim().split('\n').at(-1));
    const host = result.phases.at(-1).host;
    line = JSON.stringify({ ready: result.starts[0], requests: host.httpRequests, MB: host.httpMB, pending: host.httpSizesPending, serverRequests: host.serverRequests, serverMB: host.serverMB, zero: host.httpZero });
  } catch (error) {
    // a run that fails leaves its error: the message and the end of what it printed
    const tail = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim().split('\n').slice(-5).join(' | ');
    line = `failed: ${error.message.split('\n')[0]} | ${tail}`;
  }
  console.log(`run ${i}: ${line}`);
}
