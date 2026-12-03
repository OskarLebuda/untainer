// The hello image from GitHub by reference, on Node, cold (empty store and cache): time from
// loadImage() to ready, and the requests made to the hosting.
//   node spikes/26-gh-live/node.mjs <reference>
import * as untainer from '../../packages/untainer/dist/node.mjs';

const ref = process.argv[2];
const requests = [];
const fetchCounted = (input, init) => {
  requests.push(String(input instanceof Request ? input.url : input));
  return fetch(input, init);
};
const t0 = performance.now();
const image = await untainer.loadImage(ref, { store: untainer.memoryStore(), cache: untainer.createChunkCache(), fetch: fetchCounted });
const rt = await untainer.createRuntime({ images: [image] });
const t1 = performance.now();
const web = await rt.run(image, { name: 'web' });
await web.ready({ timeout: 120_000 });
const readyMs = Math.round(performance.now() - t1);
const text = await (await web.fetch('/')).text();
await rt.shutdown({ timeout: 1000 });
console.log(JSON.stringify({
  host: `node ${process.version}`,
  ref,
  ok: text === 'hello from untainer\n',
  loadAndBootMs: Math.round(t1 - t0),
  readyMs,
  requests: requests.length,
  byKind: { manifest: requests.filter((u) => u.endsWith('manifest.json')).length, index: requests.filter((u) => u.includes('/layers/')).length, chunks: requests.filter((u) => u.includes('/chunks/')).length },
}));
