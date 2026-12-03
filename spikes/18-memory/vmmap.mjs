// Group the regions of `vmmap -w PID` (macOS) by what they hold, with their resident, dirty and
// swapped (compressed) sizes in MiB. Large anonymous regions are listed one by one: the guest's
// memory is the region whose virtual size matches the reservation of a wasm memory.
const units = { K: 1 / 1024, M: 1, G: 1024 };
const mib = (v) => (v ? Number.parseFloat(v) * units[v.at(-1)] : 0);

export function regions(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    // REGION TYPE   START-END   [ VSIZE  RSDNT  DIRTY   SWAP] PRT/MAX SHRMOD PURGE   REGION DETAIL
    const m = /^(.+?)\s+([0-9a-f]+)-([0-9a-f]+)\s+\[\s*([\d.]+[KMG])\s+([\d.]+[KMG])\s+([\d.]+[KMG])\s+([\d.]+[KMG])\]\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    rows.push({ type: m[1].trim(), vsize: mib(m[4]), resident: mib(m[5]), dirty: mib(m[6]), swap: mib(m[7]), detail: m[10].trim() });
  }
  const byType = {};
  for (const r of rows) {
    const t = (byType[r.type] ??= { resident: 0, dirty: 0, swap: 0, vsize: 0, n: 0 });
    t.resident += r.resident;
    t.dirty += r.dirty;
    t.swap += r.swap;
    t.vsize += r.vsize;
    t.n++;
  }
  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v) : v]));
  const top = Object.entries(byType)
    .map(([type, v]) => ({ type, ...round(v) }))
    .filter((r) => r.resident + r.swap >= 5)
    .sort((a, b) => b.resident + b.swap - a.resident - a.swap);
  const big = rows
    .filter((r) => r.vsize >= 256)
    .map(round)
    .sort((a, b) => b.vsize - a.vsize)
    .slice(0, 8);
  const total = rows.reduce((n, r) => ({ resident: n.resident + r.resident, dirty: n.dirty + r.dirty, swap: n.swap + r.swap }), { resident: 0, dirty: 0, swap: 0 });
  return { total: round(total), byType: top, largeRegions: big };
}
