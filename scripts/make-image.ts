// Temporary image builder until `untainer build` exists. It writes the layout that
// `unstable_loadImageDir()` reads: manifest.json plus one uncompressed erofs layer in layers/<hex>.erofs.
//
//   node scripts/make-image.ts hello [outDir]                    tiny busybox httpd test image
//   node scripts/make-image.ts docker.io/library/node:24-alpine [outDir]
//
// The work happens in an Alpine guest with network access (erofs-utils from the community
// repository, image layers from the registry). Output defaults to ~/.cache/untainer/images/<name>.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createKernel, directBackend, fetchDistro, nodeFs } from 'unkernel';

/** Fixed so that the same input gives the same bytes. */
const EROFS_FLAGS = '-T0 -U00000000-0000-0000-0000-000000000000 --all-time';

export interface MadeImage {
  dir: string;
  name: string;
  /** Milliseconds per build step; empty when the image was already built. */
  timings: Record<string, number>;
}

/** Build an image unless `dir` already has one. */
export async function makeImage(ref: string, outDir?: string): Promise<MadeImage> {
  const name = ref === 'hello' ? 'hello' : imageNameOf(ref);
  // the test image's directory carries a hash of its recipe, so changing the recipe rebuilds it
  const cacheName =
    ref === 'hello'
      ? `hello-${createHash('sha256').update(HELLO_ROOTFS).digest('hex').slice(0, 8)}`
      : name;
  const dir = resolve(outDir ?? join(homedir(), '.cache', 'untainer', 'images', cacheName));
  try {
    await readFile(join(dir, 'manifest.json'));
    return { dir, name, timings: {} };
  } catch {
    // not built yet
  }
  const work = `${dir}.tmp-${process.pid}`;
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, 'oci'), { recursive: true });
  const timings: Record<string, number> = {};
  let config: OciConfig;
  if (ref === 'hello') {
    config = {
      Cmd: ['/bin/httpd', '-f', '-v', '-p', '8080', '-h', '/www'],
      Env: ['PATH=/usr/sbin:/usr/bin:/sbin:/bin'],
      WorkingDir: '/www',
      ExposedPorts: { '8080/tcp': {} },
    };
  } else {
    const started = performance.now();
    config = await pullOci(ref, join(work, 'oci'));
    timings.download = Math.round(performance.now() - started);
  }
  Object.assign(timings, await buildErofs(ref === 'hello' ? HELLO_ROOTFS : UNPACK_OCI, work));
  const layer = await readFile(join(work, 'layer.erofs'));
  const digest = `sha256:${createHash('sha256').update(layer).digest('hex')}`;
  const [tagless, tag] = splitTag(name);
  const manifest = {
    schema: 1,
    name: tagless,
    ...(tag ? { tag } : {}),
    arch: 'aarch64',
    source: { type: ref === 'hello' ? 'test' : 'oci', ref },
    layers: [{ digest, role: 'app', size: layer.length }],
    config: {
      entrypoint: config.Entrypoint ?? [],
      cmd: config.Cmd ?? [],
      env: Object.fromEntries(
        (config.Env ?? []).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]),
      ),
      workdir: config.WorkingDir || '/',
      user: config.User || '0:0',
      ports: Object.keys(config.ExposedPorts ?? {}).map((p) => Number.parseInt(p)),
      volumes: Object.keys(config.Volumes ?? {}),
    },
    ...(ref === 'hello' ? { profile: { probe: 'http:8080/' } } : {}),
    annotations: {},
  };
  await mkdir(join(work, 'out', 'layers'), { recursive: true });
  await rename(join(work, 'layer.erofs'), join(work, 'out', 'layers', `${digest.slice(7)}.erofs`));
  await writeFile(join(work, 'out', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await rm(dir, { recursive: true, force: true });
  await rename(join(work, 'out'), dir);
  await rm(work, { recursive: true, force: true });
  return { dir, name, timings };
}

interface OciConfig {
  Entrypoint?: string[] | null;
  Cmd?: string[] | null;
  Env?: string[] | null;
  WorkingDir?: string;
  User?: string;
  ExposedPorts?: Record<string, unknown> | null;
  Volumes?: Record<string, unknown> | null;
}

// A rootfs with static busybox (its applets as links), httpd from busybox-extras (dynamically
// linked, so the musl loader comes along), a page to serve and the files httpd needs.
const HELLO_ROOTFS = `
apk add -q busybox-static busybox-extras
R=/tmp/rootfs
mkdir -p $R/bin $R/lib $R/www $R/etc $R/tmp
cp /bin/busybox.static $R/bin/busybox
for a in $($R/bin/busybox --list); do [ "$a" = busybox ] || ln -s busybox $R/bin/$a; done
cp /bin/busybox-extras $R/bin/busybox-extras
cp /lib/ld-musl-aarch64.so.1 $R/lib/
ln -s busybox-extras $R/bin/httpd
echo 'hello from untainer' > $R/www/index.html
printf '%s\n' 'root:x:0:0:root:/root:/bin/sh' 'app:x:1000:1000:app:/home/app:/bin/sh' > $R/etc/passwd
printf '%s\n' 'root:x:0:' 'app:x:1000:' 'extra:x:2000:app' 'other:x:3000:' > $R/etc/group
mkdir -p $R/root $R/home/app
chown 1000:1000 $R/home/app
`;

// Unpack the OCI layers in order onto tmpfs, handling whiteouts.
const UNPACK_OCI = `
R=/tmp/rootfs
mkdir -p $R
cd $R
for L in /work/oci/layer-*.tar.gz; do
  for W in $(tar -tzf "$L" | grep -E '(^|/)\\.wh\\.' || true); do
    D=$(dirname "$W"); B=$(basename "$W")
    if [ "$B" = ".wh..wh..opq" ]; then find "./$D" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
    else rm -rf "./$D/\${B#.wh.}"; fi
  done
  tar -xzpf "$L" --numeric-owner
  find . -name '.wh.*' -exec rm -rf {} + 2>/dev/null || true
done
`;

/** Runs the build in the guest; returns milliseconds per step. */
async function buildErofs(prepare: string, work: string): Promise<Record<string, number>> {
  const started = performance.now();
  const vm = await createKernel({
    distro: await fetchDistro('alpine'),
    memoryMiB: 3072,
    net: directBackend(),
    log: () => {},
    mounts: { '/work': nodeFs(work) },
  });
  const timings: Record<string, number> = { bootVm: Math.round(performance.now() - started) };
  try {
    // each step prints "@step <guest uptime in seconds>" when it ends
    const script = `set -eu
mark() { echo "@$1 $(cut -d' ' -f1 /proc/uptime)"; }
mark start
sed -n 's/main$/community/p' /etc/apk/repositories | head -1 >> /etc/apk/repositories
apk update -q
apk add -q erofs-utils
mark tools
${prepare}
mark unpack
mkfs.erofs ${EROFS_FLAGS} /tmp/layer.erofs /tmp/rootfs > /dev/null
mark mkfs
cp /tmp/layer.erofs /work/layer.erofs
sync
mark copyOut`;
    const r = await vm.exec('/bin/sh', ['-c', script], { user: 'root', timeout: 1_800_000 });
    if (r.exitCode !== 0)
      throw new Error(`image build failed in the guest:\n${r.stdout}\n${r.stderr}`);
    await vm.sync();
    let previous: number | undefined;
    for (const [, step, at] of r.stdout.matchAll(/^@(\w+) ([\d.]+)$/gm)) {
      if (previous !== undefined) timings[step!] = Math.round((Number(at) - previous) * 1000);
      previous = Number(at);
    }
    return timings;
  } finally {
    await vm.stop();
  }
}

async function pullOci(ref: string, dir: string): Promise<OciConfig> {
  const m = /^(?:docker\.io\/)?(?:library\/)?([^:@]+)(?::([^@]+))?$/.exec(ref);
  if (!m) throw new Error(`only Docker Hub references are supported here: ${ref}`);
  const repo = m[1]!.includes('/') ? m[1]! : `library/${m[1]}`;
  const tag = m[2] ?? 'latest';
  const auth = await fetch(
    `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
  );
  const { token } = (await auth.json()) as { token: string };
  const accept = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ');
  const headers = { authorization: `Bearer ${token}`, accept };
  const get = async (path: string) => {
    const res = await fetch(`https://registry-1.docker.io/v2/${repo}/${path}`, { headers });
    if (!res.ok) throw new Error(`registry ${res.status} for ${path}`);
    return res;
  };
  type Descriptor = {
    digest: string;
    platform?: { os: string; architecture: string; variant?: string };
  };
  const index = (await (await get(`manifests/${tag}`)).json()) as { manifests?: Descriptor[] };
  const arm = index.manifests?.find(
    (d) => d.platform?.os === 'linux' && d.platform.architecture === 'arm64',
  );
  if (!arm) throw new Error(`${ref} has no linux/arm64 variant`);
  const manifest = (await (await get(`manifests/${arm.digest}`)).json()) as {
    config: Descriptor;
    layers: Descriptor[];
  };
  const blob = async (digest: string) => {
    const bytes = new Uint8Array(await (await get(`blobs/${digest}`)).arrayBuffer());
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest)
      throw new Error(`digest mismatch for ${digest}`);
    return bytes;
  };
  for (const [i, layer] of manifest.layers.entries()) {
    await writeFile(
      join(dir, `layer-${String(i).padStart(2, '0')}.tar.gz`),
      await blob(layer.digest),
    );
  }
  return (
    JSON.parse(new TextDecoder().decode(await blob(manifest.config.digest))) as {
      config: OciConfig;
    }
  ).config;
}

function imageNameOf(ref: string): string {
  return ref
    .replace(/^docker\.io\//, '')
    .replace(/^library\//, '')
    .replace(/[/@]/g, '-');
}

function splitTag(name: string): [string, string | undefined] {
  const colon = name.lastIndexOf(':');
  return colon < 0 ? [name, undefined] : [name.slice(0, colon), name.slice(colon + 1)];
}

if (import.meta.main) {
  const [ref, out] = process.argv.slice(2);
  if (!ref) {
    console.error('usage: node scripts/make-image.ts <hello|registry ref> [outDir]');
    process.exit(1);
  }
  const started = performance.now();
  const made = await makeImage(ref, out);
  console.log(made.dir);
  if (Object.keys(made.timings).length > 0) {
    const totalMs = Math.round(performance.now() - started);
    console.error(JSON.stringify({ ref, totalMs, stepsMs: made.timings }));
  }
}
