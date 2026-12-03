// Decoders and the measured loop, shared by the page's thread and the worker.
import { decompress as fzstd } from '/spikes/node_modules/fzstd/esm/index.mjs';
import { ZSTDDecoder } from '/spikes/node_modules/zstddec/dist/zstddec.mjs';

const NATIVE = ['gzip', 'deflate', 'deflate-raw', 'br', 'brotli', 'zstd'];

/** The formats this browser's DecompressionStream accepts, detected, not assumed. */
export function nativeFormats() {
  return NATIVE.filter((f) => {
    try {
      new DecompressionStream(f);
      return true;
    } catch {
      return false;
    }
  });
}

/** A decoder by name: fzstd, zstddec (WebAssembly), or native:<format>. */
export async function decoder(name) {
  if (name === 'fzstd') return (b) => fzstd(b);
  if (name === 'zstddec') {
    const d = new ZSTDDecoder();
    await d.init();
    return (b, size) => d.decode(b, size);
  }
  const format = name.slice('native:'.length);
  return async (b) =>
    new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream(format))).arrayBuffer());
}

/** The file format a decoder reads. */
export const formatOf = (name, level19) =>
  name.startsWith('native:') ? (name === 'native:zstd' ? (level19 ? 'zstd19' : 'zstd') : name.slice(7) === 'brotli' ? 'br' : name.slice(7)) : level19 ? 'zstd19' : 'zstd';

/**
 * Fetch and decode every chunk one after another, as the reads of a start ask for them, and
 * hash each result as the runtime does. Times each stage.
 */
export async function runSet({ name, level19, touched }, deliver) {
  const decode = await decoder(name);
  const format = formatOf(name, level19);
  const ms = { fetch: 0, decode: 0, sha256: 0, maxDecode: 0 };
  let bytes = 0;
  const t0 = performance.now();
  for (const c of touched) {
    let t = performance.now();
    const res = await fetch(`/spikes/out/decoders/${format}/${c.hash}`);
    const b = new Uint8Array(await res.arrayBuffer());
    ms.fetch += performance.now() - t;
    bytes += b.length;
    t = performance.now();
    const d = await decode(b, c.size);
    const dt = performance.now() - t;
    ms.decode += dt;
    ms.maxDecode = Math.max(ms.maxDecode, dt);
    if (d.length !== c.size) throw new Error(`${name}: ${c.hash} decoded to ${d.length} bytes`);
    t = performance.now();
    await crypto.subtle.digest('SHA-256', d);
    ms.sha256 += performance.now() - t;
    deliver?.(d);
  }
  const total = performance.now() - t0;
  return {
    name,
    format,
    MB: +(bytes / 1e6).toFixed(1),
    ms: { total: Math.round(total), ...Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, +v.toFixed(1)])) },
  };
}

/** The persistent store question: read the chunks back from OPFS stored raw, or compressed and decoded. */
export async function opfs({ touched }) {
  const root = await navigator.storage.getDirectory();
  const dirs = { raw: await root.getDirectoryHandle('raw', { create: true }), zstd: await root.getDirectoryHandle('zstd', { create: true }) };
  const decode = await decoder('zstddec');
  const fzstdDecode = await decoder('fzstd');
  const size = { raw: 0, zstd: 0 };
  for (const c of touched) {
    const z = new Uint8Array(await (await fetch(`/spikes/out/decoders/zstd/${c.hash}`)).arrayBuffer());
    const raw = decode(z, c.size);
    for (const [kind, data] of [['raw', raw], ['zstd', z]]) {
      const h = await (await dirs[kind].getFileHandle(c.hash, { create: true })).createSyncAccessHandle();
      h.truncate(0);
      h.write(data, { at: 0 });
      h.flush();
      h.close();
      size[kind] += data.length;
    }
  }
  const read = async (kind, dec) => {
    const t0 = performance.now();
    let readMs = 0;
    for (const c of touched) {
      let t = performance.now();
      const h = await (await dirs[kind].getFileHandle(c.hash)).createSyncAccessHandle();
      const buf = new Uint8Array(h.getSize());
      h.read(buf, { at: 0 });
      h.close();
      readMs += performance.now() - t;
      const d = dec ? dec(buf, c.size) : buf;
      if (d.length !== c.size) throw new Error('bad size');
    }
    return { totalMs: Math.round(performance.now() - t0), readMs: Math.round(readMs) };
  };
  const result = {
    MB: { raw: +(size.raw / 1e6).toFixed(1), zstd: +(size.zstd / 1e6).toFixed(1) },
    raw: await read('raw'),
    zstdWithZstddec: await read('zstd', decode),
    zstdWithFzstd: await read('zstd', fzstdDecode),
  };
  await root.removeEntry('raw', { recursive: true });
  await root.removeEntry('zstd', { recursive: true });
  return result;
}
