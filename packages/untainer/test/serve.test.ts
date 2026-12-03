import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { headersFor, serveDirectory } from '../src/cli/serve.ts';

let base: string;
let close: () => void;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'untainer-serve-'));
  mkdirSync(join(dir, 'img', 'chunks', 'ab'), { recursive: true });
  writeFileSync(join(dir, 'img', 'manifest.json'), '{}');
  writeFileSync(join(dir, 'img', 'chunks', 'ab', 'abcd.zst'), '0123456789');
  writeFileSync(join(dir, 'index.html'), '<p>hi</p>');
  const server = await serveDirectory(dir, { port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});

afterAll(() => close?.());

describe('untainer serve', () => {
  test('images are open to other origins; no isolation unless asked', async () => {
    const res = await fetch(`${base}/`);
    expect(await res.text()).toBe('<p>hi</p>');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(res.headers.get('cross-origin-opener-policy')).toBeNull();
    expect(headersFor('index.html', true)).toMatchObject({
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    });
  });

  test('chunks are immutable, the manifest is revalidated', () => {
    expect(headersFor('img/chunks/ab/abcd.zst')['cache-control']).toContain('immutable');
    expect(headersFor('img/layers/abcd.json')['cache-control']).toContain('immutable');
    expect(headersFor('img/manifest.json')['cache-control']).toBe('no-cache');
  });

  test('byte ranges, 404 and no way out of the directory', async () => {
    const part = await fetch(`${base}/img/chunks/ab/abcd.zst`, { headers: { range: 'bytes=2-5' } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('2345');
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect((await fetch(`${base}/missing`)).status).toBe(404);
    expect((await fetch(`${base}/..%2f..%2fetc%2fpasswd`)).status).toBeGreaterThanOrEqual(403);
  });
});
