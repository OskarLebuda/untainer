import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';
import { request } from '../src/runtime/http.ts';

const url = new URL('https://cdn.example/img/chunks/ab/abc.zst');
const JSDELIVR_403 =
  'Package size exceeded the configured limit of 50 MB. Try https://github.com/o/r/tree/t/x instead.';

/**
 * A fetch that answers from a list, one answer per call, and counts the calls.
 *
 * @param answers - Responses, or errors to throw.
 * @returns The fetch and its calls.
 */
function scripted(answers: Array<Response | Error>) {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    calls.push(input instanceof Request ? input.url : String(input));
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { fetcher, calls };
}

/**
 * Run a request while the fake clock moves on, so that its waits between tries pass.
 *
 * @param fetcher - The fetch.
 * @returns What the request settled to: its status, or the error.
 */
async function settle(fetcher: typeof fetch) {
  const done = request(fetcher, url, undefined, undefined, 'ERR_FETCH').then(
    (res) => ({ status: res.status }),
    (error: unknown) => ({ error }),
  );
  await vi.advanceTimersByTimeAsync(5000);
  return done;
}

describe('fetching with tries', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test.each([
    ['a 503', new Response('busy', { status: 503 })],
    ['a 429', new Response('slow down', { status: 429 })],
    ['a dropped connection', new TypeError('fetch failed: socket hang up')],
    ["jsDelivr's 403 for a large repository", new Response(JSDELIVR_403, { status: 403 })],
  ])('tries again after %s', async (_, first) => {
    const { fetcher, calls } = scripted([first, new Response('ok')]);
    expect(await settle(fetcher)).toEqual({ status: 200 });
    expect(calls).toHaveLength(2);
  });

  test('gives up after 3 tries, with the URL, the status and what to do', async () => {
    const answers = [1, 2, 3].map(() => new Response(JSDELIVR_403, { status: 403 }));
    const { fetcher, calls } = scripted(answers);
    const { error } = (await settle(fetcher)) as { error: Error & { url: string; status: number } };
    expect(calls).toHaveLength(3);
    expect(error).toMatchObject({ code: 'ERR_FETCH', url: String(url), status: 403 });
    expect(error.message).toMatch(/HTTP 403 .*50 MB.*gh:.*gh-pages:/);
  });

  test('a 404 or another 403 is not tried again', async () => {
    for (const res of [
      new Response('', { status: 404 }),
      new Response('denied', { status: 403 }),
    ]) {
      const { fetcher, calls } = scripted([res]);
      const { error } = (await settle(fetcher)) as { error: Error };
      expect(calls).toHaveLength(1);
      expect(error).toMatchObject({ code: 'ERR_FETCH' });
      expect(error.message).not.toMatch(/50 MB/);
    }
  });
});
