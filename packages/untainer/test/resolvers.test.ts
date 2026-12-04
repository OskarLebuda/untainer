import { describe, expect, test, vi } from 'vite-plus/test';
import { resolveReference } from '../src/runtime/resolvers.ts';
import type { ImageResolver } from '../src/types/resolver.ts';

/**
 * A fetch for GitHub's API that knows no branches: every ref is a tag.
 *
 * @returns A 404.
 */
const noBranches = (async () => new Response(null, { status: 404 })) as typeof fetch;

describe('image references', () => {
  test.each([
    [
      'gh:user/images/postgres-17#v1',
      'https://raw.githubusercontent.com/user/images/v1/postgres-17/',
    ],
    [
      'gh:user/images/postgres-17',
      'https://raw.githubusercontent.com/user/images/main/postgres-17/',
    ],
    ['gh:user/images#3f2a9c1', 'https://raw.githubusercontent.com/user/images/3f2a9c1/'],
    ['gh-pages:user/images/postgres-17', 'https://user.github.io/images/postgres-17/'],
    [
      'jsdelivr:user/images/postgres-17#v1',
      'https://cdn.jsdelivr.net/gh/user/images@v1/postgres-17/',
    ],
    ['jsdelivr:user/images/postgres-17', 'https://cdn.jsdelivr.net/gh/user/images/postgres-17/'],
    [
      'npm:my-images/postgres-17@1.2.0',
      'https://cdn.jsdelivr.net/npm/my-images@1.2.0/postgres-17/',
    ],
    [
      'npm:@org/images/postgres-17@1.2.0',
      'https://cdn.jsdelivr.net/npm/@org/images@1.2.0/postgres-17/',
    ],
    ['npm:@org/images', 'https://cdn.jsdelivr.net/npm/@org/images/'],
    ['https://cdn.example/app/manifest.json', 'https://cdn.example/app/'],
    ['https://cdn.example/app', 'https://cdn.example/app/'],
  ])('%s', async (ref, baseUrl) => {
    expect(await resolveReference(ref, [], { fetch: noBranches })).toMatchObject({ baseUrl });
  });

  test('a name or a path is not a reference to resolve', async () => {
    expect(await resolveReference('postgres:17-alpine')).toBeUndefined();
    expect(await resolveReference('./dist/postgres-17-alpine')).toBeUndefined();
  });

  test('a reference without owner and repository is ERR_UNSUPPORTED', async () => {
    await expect(resolveReference('gh:user')).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_UNSUPPORTED' }),
    );
  });

  test('custom resolvers come first', async () => {
    const corp: ImageResolver = {
      name: 'corp',
      match: (ref) => ref.startsWith('corp:') || ref.startsWith('gh:'),
      resolve: async (ref) => ({
        baseUrl: `https://images.corp.example/${ref.split(':')[1]}/`,
        headers: { authorization: 'Bearer x' },
      }),
    };
    expect(await resolveReference('gh:user/images', [corp])).toEqual({
      baseUrl: 'https://images.corp.example/user/images/',
      headers: { authorization: 'Bearer x' },
    });
  });

  test('jsdelivr: warns about a branch, not about a tag or a commit', async () => {
    const asked: string[] = [];
    /**
     * GitHub's API, with one branch: main.
     *
     * @param input - The request's URL.
     * @returns 200 for the branch main, else 404.
     */
    const github = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      asked.push(url);
      return new Response(null, { status: url.endsWith('/branches/main') ? 200 : 404 });
    }) as typeof fetch;
    const branch = await resolveReference('jsdelivr:user/branchy/app#main', [], { fetch: github });
    expect(branch?.warnings?.[0]).toMatch(
      /points at branch main: jsDelivr keeps a branch's files up to 12 hours/,
    );
    const latest = await resolveReference('jsdelivr:user/branchy/app', [], { fetch: github });
    expect(latest?.warnings?.[0]).toMatch(/points at the default branch/);
    expect(
      (await resolveReference('jsdelivr:user/branchy/app#v1', [], { fetch: github }))?.warnings,
    ).toBeUndefined();
    const sha = 'a'.repeat(40);
    expect(
      (await resolveReference(`jsdelivr:user/branchy/app#${sha}`, [], { fetch: github }))?.warnings,
    ).toBeUndefined();
    expect(asked).toEqual([
      'https://api.github.com/repos/user/branchy/branches/main',
      'https://api.github.com/repos/user/branchy/branches/v1',
    ]);
  });

  test('gh-pages: refuses a #ref it cannot serve', async () => {
    expect(await resolveReference('gh-pages:user/images/app')).toEqual({
      baseUrl: 'https://user.github.io/images/app/',
    });
    await expect(resolveReference('gh-pages:user/images/app#v1')).rejects.toMatchObject({
      code: 'ERR_UNSUPPORTED',
      message: expect.stringMatching(/only what its branch holds now, not #v1.*gh: or jsdelivr:/),
    });
  });

  test('a lookup that fails costs the warning, not the reference', async () => {
    const offline = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(
      await resolveReference('jsdelivr:user/offline/app#main', [], { fetch: offline }),
    ).toEqual({
      baseUrl: 'https://cdn.jsdelivr.net/gh/user/offline@main/app/',
    });
  });

  test("GitHub's rate limit (403) costs the warning, and the answer is kept", async () => {
    let asked = 0;
    /**
     * GitHub's API over its anonymous rate limit.
     *
     * @returns A 403.
     */
    const limited = (async () => {
      asked++;
      return Response.json({ message: 'API rate limit exceeded' }, { status: 403 });
    }) as typeof fetch;
    for (let i = 0; i < 3; i++) {
      expect(
        await resolveReference('jsdelivr:user/limited/app#main', [], { fetch: limited }),
      ).toEqual({ baseUrl: 'https://cdn.jsdelivr.net/gh/user/limited@main/app/' });
    }
    expect(asked).toBe(1);
  });

  test('a lookup that does not answer within 1.5 s costs the warning, not the time', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      /**
       * GitHub's API that never answers, until the request is aborted.
       *
       * @param _input - The request's URL.
       * @param init - Its signal.
       * @returns A promise that rejects once aborted.
       */
      const silent = ((_input: string, init?: RequestInit) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          }),
        )) as typeof fetch;
      const resolved = resolveReference('jsdelivr:user/silent/app#main', [], { fetch: silent });
      await vi.advanceTimersByTimeAsync(1500);
      expect(await resolved).toEqual({
        baseUrl: 'https://cdn.jsdelivr.net/gh/user/silent@main/app/',
      });
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
