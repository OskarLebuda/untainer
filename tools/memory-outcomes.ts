// The counts the SIGKILL memory test keeps (test/memory.vm.test.ts): how often the guest's
// connection was lost after memory ran out, by platform and VM mode, on this machine. Printed at
// the end of `pnpm test:vm`.
//   node tools/memory-outcomes.ts
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const file = join(
  process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
  'untainer',
  'test-outcomes',
  'memory-sigkill.jsonl',
);
let text = '';
try {
  text = readFileSync(file, 'utf8');
} catch {
  console.log(`memory outcomes: none yet (${file})`);
  process.exit(0);
}
const counts = new Map<string, { runs: number; lost: number; last: string }>();
for (const line of text.trim().split('\n')) {
  const { mode, outcome } = JSON.parse(line) as { mode: string; outcome: string };
  const c = counts.get(mode) ?? { runs: 0, lost: 0, last: '' };
  c.runs++;
  if (outcome === 'lost connection') c.lost++;
  c.last = outcome;
  counts.set(mode, c);
}
for (const [mode, c] of counts) {
  console.log(
    `memory outcomes (${mode}): the SIGKILL test lost the guest's connection in ${c.lost} of ` +
      `${c.runs} runs; the last one: ${c.last}`,
  );
}
