// The smoke test in the installed Safari: open the page with ?auto=1 and wait for its result.
//   node spikes/20-browsers/safari.mjs
import { execSync } from 'node:child_process';
import { serve } from '../17-browser/server.mjs';

let done;
const result = new Promise((ok) => (done = ok));
const server = await serve(0, { onPost: (_url, body) => done(body) });
const url = `http://127.0.0.1:${server.address().port}/spikes/20-browsers/page.html?auto=1`;
execSync(`open -a Safari '${url}'`);
const timeout = setTimeout(() => done(JSON.stringify({ error: 'no result in 5 minutes' })), 300_000);
const body = await result;
clearTimeout(timeout);
console.log(JSON.stringify({ browser: 'Safari', version: execSync("defaults read /Applications/Safari.app/Contents/Info CFBundleShortVersionString", { encoding: 'utf8' }).trim(), ...JSON.parse(body) }, null, 1));
try {
  execSync(`osascript -e 'tell application "Safari" to close (every tab of every window whose URL contains "spikes/20-browsers")'`);
} catch {}
server.close();
