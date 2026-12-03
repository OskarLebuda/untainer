import { describe, expect, test } from 'vite-plus/test';
import { resolveReference } from '../src/runtime/resolvers.ts';
import type { ImageResolver } from '../src/types/resolver.ts';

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
    expect(await resolveReference(ref)).toEqual({ baseUrl });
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
});
