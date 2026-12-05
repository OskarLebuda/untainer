// An ImageResolver of your own: `team:<name>` for the images your team publishes under one URL,
// so that code names an image and not where it is hosted.
import { definePlugin, UntainerError } from 'untainer/kit';

/**
 * Resolve `team:<name>` to `<baseUrl><name>/`.
 *
 * @param baseUrl - Where the team's images are, ending with a slash.
 * @returns The plugin.
 */
export function teamResolver(baseUrl: string) {
  return definePlugin({
    name: 'team-resolver',
    resolvers: [
      {
        name: 'team',
        match: (ref) => ref.startsWith('team:'),
        async resolve(ref) {
          const name = ref.slice('team:'.length);
          if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
            throw new UntainerError('ERR_UNSUPPORTED', `not a team image name: ${name}`);
          }
          return { baseUrl: `${baseUrl}${name}/` };
        },
      },
    ],
  });
}
