import { describe, expect, test } from 'vite-plus/test';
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
    const branch = await resolveReference('jsdelivr:user/images/app#main', [], { fetch: github });
    expect(branch?.warnings?.[0]).toMatch(
      /points at branch main: jsDelivr keeps a branch's files up to 12 hours/,
    );
    const latest = await resolveReference('jsdelivr:user/images/app', [], { fetch: github });
    expect(latest?.warnings?.[0]).toMatch(/points at the default branch/);
    expect(
      (await resolveReference('jsdelivr:user/images/app#v1', [], { fetch: github }))?.warnings,
    ).toBeUndefined();
    const sha = 'a'.repeat(40);
    expect(
      (await resolveReference(`jsdelivr:user/images/app#${sha}`, [], { fetch: github }))?.warnings,
    ).toBeUndefined();
    expect(asked).toEqual([
      'https://api.github.com/repos/user/images/branches/main',
      'https://api.github.com/repos/user/images/branches/v1',
    ]);
  });

  test('a lookup that fails costs the warning, not the reference', async () => {
    const offline = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await resolveReference('jsdelivr:user/images/app#main', [], { fetch: offline })).toEqual(
      {
        baseUrl: 'https://cdn.jsdelivr.net/gh/user/images@main/app/',
      },
    );
  });
});
