// A build hook: every image built with this plugin carries /etc/build-info.json, and its
// environment says where to find it.
import { definePlugin } from 'untainer/kit';

/**
 * Add `/etc/build-info.json` (the image's name and who built it) and `BUILD_INFO` to images.
 *
 * @param builtBy - Who builds, for the file.
 * @returns The plugin.
 */
export function buildInfo(builtBy: string) {
  return definePlugin({
    name: 'build-info',
    build: {
      files: ({ name, tag }) => [
        {
          name: 'etc/build-info.json',
          mode: 0o644,
          data: new TextEncoder().encode(`${JSON.stringify({ name, tag, builtBy })}\n`),
        },
      ],
      config: (config) => ({
        ...config,
        env: { ...config.env, BUILD_INFO: '/etc/build-info.json' },
      }),
    },
  });
}
