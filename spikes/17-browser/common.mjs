// Shared by the Node runner (node.mjs) and the page (page.html): no Node APIs here.
//
// What it measures, on the real runtime (packages/untainer/dist):
// - the cost of one 9p read request: a file served from memory by an Fs on the runtime's thread,
//   read in the guest with O_DIRECT (each read() one request), timed from the host around the
//   guest command, minus the same command with no reads;
// - starting postgres and node from their micro-images: time to ready, the layer read requests
//   (count, sizes, time spent in the handler), guest memory, and what the chunks cost on the
//   host (fetch, zstd, sha256), each stage timed on its own afterwards.

/**
 * An image directory served over HTTP or read from disk, as the runtime's Image, with every
 * layer read and chunk counted.
 */
export async function loadImage(untainer, base, { fetchBytes, decompress }) {
  const text = async (path) => new TextDecoder().decode(await fetchBytes(`${base}/${path}`));
  const manifest = untainer.parseManifest(JSON.parse(await text('manifest.json')));
  const stats = { reads: 0, readBytes: 0, readMs: 0, sizes: {}, chunks: new Set() };
  const layers = await Promise.all(
    manifest.layers.map(async (layer) => {
      const index = JSON.parse(await text(`layers/${layer.digest.slice(7)}.json`));
      const inner = untainer.chunkedLayer({
        layer,
        index,
        source: {
          fetchChunk: (_l, hash) => {
            stats.chunks.add(hash);
            return fetchBytes(`${base}/chunks/${hash.slice(0, 2)}/${hash}.zst`);
          },
        },
        decompress,
      });
      return {
        size: inner.size,
        async read(offset, length) {
          const t = performance.now();
          const b = await inner.read(offset, length);
          stats.readMs += performance.now() - t;
          stats.reads++;
          stats.readBytes += b.length;
          const bucket = length <= 4096 ? '<=4K' : length <= 65536 ? '<=64K' : '>64K';
          stats.sizes[bucket] = (stats.sizes[bucket] ?? 0) + 1;
          return b;
        },
      };
    }),
  );
  return { image: { manifest, layers }, stats };
}

/**
 * Time one 9p read request of a few sizes: O_DIRECT reads of a file served from memory.
 */
export async function requestCost(rt, { count = 400 } = {}) {
  const size = 64 * 1024 * 1024;
  const bytes = new Uint8Array(size);
  const fs = {
    getattr: (p) =>
      p === '/' ? { type: 'dir', mode: 0o755 } : { type: 'file', mode: 0o444, size, uid: 0, gid: 0 },
    readdir: () => [{ name: 'f', type: 'file' }],
    open: () => ({ read: (o, n) => bytes.subarray(o, o + n) }),
  };
  await rt.vm.mount('/run/bench', fs, { readOnly: true });
  const sh = (s) => rt.vm.exec('/bin/sh', ['-c', s], { user: 'root' });
  const time = async (s) => {
    const t = performance.now();
    const r = await sh(s);
    if (r.exitCode !== 0) throw new Error(r.stderr);
    return performance.now() - t;
  };
  const out = {};
  for (const bs of [4096, 65536, 131072]) {
    const n = Math.min(count, Math.floor(size / bs));
    const dd = (c) => `dd if=/run/bench/f of=/dev/null bs=${bs} count=${c} iflag=direct 2>/dev/null`;
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push((await time(dd(n))) - (await time(dd(0))));
    runs.sort((a, b) => a - b);
    out[`${bs / 1024}K`] = { usPerRequest: Math.round((runs[1] * 1000) / n), requests: n };
  }
  return out;
}

/**
 * Guest memory from /proc/meminfo, in MiB.
 */
export async function meminfo(rt) {
  const r = await rt.vm.exec('/bin/cat', ['/proc/meminfo'], { user: 'root' });
  const m = Object.fromEntries(
    r.stdout
      .trim()
      .split('\n')
      .map((l) => l.split(/:\s+/))
      .map(([k, v]) => [k, Math.round(Number.parseInt(v) / 1024)]),
  );
  return { usedMiB: m.MemTotal - m.MemFree, cachedMiB: m.Cached, availableMiB: m.MemAvailable };
}

/**
 * Start postgres, then node, wait for each to be ready, do a little work in both.
 */
export async function startBoth(rt, images) {
  const result = {};
  let t = performance.now();
  const db = await rt.run(images.postgres.image, { env: { POSTGRES_PASSWORD: 'dev' } });
  await db.ready({ timeout: 300_000 });
  result.postgresReadyMs = Math.round(performance.now() - t);
  t = performance.now();
  const app = await rt.run(images.node.image, {
    cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"],
    probe: 'http:3000/',
  });
  await app.ready({ timeout: 300_000 });
  result.nodeReadyMs = Math.round(performance.now() - t);
  // through nsenter rather than exec(), so that the no-direct-I/O variant's helper wrapper,
  // which only exists outside the container, is not needed inside it
  const q = await rt.vm.exec('/bin/sh', ['-c',
    `P=$(pgrep -o postgres); nsenter -t $P -m -p -- /usr/local/bin/gosu postgres /usr/local/bin/psql -qtAc "create table t as select g, md5(g::text) from generate_series(1,20000) g; select count(*) from t"`,
  ], { user: 'root' });
  result.query = (q.stdout + q.stderr).trim();
  for (let i = 0; i < 20; i++) await (await app.fetch('/', { port: 3000 })).text();
  return result;
}

/**
 * What the chunks a start touched cost on the host, stage by stage, measured again one chunk
 * at a time: fetch, zstd, sha256.
 */
export async function chunkCosts(base, hashes, { fetchBytes, decompress }) {
  const ms = { fetch: 0, zstd: 0, sha256: 0 };
  let compressed = 0;
  let raw = 0;
  for (const hash of hashes) {
    let t = performance.now();
    const z = await fetchBytes(`${base}/chunks/${hash.slice(0, 2)}/${hash}.zst`);
    ms.fetch += performance.now() - t;
    t = performance.now();
    const d = await decompress(z);
    ms.zstd += performance.now() - t;
    t = performance.now();
    await crypto.subtle.digest('SHA-256', d);
    ms.sha256 += performance.now() - t;
    compressed += z.length;
    raw += d.length;
  }
  return {
    chunks: hashes.length,
    compressedMB: +(compressed / 1e6).toFixed(1),
    rawMB: +(raw / 1e6).toFixed(1),
    ms: Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(v)])),
  };
}

/**
 * The whole run: boot, request cost, both apps, memory, chunk costs.
 */
export async function run(untainer, io, { worker, bases, dio = true, ra, memoryMiB = 1024 }) {
  const t = performance.now();
  const rt = await untainer.createRuntime({ worker, memoryMiB });
  const bootMs = Math.round(performance.now() - t);
  const hostMemoryAtBoot = io.hostMemory ? await io.hostMemory() : undefined;
  const sh = async (s) => {
    const r = await rt.vm.exec('/bin/sh', ['-c', s], { user: 'root' });
    return (r.stdout + r.stderr).trim();
  };
  if (!dio || ra) {
    // a wrapper around the guest's copy of unc-helper: without direct I/O, BusyBox mount -o loop
    // replaces unc-helper loop; with ra, the new loop device gets that read-ahead right after the
    // mount (the loop devices exist only once used, so it cannot be set before)
    const loop = dio
      ? `/run/unc/unc-helper.real "$@" || exit $?; for d in /sys/block/loop*; do echo ${ra} > $d/queue/read_ahead_kb; done; exit 0`
      : `exec /bin/mount -t erofs -o ro,loop "$2" "$3"`;
    await sh(`set -e; U=/run/unc; mv $U/unc-helper $U/unc-helper.real
cat > $U/unc-helper <<'SH'
#!/bin/sh
if [ "$1" = loop ]; then ${loop}; fi
exec /run/unc/unc-helper.real "$@"
SH
chmod 755 $U/unc-helper`);
  }
    const kernel = rt.vm.constructor.name;
  const transport = rt.vm.transport;
  const requests = await requestCost(rt);
  const memBefore = await meminfo(rt);
  const images = {
    postgres: await loadImage(untainer, bases.postgres, io),
    node: await loadImage(untainer, bases.node, io),
  };
  const apps = await startBoth(rt, images);
  const memAfter = await meminfo(rt);
  const hostMemory = io.hostMemory ? await io.hostMemory() : undefined;
  const loopState = await sh('for d in $(losetup -a 2>/dev/null | cut -d: -f1); do n=${d##*/}; echo $n dio=$(cat /sys/block/$n/loop/dio) ra=$(cat /sys/block/$n/queue/read_ahead_kb); done');
  const layerReads = Object.fromEntries(
    Object.entries(images).map(([k, { stats }]) => [
      k,
      {
        reads: stats.reads,
        avgKB: Math.round(stats.readBytes / stats.reads / 1024),
        sizes: stats.sizes,
        handlerMs: Math.round(stats.readMs),
        chunks: stats.chunks.size,
      },
    ]),
  );
  await rt.shutdown({ timeout: 1000 });
  const chunks = {};
  for (const [k, { stats }] of Object.entries(images)) {
    chunks[k] = await chunkCosts(bases[k], [...stats.chunks], io);
  }
  return { worker, dio, ra, memoryMiB, loopState, hostMemoryAtBoot, hostMemory, kernel, transport, bootMs, requests, memBefore, apps, memAfter, layerReads, chunks };
}
