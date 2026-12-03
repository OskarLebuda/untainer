// The worker variant: fetch, decode and hash here, the page's thread only gets the result.
import { opfs, runSet } from './decoders.mjs';

self.onmessage = async ({ data }) => {
  try {
    const result = data.opfs ? await opfs(data) : await runSet(data);
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: String(error?.stack ?? error) });
  }
};
