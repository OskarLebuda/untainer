# Plugins

Three plugins, each a file, made with `definePlugin()` from `untainer/kit`:

- `counting-store.ts`: a chunk store of your own (any object with `get`, `put` and `has`), here a
  `Map` that counts what it serves and keeps.
- `team-resolver.ts`: a resolver of your own: `team:<name>` for the images a team publishes under
  one URL.
- `build-info.ts`: a build hook: every image built with it carries `/etc/build-info.json`, and
  `BUILD_INFO` in its environment.

```ts
import { createRuntime } from 'untainer';
import { build } from 'untainer/build';
import { buildInfo } from './build-info.ts';
import { countingStore } from './counting-store.ts';
import { teamResolver } from './team-resolver.ts';

await build('node:24-alpine', { outDir: 'dist/node', plugins: [buildInfo('ci')] });

const counting = countingStore();
const rt = await createRuntime({
  plugins: [teamResolver('https://images.example.com/'), counting.plugin],
});
await rt.run('team:node', { cmd: ['node', '-e', 'console.log(1)'] });
```

A plugin has a `name` and any of `resolvers`, `store`, `build` hooks (`files`, `config`, `done`)
and `runtime` hooks (`run`, `exit`). `createRuntime({ plugins })` and `build(ref, { plugins })`
take a list, applied in order.

    pnpm test    # runs them: packages/untainer/test/plugins.vm.test.ts
