import { describe, expect, test } from 'vite-plus/test';
import { isUntainerError } from '../src/core/errors.ts';
import { parseManifest } from '../src/core/manifest.ts';

const digest = `sha256:${'ab'.repeat(32)}`;
const minimal = { schema: 1, name: 'hello', layers: [{ digest, role: 'app', size: 4096 }] };

/**
 * Run `fn` and report the code of the `UntainerError` it throws.
 *
 * @param fn - Code expected to throw.
 * @returns The error code, or undefined when `fn` did not throw.
 * @throws {unknown} Whatever `fn` throws that is not an `UntainerError`.
 */
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (isUntainerError(error)) return error.code;
    throw error;
  }
  return undefined;
}

describe('parseManifest', () => {
  test('fills in defaults for a minimal manifest', () => {
    expect(parseManifest(minimal)).toEqual({
      schema: 1,
      name: 'hello',
      arch: 'aarch64',
      layers: [{ digest, role: 'app', size: 4096 }],
      config: {
        entrypoint: [],
        cmd: [],
        env: {},
        workdir: '/',
        user: '0:0',
        ports: [],
        volumes: [],
      },
      annotations: {},
    });
  });

  test('keeps every known field', () => {
    const full = {
      ...minimal,
      tag: '17-alpine',
      source: {
        type: 'oci',
        ref: 'docker.io/library/postgres:17-alpine',
        digest,
        layers: [digest, digest],
      },
      layers: [
        { digest, role: 'base', size: 8388608, url: 'https://cdn.example/bases/alpine-3.24/' },
        {
          digest,
          role: 'app',
          size: 73400320,
          removed: [3, 4, 9],
          removedFiles: 'b'.repeat(64),
          prefetch: [0, 1, 7],
        },
      ],
      config: {
        entrypoint: ['docker-entrypoint.sh'],
        cmd: ['postgres'],
        env: { PGDATA: '/var/lib/postgresql/data' },
        workdir: '/',
        user: '0:0',
        ports: [5432],
        volumes: ['/var/lib/postgresql/data'],
      },
      profile: { probe: 'tcp:5432', bootBytes: 0, memoryMiB: 512 },
      annotations: { 'strip-locales/applied': 'true' },
    };
    expect(parseManifest(full)).toEqual({ ...full, arch: 'aarch64' });
  });

  test("a snapshot's chunks are one list of chunk indexes per layer, and optional", () => {
    const snapshot = {
      file: 'snapshot.zst',
      bytes: 10,
      size: 20,
      sha256: 'cd'.repeat(32),
      fingerprint: 'Linux',
      memory64: false,
      memoryMiB: 224,
      guest: 'ef'.repeat(32),
      mounts: ['/run/unc/img/ab'],
      container: { id: 'c1', name: 'hello', argv: ['httpd'], workdir: '/', user: '0:0', oomTag: 1 },
    };
    expect(parseManifest({ ...minimal, snapshot }).snapshot?.chunks).toBeUndefined();
    expect(
      parseManifest({ ...minimal, snapshot: { ...snapshot, chunks: [[3, 779]] } }).snapshot?.chunks,
    ).toEqual([[3, 779]]);
    for (const chunks of [[], [[1], [2]], [[-1]], [['x']], 'all']) {
      expect(codeOf(() => parseManifest({ ...minimal, snapshot: { ...snapshot, chunks } }))).toBe(
        'ERR_MANIFEST',
      );
    }
  });

  test('ignores unknown fields', () => {
    expect(parseManifest({ ...minimal, future: { anything: true } })).not.toHaveProperty('future');
  });

  test('rejects an unknown schema with ERR_SCHEMA', () => {
    expect(codeOf(() => parseManifest({ ...minimal, schema: 2 }))).toBe('ERR_SCHEMA');
    expect(codeOf(() => parseManifest({ ...minimal, schema: undefined }))).toBe('ERR_SCHEMA');
  });

  test.each([
    ['not an object', 42],
    ['no name', { ...minimal, name: '' }],
    ['no layers', { ...minimal, layers: [] }],
    ['too many layers', { ...minimal, layers: Array(4).fill(minimal.layers[0]) }],
    ['a bad digest', { ...minimal, layers: [{ digest: 'sha256:xyz', role: 'app', size: 1 }] }],
    ['a bad role', { ...minimal, layers: [{ digest, role: 'top', size: 1 }] }],
    ['a zero size', { ...minimal, layers: [{ digest, role: 'app', size: 0 }] }],
    ['another arch', { ...minimal, arch: 'x86_64' }],
    ['a relative workdir', { ...minimal, config: { workdir: 'app' } }],
    ['a non-string env value', { ...minimal, config: { env: { A: 1 } } }],
    ['a port out of range', { ...minimal, config: { ports: [70000] } }],
    ['a cmd with a number', { ...minimal, config: { cmd: ['node', 1] } }],
    [
      'source layers that are not a list',
      { ...minimal, source: { type: 'oci', ref: 'a', layers: digest } },
    ],
    [
      'a removed chunk that is not an index',
      { ...minimal, layers: [{ digest, role: 'app', size: 1, removed: [-1] }] },
    ],
    [
      'a prefetch that is not chunk indexes',
      { ...minimal, layers: [{ digest, role: 'app', size: 1, prefetch: ['a'] }] },
    ],
    [
      'removed files that are not a hash',
      { ...minimal, layers: [{ digest, role: 'app', size: 1, removedFiles: 'x' }] },
    ],
    ['an empty source layer', { ...minimal, source: { type: 'oci', ref: 'a', layers: [''] } }],
  ])('rejects %s with ERR_MANIFEST', (_, input) => {
    expect(codeOf(() => parseManifest(input))).toBe('ERR_MANIFEST');
  });

  test('names the offending field', () => {
    expect(() => parseManifest({ ...minimal, config: { ports: [80, 0] } })).toThrow(
      'config.ports[1]',
    );
  });
});

describe('memory to record', () => {
  test('the peak rounded up to 32 MiB, twice that, plus 32 MiB', async () => {
    const { memoryFor } = await import('../src/build/profile.ts');
    expect(memoryFor(30)).toBe(96);
    // postgres:17-alpine's peaks over ten builds, 77 to 85 MiB: one value
    for (const peak of [77, 78, 80, 81, 82, 85]) expect(memoryFor(peak)).toBe(224);
    expect(memoryFor(0)).toBe(32);
  });
});

describe('boot bundles in the manifest', () => {
  test('a layer may have one; a bad one is ERR_MANIFEST', async () => {
    const { parseManifest } = await import('../src/core/manifest.ts');
    const base = {
      schema: 1,
      name: 'app',
      arch: 'aarch64',
      config: {
        entrypoint: [],
        cmd: ['/bin/true'],
        env: {},
        workdir: '/',
        user: '0:0',
        ports: [],
        volumes: [],
      },
      annotations: {},
    };
    const layer = { digest: `sha256:${'a'.repeat(64)}`, role: 'app', size: 4096 };
    const boot = { partSize: 4194304, parts: [{ hash: 'b'.repeat(64), size: 1000 }] };
    expect(parseManifest({ ...base, layers: [{ ...layer, boot }] }).layers[0]!.boot).toEqual(boot);
    expect(() =>
      parseManifest({ ...base, layers: [{ ...layer, boot: { partSize: 0, parts: [] } }] }),
    ).toThrow(expect.objectContaining({ code: 'ERR_MANIFEST' }));
    expect(() =>
      parseManifest({
        ...base,
        layers: [{ ...layer, boot: { partSize: 1, parts: [{ hash: 'x', size: 1 }] } }],
      }),
    ).toThrow(expect.objectContaining({ code: 'ERR_MANIFEST' }));
  });
});
