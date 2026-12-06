// The README's banner (public/banner.png, 1280 by 512 px at twice that density): the name as the
// site's header sets it, over the chunks of node:24-alpine, lit where its start reads them (the
// same data as the landing's hero, .docs/data/node-chunks.json). Drawn as a page and captured in
// headless Chrome.
//   node site/scripts/banner.ts
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';

const site = new URL('../', import.meta.url);
const chunks = JSON.parse(readFileSync(new URL('.docs/data/node-chunks.json', site), 'utf8')) as {
  map: string;
};
// undocs brings Geist; the banner's line of text is set in it, as the site's is
const undocs = createRequire(new URL('package.json', site)).resolve('undocs/package.json');
const geist = createRequire(undocs).resolve(
  '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2',
);
const pixel = new URL('public/fonts/GeistPixel-Line.woff2', site).href;

const columns = 40;
const cells = chunks.map
  .split('')
  // '2' marks a chunk the start reads
  .map((state) => `<i${state === '2' ? ' class="read"' : ''}></i>`)
  .join('');
const html = `<!doctype html>
<meta charset="utf-8" />
<style>
  @font-face { font-family: 'Geist Pixel'; src: url('${pixel}') format('woff2'); }
  @font-face { font-family: 'Geist'; src: url('file://${geist}') format('woff2'); font-weight: 100 900; }
  html, body { margin: 0; }
  body { position: relative; width: 1280px; height: 512px; overflow: hidden; background: #0a0a0b; color: #f3f3f1; }
  .field {
    position: absolute; inset: 0; display: grid; grid-template-columns: repeat(${columns}, 1fr);
    align-content: start;
    /* calm where the name is read */
    mask-image: radial-gradient(ellipse 46% 52% at 50% 50%, rgb(0 0 0 / 0.1), #000 100%);
  }
  .field i { display: grid; place-items: center; aspect-ratio: 1; }
  .field i::after { content: ''; width: 5px; height: 5px; background: rgb(255 255 255 / 0.16); }
  .field .read::after { background: #ff6a3d; }
  main { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 22px; }
  h1 {
    margin: 0; display: flex; align-items: baseline; gap: 0.1em;
    font: 400 132px/1 'Geist Pixel'; letter-spacing: -0.02em; text-shadow: 0 6px 40px rgb(0 0 0 / 0.7);
  }
  h1 i { width: 0.2em; height: 0.2em; background: #ff6a3d; }
  p { margin: 0; font: 400 30px/1.2 'Geist'; letter-spacing: -0.015em; color: #a6a6a3; }
</style>
<div class="field">${cells}</div>
<main>
  <h1>untainer<i></i></h1>
  <p>Docker images, running in a browser tab.</p>
</main>`;

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({
  viewport: { width: 1280, height: 512 },
  deviceScaleFactor: 2,
});
// the fonts are local files, which a page without an origin may not load: the page is a file too
await page.goto(new URL('public/fonts/GeistPixel-LICENSE.txt', site).href);
await page.setContent(html, { waitUntil: 'load' });
await page.evaluate(() => document.fonts.ready);
const out = new URL('public/banner.png', site).pathname;
await page.screenshot({ path: out });
await browser.close();
console.log(out);
