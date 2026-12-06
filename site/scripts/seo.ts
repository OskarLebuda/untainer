// What a built site still lacks for crawlers and link previews, written into .output/public after
// a build: sitemap.xml (every page, by its canonical address), a robots.txt that names it, and the
// pages' Open Graph cards (_og/**.png, 1200 by 630 px) in the site's own look, in place of the
// ones undocs draws. A card is a page captured in headless Chrome, as the README's banner is; its
// title and description are read from the built page, so the two cannot disagree.
//   node site/scripts/seo.ts          (pnpm build:demo and pnpm run deploy run it)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import type { BuiltPage } from './types.ts';

const SITE = 'https://untainer.dev';
const site = new URL('../', import.meta.url);
const out = new URL('.output/public/', site).pathname;
// directories of the output that hold no pages of their own
const NOT_PAGES = new Set(['_og', '_undocs', 'api', 'raw', 'demo', 'images', 'fonts', 'assets']);

/**
 * Undo the HTML escaping of an attribute's value.
 *
 * @param text - The value as it stands in the markup.
 * @returns The text it stands for.
 */
function unescape(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Escape text for HTML or XML.
 *
 * @param text - The text.
 * @returns It, safe between tags and in a quoted attribute.
 */
function escape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The built pages: every index.html of the output outside the directories that hold none.
 *
 * @returns Each page's path, title and description, the landing first.
 * @throws When a page has no title or description to put on its card.
 */
function builtPages(): BuiltPage[] {
  const pages: BuiltPage[] = [];
  for (const file of readdirSync(out, { recursive: true }) as string[]) {
    const parts = file.split('/');
    if (parts.at(-1) !== 'index.html' || NOT_PAGES.has(parts[0]!)) continue;
    const html = readFileSync(join(out, file), 'utf8');
    const title = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1];
    const description = /<meta name="description" content="([^"]*)"/.exec(html)?.[1];
    if (!title || !description) throw new Error(`${file}: no title or description`);
    const path = `/${parts.slice(0, -1).join('/')}`;
    pages.push({
      path,
      // a page's title ends with the site's name, which the card shows on its own
      title: unescape(title).replace(/ - untainer$/, ''),
      description: unescape(description),
    });
  }
  return pages.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * A page's address as its canonical link gives it: the apex host, no trailing slash.
 *
 * @param path - The page's path.
 * @returns The absolute URL.
 */
function address(path: string): string {
  return SITE + path;
}

/**
 * Write sitemap.xml and a robots.txt that points at it.
 *
 * @param pages - The built pages.
 * @returns Nothing.
 */
function writeSitemap(pages: BuiltPage[]): void {
  const urls = pages.map((page) => `  <url><loc>${escape(address(page.path))}</loc></url>`);
  writeFileSync(
    join(out, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`,
  );
  writeFileSync(
    join(out, 'robots.txt'),
    `User-agent: *\nDisallow:\n\nSitemap: ${SITE}/sitemap.xml\n`,
  );
}

// undocs brings Geist; the cards' text is set in it, as the site's is
const undocs = createRequire(new URL('package.json', site)).resolve('undocs/package.json');
const geist = createRequire(undocs).resolve(
  '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2',
);
const pixel = new URL('public/fonts/GeistPixel-Line.woff2', site).href;
const chunks = JSON.parse(readFileSync(new URL('.docs/data/node-chunks.json', site), 'utf8')) as {
  map: string;
};
const COLUMNS = 40;
const field = chunks.map
  .split('')
  // '2' marks a chunk the start of node:24-alpine reads
  .map((state) => `<i${state === '2' ? ' class="read"' : ''}></i>`)
  .join('');

/**
 * A page's card, as a document 1200 by 630 px.
 *
 * @param page - The page.
 * @returns The card's HTML.
 */
function card(page: BuiltPage): string {
  const landing = page.path === '/';
  const title = landing ? 'Docker images, running in a browser tab' : page.title;
  const section = landing ? '' : page.path.split('/')[1]!;
  return `<!doctype html>
<meta charset="utf-8" />
<style>
  @font-face { font-family: 'Geist Pixel'; src: url('${pixel}') format('woff2'); }
  @font-face { font-family: 'Geist'; src: url('file://${geist}') format('woff2'); font-weight: 100 900; }
  html, body { margin: 0; }
  body { position: relative; width: 1200px; height: 630px; overflow: hidden; background: #0a0a0b; color: #f3f3f1; font-family: 'Geist'; }
  .field {
    position: absolute; inset: 0; display: grid; grid-template-columns: repeat(${COLUMNS}, 1fr);
    align-content: start;
    /* calm where the text is read: the chunks show at the right and the bottom */
    mask-image: linear-gradient(100deg, rgb(0 0 0 / 0.06) 0%, rgb(0 0 0 / 0.1) 55%, #000 100%);
  }
  .field i { display: grid; place-items: center; aspect-ratio: 1; }
  .field i::after { content: ''; width: 5px; height: 5px; background: rgb(255 255 255 / 0.16); }
  .field .read::after { background: #ff6a3d; }
  main { position: absolute; inset: 0; display: flex; flex-direction: column; padding: 64px 72px; }
  .name { display: flex; align-items: baseline; gap: 0.1em; font: 400 44px/1 'Geist Pixel'; letter-spacing: -0.02em; }
  .name i { width: 0.2em; height: 0.2em; background: #ff6a3d; }
  .section { margin-left: auto; align-self: center; font: 500 22px/1 'Geist'; letter-spacing: 0.08em; text-transform: uppercase; color: #a6a6a3; }
  .top { display: flex; }
  h1 {
    margin: auto 0 0; max-width: 1000px; font: 400 ${title.length > 26 ? 76 : 96}px/1.02 'Geist Pixel';
    letter-spacing: -0.02em; text-wrap: balance; text-shadow: 0 6px 40px rgb(0 0 0 / 0.8);
  }
  p { margin: 28px 0 0; max-width: 900px; font: 400 30px/1.3 'Geist'; letter-spacing: -0.012em; color: #a6a6a3; text-shadow: 0 2px 24px rgb(0 0 0 / 0.9); }
  .foot { margin-top: 36px; display: flex; align-items: center; gap: 14px; font: 500 24px/1 'Geist'; color: #f3f3f1; }
  .foot i { width: 10px; height: 10px; background: #ff6a3d; }
</style>
<div class="field">${field}</div>
<main>
  <div class="top">
    <span class="name">untainer<i></i></span>
    ${section ? `<span class="section">${escape(section)}</span>` : ''}
  </div>
  <h1>${escape(title)}</h1>
  <p>${escape(page.description)}</p>
  <div class="foot"><i></i>untainer.dev${escape(landing ? '' : page.path)}</div>
</main>`;
}

/**
 * Draw every page's card over the one undocs made for it.
 *
 * @param pages - The built pages.
 * @returns Nothing, once the files are written.
 */
async function writeCards(pages: BuiltPage[]): Promise<void> {
  // Chrome by default; SITE_BROWSER=chromium takes Playwright's own, as the site's tests do
  const browser = await chromium.launch({
    ...(process.env.SITE_BROWSER === 'chromium' ? {} : { channel: 'chrome' }),
    headless: true,
  });
  const tab = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  // the fonts are local files, which a page without an origin may not load: the page is a file too
  await tab.goto(new URL('public/fonts/GeistPixel-LICENSE.txt', site).href);
  for (const page of pages) {
    await tab.setContent(card(page), { waitUntil: 'load' });
    await tab.evaluate(() => document.fonts.ready);
    // where the page's og:image points: /_og/<path>.png, the landing's at /_og/_index.png
    const file = join(out, '_og', `${page.path === '/' ? '/_index' : page.path}.png`);
    mkdirSync(dirname(file), { recursive: true });
    await tab.screenshot({ path: file });
  }
  await browser.close();
}

const pages = builtPages();
writeSitemap(pages);
await writeCards(pages);
console.log(`seo: sitemap.xml and robots.txt for ${pages.length} pages, and their cards in _og/`);
