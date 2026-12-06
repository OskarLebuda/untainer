// Put the demo's image next to the site: the node:24-alpine micro-image with its boot bundle,
// built by `untainer build node:24-alpine -o images/node-24-alpine-laid --probe http:3000/ -- node
// -e "<a server on 3000>"`, copied to docs/public/images/node-24-alpine/ (not in git).
//   node docs/scripts/demo-image.ts [image dir]
import { cpSync, rmSync } from 'node:fs';

const from = process.argv[2] ?? 'images/node-24-alpine-laid';
const to = new URL('../public/images/node-24-alpine/', import.meta.url).pathname;
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
console.log(`${from} -> ${to}`);
