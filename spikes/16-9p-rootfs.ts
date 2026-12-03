// Spike: the root file system served as a tree of files over 9p (a custom Fs, as the overlay's
// lowerdir) against the current way (an erofs image as one file on 9p, through a direct-I/O loop
// device). Same runtime, same images, same containers; only the layer mount differs.
//
//   node spikes/16-9p-rootfs.ts <erofs|erofs-mem|tree> <node|postgres>
//
// erofs: the image's chunks read from disk, zstd and hashes as in production. erofs-mem: the
// whole erofs file decompressed into memory first, so that the host serves raw bytes as it does
// for the tree; this one isolates the mount method.
//
// Needs dist/node-24-alpine and dist/postgres-17-alpine (`untainer build ...`), and the layer
// tars in the cache (any build of the image leaves them there).
//
// The runtime is used as is. To mount a layer differently in variant "tree", the copy of
// unc-helper in the guest is replaced, in both variants, by a small sh wrapper: for `loop` it
// bind-mounts the tree when one is served for that layer, everything else goes to the real helper.
import { createReadStream } from 'node:fs';
import { defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { parseReference } from '../packages/untainer/src/build/reference.ts';
import { RegistryClient } from '../packages/untainer/src/build/registry.ts';
import { readTar } from '../packages/untainer/src/build/tar.ts';
import { createRuntime, loadImage } from '../packages/untainer/src/node.ts';
import type { Image } from '../packages/untainer/src/types/image.ts';
import type { TarEntry } from '../packages/untainer/src/types/tar.ts';

type Node = {
  type: TarEntry['type'];
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  data: Uint8Array;
  link: string;
  xattrs: string[];
  ino: number;
  nlink: number;
  children?: Map<string, Node>;
};

const [variant, which] = process.argv.slice(2) as ['erofs' | 'erofs-mem' | 'tree', 'node' | 'postgres'];
const IMAGES = {
  node: {
    ref: 'node:24-alpine',
    dir: 'dist/node-24-alpine',
    run: {
      cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"],
      probe: 'http:3000/',
    },
  },
  postgres: {
    ref: 'postgres:17-alpine',
    dir: 'dist/postgres-17-alpine',
    run: { env: { POSTGRES_PASSWORD: 'dev' }, probe: 'tcp:5432' },
  },
};
const spec = IMAGES[which];
const image = await loadImage(spec.dir);
const hex = image.manifest.layers[0]!.digest.slice('sha256:'.length);

// --- the layer source of variant "erofs", counted ---
const counts = { getattr: 0, readdir: 0, open: 0, read: 0, readlink: 0, bytes: 0 };
const reset = () => Object.keys(counts).forEach((k) => (counts[k as keyof typeof counts] = 0));
const raw =
  variant === 'erofs-mem'
    ? await Promise.all(image.layers.map((l) => l.read(0, l.size).then((b) => b.slice())))
    : undefined;
const counted: Image = {
  manifest: image.manifest,
  layers: image.layers.map((l, i) => ({
    size: l.size,
    read: async (o, n) => {
      const b = raw ? raw[i]!.subarray(o, o + n) : await l.read(o, n);
      counts.read++;
      counts.bytes += b.length;
      return b;
    },
  })),
};

// --- the tree of variant "tree": the image's layers applied in order, from the cached tars ---
async function tree(): Promise<{ root: Node; stats: Record<string, number> }> {
  const cacheDir = defaultCacheDir();
  const reference = parseReference(spec.ref);
  const registry = new RegistryClient({ cacheDir });
  const resolved = await registry.resolve(reference);
  let ino = 1;
  const dir = (): Node => ({
    type: 'dir',
    mode: 0o755,
    uid: 0,
    gid: 0,
    mtime: 0,
    data: new Uint8Array(0),
    link: '',
    xattrs: [],
    ino: ino++,
    nlink: 1,
    children: new Map(),
  });
  const root = dir();
  const stats = { files: 0, hardlinks: 0, special: 0, xattrs: 0, setuid: 0 };
  const parts = (p: string) => p.split('/').filter((s) => s && s !== '.');
  const walk = (names: string[], create: boolean): Node | undefined => {
    let n = root;
    for (const name of names) {
      let c = n.children?.get(name);
      if (!c) {
        if (!create || !n.children) return undefined;
        c = dir();
        n.children.set(name, c);
      }
      n = c;
    }
    return n;
  };
  for (const [i, layer] of resolved.layers.entries()) {
    const path = await registry.layerTar(reference, layer, resolved.config.rootfs.diff_ids[i]!);
    const entries: TarEntry[] = [];
    for await (const e of readTar(createReadStream(path), { data: true })) entries.push(e);
    for (const e of entries) {
      const p = parts(e.name);
      if (p.at(-1) === '.wh..wh..opq') walk(p.slice(0, -1), true)!.children!.clear();
    }
    for (const e of entries) {
      const p = parts(e.name);
      const base = p.at(-1);
      if (base === '.wh..wh..opq') continue;
      if (p.length === 0) {
        Object.assign(root, { mode: e.mode, uid: e.uid, gid: e.gid, mtime: e.mtime });
        continue;
      }
      const parent = walk(p.slice(0, -1), true)!;
      if (base!.startsWith('.wh.')) {
        parent.children!.delete(base!.slice(4));
        continue;
      }
      if (e.type === 'hardlink') {
        const target = walk(parts(e.linkname), false)!;
        target.nlink++;
        parent.children!.set(base!, target);
        continue;
      }
      const old = parent.children!.get(base!);
      if (old?.type === 'dir' && e.type === 'dir') {
        Object.assign(old, { mode: e.mode, uid: e.uid, gid: e.gid, mtime: e.mtime });
        continue;
      }
      const node: Node = {
        type: e.type,
        mode: e.mode,
        uid: e.uid,
        gid: e.gid,
        mtime: e.mtime,
        data: e.data,
        link: e.linkname,
        xattrs: Object.keys(e.xattrs),
        ino: ino++,
        nlink: 1,
        ...(e.type === 'dir' ? { children: new Map() } : {}),
      };
      parent.children!.set(base!, node);
    }
  }
  const seen = new Set<Node>();
  const count = (n: Node) => {
    if (seen.has(n)) return;
    seen.add(n);
    if (n.type === 'file') stats.files++;
    if (n.nlink > 1) stats.hardlinks++;
    if (!['file', 'dir', 'symlink'].includes(n.type)) stats.special++;
    if (n.xattrs.length) stats.xattrs++;
    if (n.mode & 0o6000) stats.setuid++;
    for (const c of n.children?.values() ?? []) count(c);
  };
  count(root);
  return { root, stats };
}

const vm0 = performance.now();
const rt = await createRuntime({ memoryMiB: 1024 });
const vm = rt.vm;
const sh = async (script: string) => {
  const r = await vm.exec('/bin/sh', ['-c', script], { user: 'root' });
  return (r.stdout + r.stderr).trim();
};
await sh(`set -e; U=/run/unc; mv $U/unc-helper $U/unc-helper.real
cat > $U/unc-helper <<'SH'
#!/bin/sh
if [ "$1" = loop ] && [ -d "/run/unc/tree/\${3##*/}" ]; then
  exec /bin/mount --bind "/run/unc/tree/\${3##*/}" "$3"
fi
exec /run/unc/unc-helper.real "$@"
SH
chmod 755 $U/unc-helper`);
const bootMs = Math.round(performance.now() - vm0);

let run: Image = counted;
let treeStats: Record<string, number> | undefined;
if (variant === 'tree') {
  const built = await tree();
  treeStats = built.stats;
  const at = (path: string): Node => {
    let n = built.root;
    for (const name of path.split('/').filter(Boolean)) {
      const c = n.children?.get(name);
      if (!c) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      n = c;
    }
    return n;
  };
  const kind = (n: Node) => (n.type === 'dir' || n.type === 'symlink' ? n.type : 'file');
  const fs = {
    getattr: (p: string) => {
      counts.getattr++;
      const n = at(p);
      return {
        type: kind(n),
        mode: n.mode & 0o7777,
        uid: n.uid,
        gid: n.gid,
        size: n.type === 'symlink' ? n.link.length : n.data.length,
        mtimeMs: n.mtime * 1000,
        ino: n.ino,
        // a directory's link count: itself, its entry in the parent, and each subdirectory's '..'
        nlink:
          n.type === 'dir'
            ? 2 + [...n.children!.values()].filter((c) => c.type === 'dir').length
            : n.nlink,
      };
    },
    readdir: (p: string) => {
      counts.readdir++;
      return [...at(p).children!].map(([name, n]) => ({ name, type: kind(n), ino: n.ino }));
    },
    open: (p: string) => {
      counts.open++;
      const n = at(p);
      return {
        read: (o: number, len: number) => {
          counts.read++;
          const b = n.data.subarray(o, o + len);
          counts.bytes += b.length;
          return b;
        },
      };
    },
    readlink: (p: string) => {
      counts.readlink++;
      return at(p).link;
    },
  };
  await vm.mount(`/run/unc/tree/${hex}`, fs, { readOnly: true });
  // the 9p layer file is still mounted by the runtime, but never read
  run = {
    manifest: image.manifest,
    layers: [{ size: 4096, read: async (_o, n) => new Uint8Array(n) }],
  };
}

const mem = async () => {
  const m = Object.fromEntries(
    (await sh('cat /proc/meminfo'))
      .split('\n')
      .map((l) => l.split(/:\s+/))
      .map(([k, v]) => [k, Math.round(Number.parseInt(v!) / 1024)]),
  );
  return { usedMiB: m.MemTotal - m.MemFree, cachedMiB: m.Cached, buffersMiB: m.Buffers };
};
const mountStats = () => {
  const p = variant === 'tree' ? `/run/unc/tree/${hex}` : `/run/unc/img/${hex}`;
  const s = vm.mounts.get(p)?.stats;
  return s ? { requests: s.requests, errors: s.errors, bytesRead: s.bytesRead } : undefined;
};

const before = await mem();
const start = async (name: string) => {
  reset();
  const r0 = mountStats();
  const t0 = performance.now();
  const c = await rt.run(run, { name, ...spec.run });
  await c.ready({ timeout: 120_000 });
  const ms = Math.round(performance.now() - t0);
  const r1 = mountStats()!;
  return {
    c,
    result: {
      readyMs: ms,
      ops: { ...counts },
      mount: {
        requests: r1.requests - (r0?.requests ?? 0),
        errors: r1.errors - (r0?.errors ?? 0),
        bytesRead: r1.bytesRead - (r0?.bytesRead ?? 0),
      },
      memory: await mem(),
    },
  };
};
const cold = await start('cold');
// keeps the layer mounted (and its page cache) while the first container goes away
await rt.run(run, { name: 'pin', entrypoint: ['sleep'], cmd: ['1000000'] });
await cold.c.stop();
const warm = await start('warm');

const mounts = await sh('grep -E " 9p | erofs | overlay " /proc/mounts | grep -v /run/unc/bin');
console.log(
  JSON.stringify(
    {
      variant,
      image: spec.ref,
      bootMs,
      tree: treeStats,
      before,
      cold: cold.result,
      warm: warm.result,
      mounts,
    },
    null,
    2,
  ),
);
// the containers stay up for the functional checks of the check script
if (process.env.SPIKE_CHECKS) {
  const { checks } = await import('./16-9p-rootfs-checks.ts');
  console.log(await checks(sh, which));
}
await rt.shutdown({ timeout: 1000 });
