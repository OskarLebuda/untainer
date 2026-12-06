import { zstdCompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vite-plus/test';
import { createChunkCache, loadImage, memoryStore } from '../src/node.ts';
import * as web from '../src/web.ts';

const CHUNK = 4096;
const data = new Uint8Array(CHUNK).fill(7);
const hash = createHash('sha256').update(data).digest('hex');
const layerHex = createHash('sha256').update(data).digest('hex');

/**
 * A fake fetch serving one image whose layer lives on another host, recording the authorization
 * header of every request.
 *
 * @param seen - Gets the URL and authorization header of every request.
 * @returns The fetch.
 */
function fakeFetch(seen: Array<[string, string | null]>): typeof fetch {
  const files: Record<string, Uint8Array | string> = {
    'https://images.example/app/manifest.json': JSON.stringify({
      schema: 1,
      name: 'app',
      arch: 'aarch64',
      layers: [
        { digest: `sha256:${layerHex}`, role: 'app', size: CHUNK, url: 'https://cdn.other/layer/' },
      ],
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
    }),
    [`https://cdn.other/layer/layers/${layerHex}.json`]: JSON.stringify({
      chunkSize: CHUNK,
      chunks: [hash],
    }),
    [`https://cdn.other/layer/chunks/${hash.slice(0, 2)}/${hash}.zst`]: new Uint8Array(
      zstdCompressSync(data),
    ),
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push([url, new Headers(init?.headers).get('authorization')]);
    const body = files[url];
    return body === undefined
      ? new Response(null, { status: 404 })
      : new Response(body as BodyInit);
  }) as typeof fetch;
}

describe('auth', () => {
  test('the token goes to the image origin only, never to a host the manifest points at', async () => {
    const seen: Array<[string, string | null]> = [];
    const image = await loadImage('https://images.example/app/', {
      auth: { token: 'secret' },
      fetch: fakeFetch(seen),
      store: memoryStore(),
      cache: createChunkCache(),
    });
    expect(await image.layers[0]!.read(0, CHUNK)).toEqual(data);
    expect(seen).toEqual([
      ['https://images.example/app/manifest.json', 'token secret'],
      [`https://cdn.other/layer/layers/${layerHex}.json`, null],
      [`https://cdn.other/layer/chunks/${hash.slice(0, 2)}/${hash}.zst`, null],
    ]);
  });

  test('the browser entry refuses a token', async () => {
    await expect(
      web.loadImage('gh:owner/repo/app#v1', { auth: { token: 'secret' } }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_UNSUPPORTED' }));
    await expect(web.createRuntime({ auth: { token: 'secret' } })).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_UNSUPPORTED' }),
    );
  });
});
