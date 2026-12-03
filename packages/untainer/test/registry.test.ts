import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vite-plus/test';
import { parseReference } from '../src/build/reference.ts';
import { RegistryClient, sweepTemp } from '../src/build/registry.ts';
import { isUntainerError } from '../src/core/errors.ts';
import { fakeImage, fakeRegistry } from './support/fake-registry.ts';
import type { FakeImage } from './support/types.ts';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/**
 * Start a fake registry with one image, `app:1`.
 *
 * @param image - The image to serve.
 * @returns The registry state and a reference to the image on it.
 */
async function serve(image: FakeImage) {
  const { state, close } = await fakeRegistry({ 'app:1': image });
  closers.push(close);
  return { state, ref: parseReference(`${state.host}/app:1`) };
}

/**
 * A client with a fresh, empty cache.
 *
 * @param options - More client options.
 * @returns The client and its cache directory.
 */
function client(options: Partial<ConstructorParameters<typeof RegistryClient>[0]> = {}) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'untainer-cache-'));
  return { registry: new RegistryClient({ cacheDir, ...options }), cacheDir };
}

const layers = [
  [{ name: 'a', data: new TextEncoder().encode('first layer\n') }],
  // random, so that compression keeps it large enough for ranges
  [{ name: 'big', data: new Uint8Array(randomBytes(300_000)) }],
];

describe('parseReference', () => {
  test.each([
    ['postgres', { registry: 'docker.io', repository: 'library/postgres', tag: 'latest' }],
    [
      'postgres:17-alpine',
      { registry: 'docker.io', repository: 'library/postgres', tag: '17-alpine' },
    ],
    [
      'docker.io/library/node:24-alpine',
      { registry: 'docker.io', repository: 'library/node', tag: '24-alpine' },
    ],
    ['bitnami/redis:7', { registry: 'docker.io', repository: 'bitnami/redis', tag: '7' }],
    ['ghcr.io/org/app:v1', { registry: 'ghcr.io', repository: 'org/app', tag: 'v1' }],
    ['localhost:5000/app', { registry: 'localhost:5000', repository: 'app', tag: 'latest' }],
    [
      `app@sha256:${'a'.repeat(64)}`,
      { registry: 'docker.io', repository: 'library/app', digest: `sha256:${'a'.repeat(64)}` },
    ],
  ])('%s', (ref, expected) => {
    expect(parseReference(ref)).toEqual(expected);
  });

  test.each(['', 'UPPER/case', 'app@sha256:short', 'app:bad tag'])('rejects %j', (ref) => {
    expect(() => parseReference(ref)).toThrow(expect.objectContaining({ code: 'ERR_UNSUPPORTED' }));
  });
});

describe('RegistryClient', () => {
  test('resolves linux/arm64 from a multi-platform index, with a token', async () => {
    const image = fakeImage({ layers, platforms: ['linux/amd64', 'linux/arm64/v8'] });
    const { state, ref } = await serve(image);
    const resolved = await client().registry.resolve(ref);
    expect(resolved.digest).toBe(image.indexDigest);
    expect(resolved.layers.map((l) => l.digest)).toEqual(image.layers.map((l) => l.digest));
    expect(resolved.config.rootfs.diff_ids).toEqual(image.diffIds);
    expect(state.tokenAuthorizations).toEqual(['']);
  });

  test('names the platforms an image has when linux/arm64 is missing', async () => {
    const { ref } = await serve(fakeImage({ layers, platforms: ['linux/amd64', 'windows/amd64'] }));
    const error = await client()
      .registry.resolve(ref)
      .catch((e: unknown) => e);
    expect(isUntainerError(error, 'ERR_UNSUPPORTED')).toBe(true);
    expect((error as Error).message).toContain('linux/amd64, windows/amd64');
  });

  test('downloads a blob once, verifies it and serves it from the cache after that', async () => {
    const image = fakeImage({ layers });
    const { state, ref } = await serve(image);
    const { registry } = client();
    const resolved = await registry.resolve(ref);
    const path = await registry.blob(ref, resolved.layers[0]!);
    const before = state.requests.length;
    expect(await registry.blob(ref, resolved.layers[0]!)).toBe(path);
    expect(state.requests.length).toBe(before);
    expect(new Uint8Array(readFileSync(path))).toEqual(
      new Uint8Array(image.blobs.get(resolved.layers[0]!.digest)!.bytes),
    );
  });

  test('fetches a large blob as parallel ranges', async () => {
    const { state, ref } = await serve(fakeImage({ layers, compression: 'zstd' }));
    const { registry } = client({ rangeThreshold: 1000, rangeParts: 4 });
    const resolved = await registry.resolve(ref);
    const big = resolved.layers[1]!;
    await registry.blob(ref, big);
    const ranges = state.requests.filter((r) => r.startsWith(`GET /cdn/${big.digest} bytes=`));
    expect(ranges).toHaveLength(4);
  });

  test('refuses a corrupted blob and keeps it out of the cache', async () => {
    const { state, ref } = await serve(fakeImage({ layers }));
    const { registry } = client();
    const resolved = await registry.resolve(ref);
    state.corruptBlobs = true;
    const error = await registry.blob(ref, resolved.layers[0]!).catch((e: unknown) => e);
    expect(isUntainerError(error, 'ERR_DIGEST')).toBe(true);
    state.corruptBlobs = false;
    await expect(registry.blob(ref, resolved.layers[0]!)).resolves.toBeTypeOf('string');
  });

  test.each(['gzip', 'zstd'] as const)(
    'decompresses %s layers on the host and checks diff_ids',
    async (compression) => {
      const image = fakeImage({ layers, compression });
      const { ref } = await serve(image);
      const { registry } = client();
      const resolved = await registry.resolve(ref);
      for (const [i, layer] of resolved.layers.entries()) {
        const tar = await registry.layerTar(ref, layer, resolved.config.rootfs.diff_ids[i]!);
        expect(new Uint8Array(readFileSync(tar))).toEqual(new Uint8Array(image.tars[i]!));
      }
    },
  );

  test('refuses a layer whose tar does not match its diff_id', async () => {
    const { ref } = await serve(fakeImage({ layers, badDiffId: true }));
    const { registry } = client();
    const resolved = await registry.resolve(ref);
    const error = await registry
      .layerTar(ref, resolved.layers[0]!, resolved.config.rootfs.diff_ids[0]!)
      .catch((e: unknown) => e);
    expect(isUntainerError(error, 'ERR_DIGEST')).toBe(true);
  });

  test('options passed as undefined keep their defaults', async () => {
    const { ref } = await serve(fakeImage({ layers }));
    const { registry } = client({ mirrors: undefined, rangeParts: undefined, fetch: undefined });
    await expect(registry.resolve(ref)).resolves.toBeDefined();
  });

  test('sends credentials with token requests', async () => {
    const { state, ref } = await serve(fakeImage({ layers }));
    await client({ credentials: { username: 'me', password: 'pw' } }).registry.resolve(ref);
    expect(state.tokenAuthorizations).toEqual([`Basic ${Buffer.from('me:pw').toString('base64')}`]);
  });

  test('falls back to a Docker Hub mirror on 429, and says what to do without one', async () => {
    const image = fakeImage({ layers });
    const hub = await fakeRegistry({ 'library/app:1': image });
    const mirror = await fakeRegistry({ 'library/app:1': image });
    closers.push(hub.close, mirror.close);
    hub.state.rateLimited = true;
    const ref = parseReference('app:1');
    const withMirror = client({
      dockerHubUrl: `http://${hub.state.host}`,
      mirrors: [`http://${mirror.state.host}`],
    });
    expect((await withMirror.registry.resolve(ref)).digest).toBe(image.indexDigest);
    expect(mirror.state.requests.some((r) => r.includes('/manifests/'))).toBe(true);
    const without = client({ dockerHubUrl: `http://${hub.state.host}` });
    const error = await without.registry.resolve(ref).catch((e: unknown) => e);
    expect(isUntainerError(error, 'ERR_RATE_LIMIT')).toBe(true);
    expect((error as Error).message).toContain('credentials or a mirror');
  });
});

describe('temporary files', () => {
  test('a sweep removes files of processes that ended and keeps those of running ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'untainer-tmp-'));
    // a pid that is not running: the largest a pid can be on Linux and macOS, plus one
    writeFileSync(join(dir, `aaaa.4194305.0001`), 'left over');
    writeFileSync(join(dir, `bbbb.${process.pid}.0002`), 'this process');
    writeFileSync(join(dir, `cccc.${process.pid}.0003`), 'this process, two days old');
    const old = Date.now() / 1000 - 2 * 24 * 3600;
    utimesSync(join(dir, `cccc.${process.pid}.0003`), old, old);
    await sweepTemp(dir);
    expect(readdirSync(dir)).toEqual([`bbbb.${process.pid}.0002`]);
  });
});
