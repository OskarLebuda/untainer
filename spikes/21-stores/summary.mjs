// Print the result lines of browser.mjs as a table.
import { readFileSync } from 'node:fs';
for (const f of process.argv.slice(2)) {
  const line = readFileSync(f, 'utf8').split('\n').find((l) => l.startsWith('{'));
  if (!line) { console.log(f, 'no result'); continue; }
  const j = JSON.parse(line);
  console.log(`${f.split('/').pop()}: cache ${j.cacheMiB} MiB, chunks ${j.suffix || '-256k'}, starts ${JSON.stringify(j.starts)}${j.readAllMs ? `, read all ${j.readAllMs} ms` : ''}`);
  for (const p of j.phases) console.log(`  ${p.phase.padEnd(16)} footprint ${p.host.footprintMiB} rss ${p.host.rssMiB} js ${p.host.jsMiB} | guest ${p.guest.usedMiB}/${p.guest.cachedMiB} jit ${p.jitMiB} | http ${p.host.httpRequests} req ${p.host.httpMB} MB | decoded ${p.cache.decoded} in ${p.cache.decodeMs} ms, alloc ${p.cache.allocated}, hits ${p.cache.hits}, source ${p.cache.sourceChunks}/${p.cache.sourceMB} MB, boot ${p.cache.bootChunks ?? 0}, store ${p.cache.storeChunks}/${p.cache.storeMB} MB`);
}
