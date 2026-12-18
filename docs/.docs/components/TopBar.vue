<script setup lang="ts">
// The site's header on a wide screen, on the landing and on every documentation page (below
// 1024 px undocs' header stays, with its drawer). It also carries what the whole site shares: the
// colours, and the rule that the site is dark whatever was chosen before. One row: the name, the documentation's sections, search and the way in. A section
// opens a panel of its pages under the row; the panel is one surface that changes its size and
// slides its content sideways when the pointer moves to another section.
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import { useRoute } from 'undocs/src/app/router';
import { useDocsSearch } from 'undocs/src/app/composables/useDocsSearch';

interface NavItem {
  title: string;
  path: string;
  root?: boolean;
  children?: NavItem[];
}

// What undocs' navigation does not carry: a line about each page, and its icon (the paths of a
// 24 px drawing, stroked). A page not listed here still shows, with the first icon and no line.
const PAGES: Record<string, { text: string; icon: string }> = {
  '/guide': {
    text: 'Build an image, then run it in Node and in a browser',
    icon: 'M4 4h16v16H4z M10 8l5 4-5 4z',
  },
  '/concepts/images': {
    text: 'How an OCI image becomes a directory of static files',
    icon: 'M12 3l9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5',
  },
  '/concepts/chunks': {
    text: '256 KiB pieces, fetched when the guest reads them',
    icon: 'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z',
  },
  '/concepts/runtime': {
    text: 'One VM, and the containers that share it',
    icon: 'M7 7h10v10H7z M10 3v4 M14 3v4 M10 17v4 M14 17v4 M3 10h4 M3 14h4 M17 10h4 M17 14h4',
  },
  '/concepts/memory': {
    text: 'One pool for the whole VM, fixed when it boots',
    icon: 'M3 7h18v9H3z M7 10v3 M11 10v3 M15 10v3 M6 16v3 M18 16v3',
  },
  '/concepts/network': {
    text: 'None by default, and what each way of giving one opens',
    icon: 'M12 3v6 M6 21v-6h12v6 M12 9v6 M3 21h6 M15 21h6 M9 3h6',
  },
  '/concepts/security': {
    text: 'The boundary is the VM, not the container',
    icon: 'M12 3l8 3v6c0 4.5-3.2 7.6-8 9-4.8-1.4-8-4.5-8-9V6z',
  },
  '/guides/postgres-in-the-browser': {
    text: 'The official postgres image, run in a tab',
    icon: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  },
  '/guides/vitest': {
    text: 'A real Postgres or Redis in tests, without Docker',
    icon: 'M4 4h16v16H4z M8 12l3 3 5-6',
  },
  '/guides/hosting': {
    text: 'Serve images from a Git repository',
    icon: 'M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9s1.3-6.4 3.8-9z',
  },
  '/guides/compose': {
    text: "A compose file's services, in one VM",
    icon: 'M9 3h6v6H9z M3 15h6v6H3z M15 15h6v6h-6z M12 9v3 M6 15v-3h12v3',
  },
  '/guides/plugins': {
    text: 'Resolvers, chunk stores, build and runtime hooks',
    icon: 'M9 3v5 M15 3v5 M6 8h12v4a6 6 0 01-12 0z M12 18v3',
  },
  '/guides/internet-in-the-browser': {
    text: 'npm install and apk add in a tab, through a wisp server',
    icon: 'M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M8 7l-3 5 3 5 M16 7l3 5-3 5',
  },
  '/reference/cli': {
    text: 'Every command and option',
    icon: 'M3 5h18v14H3z M7 10l3 2-3 2 M12 15h4',
  },
  '/reference/sdk': {
    text: 'createRuntime, containers, volumes, images',
    icon: 'M8 7l-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16',
  },
  '/reference/format': {
    text: 'The manifest, the layers and the chunks on disk',
    icon: 'M6 3h8l4 4v14H6z M14 3v4h4 M9 12h6 M9 16h6',
  },
  '/reference/limits': {
    text: 'What untainer does not do, or does at a cost',
    icon: 'M12 3a9 9 0 100 18 9 9 0 000-18z M5.6 5.6l12.8 12.8',
  },
  '/reference/comparison': {
    text: 'Next to other ways to run software in a browser',
    icon: 'M4 5h6v14H4z M14 5h6v14h-6z M10 12h4',
  },
  '/reference/credits': {
    text: 'unkernel, and the projects the design comes from',
    icon: 'M12 20s-7-4.4-7-10a4 4 0 017-2.6 4 4 0 017 2.6c0 5.6-7 10-7 10z',
  },
};

const navigation = inject<Ref<NavItem[]>>('navigation');
// a section's own page is its first child; what is listed are the pages after it, or that page
// alone when there are none
const sections = computed(() =>
  (navigation?.value ?? [])
    .filter((item) => !item.root && item.path !== '/')
    .map((item) => {
      const rest = (item.children ?? []).filter((page) => page.path !== item.path);
      return {
        title: item.title,
        path: item.path,
        pages: (rest.length ? rest : [item]).map((page) => ({
          title: page.title,
          path: page.path,
          text: PAGES[page.path]?.text,
          icon: PAGES[page.path]?.icon ?? PAGES['/guide']!.icon,
        })),
      };
    }),
);
const search = useDocsSearch();
const route = useRoute();
// the section the page shown belongs to, if any
const here = computed(() =>
  sections.value.findIndex(
    (section) => route.path === section.path || route.path.startsWith(`${section.path}/`),
  ),
);

// The site has one look. undocs keeps a visitor's colour mode and accent in localStorage and
// applies them from its own inline script; this one runs in the head too, and leaves the same
// answer whichever of the two runs first: the stored mode is dark, the stored accent is gone, and
// undocs is told the mode is pinned (which also takes its toggle away). The head is unhead's,
// reached as undocs' app provides it: the package itself cannot be imported from here.
inject<{ push: (input: object) => unknown }>('usehead')?.push({
  // the name's first letter and its square, as the header sets them
  link: [
    { key: 'icon', rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
    // the headline's font, asked for with the page instead of once the stylesheet has been read
    {
      key: 'pixel',
      rel: 'preload',
      as: 'font',
      type: 'font/woff2',
      href: '/fonts/GeistPixel-Line.woff2',
      crossorigin: 'anonymous',
    },
  ],
  script: [
    {
      key: 'one-look',
      innerHTML:
        "try{localStorage.setItem('undocs-color-mode','dark');localStorage.removeItem('undocs-theme-color')}catch{}" +
        "window.__UNDOCS_FORCED_MODE__='dark';document.getElementById('undocs-user-brand')?.remove();" +
        "document.documentElement.classList.add('dark');document.documentElement.classList.remove('light');",
    },
  ],
});

// What a crawler or a link preview needs and undocs does not write: the page's one address (the
// apex host, no trailing slash, which is also how the pages are served), and what kind of thing it
// is. The landing also says, as data, that this is a piece of software and where its code is.
const SITE = 'https://untainer.dev';
/**
 * The head tags that depend on the page shown.
 *
 * @param path - The route's path.
 * @returns unhead's input: the canonical link, Open Graph's address and type, and the landing's
 *   structured data.
 */
function pageHead(path: string): object {
  const url = SITE + (path === '/' ? '/' : path.replace(/\/+$/, ''));
  return {
    link: [{ key: 'canonical', rel: 'canonical', href: url }],
    meta: [
      { key: 'og:url', property: 'og:url', content: url },
      { key: 'og:type', property: 'og:type', content: path === '/' ? 'website' : 'article' },
      { key: 'og:site_name', property: 'og:site_name', content: 'untainer' },
      { key: 'og:locale', property: 'og:locale', content: 'en_US' },
      { key: 'theme-color', name: 'theme-color', content: '#0a0a0b' },
    ],
    script:
      path === '/'
        ? [
            {
              key: 'ld',
              type: 'application/ld+json',
              innerHTML: JSON.stringify({
                '@context': 'https://schema.org',
                '@type': 'SoftwareSourceCode',
                name: 'untainer',
                description:
                  'Turns OCI images into lazily loaded micro-images and runs them as containers in a Linux VM compiled to WebAssembly, in Node and in the browser.',
                url: SITE,
                codeRepository: 'https://github.com/OskarLebuda/untainer',
                programmingLanguage: 'TypeScript',
                license: 'https://opensource.org/licenses/MIT',
              }),
            },
          ]
        : [],
  };
}
const pageEntry = inject<{ push: (input: object) => { patch: (input: object) => void } }>(
  'usehead',
)?.push(pageHead(route.path));
watch(
  () => route.path,
  (path) => pageEntry?.patch(pageHead(path)),
);

const open = ref<number>();
// which way the content travels: 1 when the pointer moved to a section on the right
const direction = ref(0);
const triggers = ref<HTMLElement[]>([]);
const panels = ref<HTMLElement[]>([]);
const size = ref({ width: 0, height: 0 });
const marker = ref({ x: 0, shown: false });
let closing: ReturnType<typeof setTimeout> | undefined;

/**
 * Point the header at a section: move the marker under it and, when it has pages, open its panel.
 *
 * @param index - The section's position in the row.
 * @returns Nothing.
 */
function point(index: number): void {
  clearTimeout(closing);
  const trigger = triggers.value[index];
  if (trigger) marker.value = { x: trigger.offsetLeft + trigger.offsetWidth / 2, shown: true };
  direction.value = open.value === undefined ? 0 : Math.sign(index - open.value);
  open.value = index;
  void nextTick(() => {
    const panel = panels.value[index];
    if (panel) size.value = { width: panel.offsetWidth, height: panel.offsetHeight };
  });
}

/**
 * Close the panel, after a moment in which the pointer may still come back.
 *
 * @param wait - Milliseconds to wait first.
 * @returns Nothing.
 */
function leave(wait = 140): void {
  clearTimeout(closing);
  closing = setTimeout(() => {
    open.value = undefined;
    rest();
  }, wait);
}

/**
 * Put the marker back under the section of the page shown, or hide it when there is none.
 *
 * @returns Nothing.
 */
function rest(): void {
  const trigger = triggers.value[here.value];
  marker.value = trigger
    ? { x: trigger.offsetLeft + trigger.offsetWidth / 2, shown: true }
    : { ...marker.value, shown: false };
}

// a link in the panel was followed: the panel goes, and the marker moves to the new section
watch(
  () => route.path,
  () => {
    clearTimeout(closing);
    open.value = undefined;
    void nextTick(rest);
  },
);
onMounted(rest);
onBeforeUnmount(() => clearTimeout(closing));
</script>

<template>
  <header class="top" @keydown.esc="leave(0)">
    <a class="name" href="/" aria-label="untainer">untainer<i /></a>
    <nav aria-label="Documentation" @pointerleave="leave()" @focusout="leave()">
      <ul>
        <li v-for="(section, i) in sections" :key="section.path">
          <a
            :ref="(el) => el && (triggers[i] = el as HTMLElement)"
            :href="section.path"
            :class="{ on: open === i || here === i }"
            :aria-expanded="open === i"
            :aria-current="here === i ? 'true' : undefined"
            @pointerenter="point(i)"
            @focus="point(i)"
            >{{ section.title }}</a
          >
        </li>
      </ul>
      <i
        class="marker"
        :class="{ shown: marker.shown }"
        :style="{ transform: `translateX(${marker.x}px)` }"
      />
      <div class="drop" :class="{ shown: open !== undefined }" @pointerenter="point(open ?? 0)">
        <div class="surface" :style="{ width: `${size.width}px`, height: `${size.height}px` }">
          <ul
            v-for="(section, i) in sections"
            :key="section.path"
            :ref="(el) => el && (panels[i] = el as HTMLElement)"
            :class="['panel', { on: open === i, wide: section.pages.length > 3 }]"
            :style="{ '--from': direction }"
            :inert="open !== i"
          >
            <li v-for="page in section.pages" :key="page.path">
              <a :href="page.path">
                <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                  <path :d="page.icon" />
                </svg>
                <span>
                  <strong>{{ page.title }}</strong>
                  <small v-if="page.text">{{ page.text }}</small>
                </span>
              </a>
            </li>
          </ul>
        </div>
      </div>
    </nav>
    <div class="tools">
      <button type="button" class="search" @click="search.toggle()">Search <kbd>⌘K</kbd></button>
      <a
        class="icon"
        href="https://github.com/OskarLebuda/untainer"
        aria-label="untainer on GitHub"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path
            fill="currentColor"
            d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
          />
        </svg>
      </a>
      <a class="start" href="/guide">Get started</a>
    </div>
  </header>
</template>

<style>
/* Geist Pixel (Vercel, SIL Open Font License 1.1: public/fonts/GeistPixel-LICENSE.txt) */
@font-face {
  font-family: 'Geist Pixel';
  src: url('/fonts/GeistPixel-Line.woff2') format('woff2');
  /* a small file, asked for with the page (the preload above), so it is there for the first frame
     nearly always; when it is not, the headline shows in the fallback rather than not at all */
  font-display: swap;
}
/* What every page shares. The selectors are doubled so these win over undocs' own tokens (and
   over an accent a visitor picked before the picker was taken away), wherever the sheets land. */
html:root:root:root {
  color-scheme: dark;
  --l-pixel: 'Geist Pixel', var(--font-mono, ui-monospace, monospace);
  --l-bg: #0a0a0b;
  --l-surface: #161617;
  --l-surface-2: #232325;
  --l-ink: #f3f3f1;
  --l-muted: #a6a6a3;
  --l-accent: #ff6a3d;
  --l-accent-ink: #0a0a0b;
  --l-rule: rgb(255 255 255 / 0.1);
  --gutter: 1rem;
  --edge: max(var(--gutter), calc((100vw - 88rem) / 2 + var(--gutter)));
  --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
  /* undocs' tokens, in the same colours */
  --background: var(--l-bg);
  --foreground: var(--l-ink);
  --card: #111112;
  --muted: var(--l-surface);
  --muted-foreground: var(--l-muted);
  --accent: var(--l-surface-2);
  --primary: var(--l-ink);
  --primary-foreground: var(--l-bg);
  --border: var(--l-rule);
  --input: rgb(255 255 255 / 0.2);
  --ring: var(--l-accent);
  --brand: var(--l-accent);
  --brand-foreground: var(--l-accent-ink);
  --brand-hover-toward: var(--l-ink);
  --radius: 0px;
  /* callouts are told apart by the colour of their title, not by a tinted ground */
  --info: var(--l-accent);
  --info-tint: #111112;
  --info-border: var(--l-rule);
  --success-tint: #111112;
  --success-border: var(--l-rule);
  --warning-tint: #111112;
  --warning-border: var(--l-rule);
  --danger-tint: #111112;
  --danger-border: var(--l-rule);
  --important-tint: #111112;
  --important-border: var(--l-rule);
}
@media (min-width: 768px) {
  html:root:root:root {
    --gutter: 2rem;
  }
}
/* the square of a chunk is the site's one shape: nothing is rounded */
html [class*='rounded-'] {
  border-radius: 0;
}
/* code is coloured the same in the documentation and on the landing: keywords in the accent,
   names (a YAML key, a shell variable) in its lighter tint, calls blue, types green, strings
   sand, numbers violet; what is left is a step below the ink, so the colours carry */
html .code-hl,
html .prose-pre pre {
  color: #cfcfcc;
}
html .shj-kwd {
  color: var(--l-accent);
}
html .shj-var {
  color: #ffb089;
}
html .shj-str {
  color: #e9c79a;
}
html .shj-func,
html .shj-section {
  color: #8fc1ff;
}
html .shj-type,
html .shj-class {
  color: #86d9b9;
}
html .shj-num,
html .shj-bool {
  color: #c9a8ff;
}
html .shj-oper,
html .shj-bracket {
  color: #85858a;
}
html .shj-cmnt {
  color: #77777c;
  font-style: normal;
}
/* on a wide screen this header stands in for undocs' header and its section tabs */
@media (min-width: 1024px) {
  .ug-page:has(.top) > header.sticky,
  .ug-page:has(.top) > header.sticky + div.sticky {
    display: none;
  }
}
/* undocs' own header, where it stays: the name as on the wide screen */
.ug-page > header.sticky a[aria-label='untainer'] {
  font-family: var(--l-pixel);
  font-weight: 400;
  font-size: 1.5rem;
}
</style>

<style>
/* The search palette (undocs' own, teleported to the body): the site's surface instead of tinted
   glass, hairlines for edges, a square where a result's icon was, and the accent on what matched. */
html [role='dialog'].search-panel {
  background: rgb(13 13 14 / 0.9);
  -webkit-backdrop-filter: blur(20px) saturate(1.2);
  backdrop-filter: blur(20px) saturate(1.2);
  border: 0;
  box-shadow:
    0 0 0 1px rgb(255 255 255 / 0.12),
    0 30px 80px rgb(0 0 0 / 0.6);
  color: var(--l-ink);
}
/* the page behind steps back further than undocs dims it */
html body > div.fixed.inset-0.z-50:has(+ .search-panel) {
  background: rgb(5 5 6 / 0.62);
}
.search-panel > div,
.search-panel > div > div,
.search-panel .border-b,
.search-panel .border-l {
  border-color: var(--l-rule);
}
.search-panel input {
  padding-block: 1.05rem;
  font-size: 0.9375rem;
  color: var(--l-ink);
  caret-color: var(--l-accent);
}
.search-panel input::placeholder {
  color: var(--l-muted);
}
.search-panel > div:first-of-type > svg:first-child {
  color: var(--l-accent);
}
/* results */
.search-panel button[data-active] {
  background: none;
  color: var(--l-muted);
  transition: none;
}
.search-panel button[data-active]:hover {
  background: rgb(255 255 255 / 0.04);
  color: var(--l-ink);
}
.search-panel button[data-active='true'] {
  background: rgb(255 255 255 / 0.07);
  color: var(--l-ink);
}
.search-panel button[data-active] .font-medium {
  gap: 0.7rem;
  font-weight: 450;
}
/* a result's icon becomes the square the sidebar marks a page with */
.search-panel button[data-active] .font-medium > svg {
  width: 6px;
  height: 6px;
  flex: none;
  margin-inline: 3px;
  background: rgb(255 255 255 / 0.22);
}
.search-panel button[data-active] .font-medium > svg > * {
  display: none;
}
.search-panel button[data-active='true'] .font-medium > svg {
  background: var(--l-accent);
}
/* the path above a result, not the snippet a phone shows below it */
.search-panel button[data-active] .text-xs:not([class*='md:hidden']) {
  color: var(--l-muted);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 0.6875rem;
}
.search-panel mark {
  background: none;
  color: var(--l-accent);
  font-weight: inherit;
}
/* the preview: where the result is, then the page itself, quieter than when it is read */
.search-panel .text-label-12 {
  color: var(--l-muted);
}
.search-panel .min-w-0.flex-col > .border-b .text-label-12 {
  font-family: var(--font-mono, ui-monospace, monospace);
}
.search-panel .min-w-0.flex-col > .border-b > svg {
  display: none;
}
.search-panel .md-preview {
  color: var(--l-muted);
  font-size: 0.875rem;
}
.search-panel .md-preview :is(h1, h2, h3, h4) {
  color: var(--l-ink);
  font-weight: 500;
}
.search-panel .md-preview pre {
  background: var(--l-surface);
  border: 0;
  box-shadow: 0 0 0 1px var(--l-rule);
}
/* the keys at the foot */
.search-panel kbd {
  background: none;
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.16);
  color: var(--l-muted);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 0.6875rem;
}
.search-panel ::-webkit-scrollbar {
  width: 6px;
}
.search-panel ::-webkit-scrollbar-thumb {
  background: rgb(255 255 255 / 0.14);
}
.search-panel * {
  scrollbar-width: thin;
  scrollbar-color: rgb(255 255 255 / 0.14) transparent;
}
</style>

<style scoped>
.top {
  display: none;
}
@media (min-width: 1024px) {
  .top {
    position: fixed;
    inset: 0 0 auto;
    z-index: 50;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    height: 4rem;
    padding: 0 var(--edge);
    color: var(--l-ink);
    font-size: 0.9375rem;
    /* its ground from the first frame: the page's colour, with what is behind blurred through */
    background: rgb(10 10 11 / 0.72);
    backdrop-filter: blur(18px) saturate(160%);
    box-shadow: 0 1px 0 rgb(255 255 255 / 0.08);
  }
}
.name {
  justify-self: start;
  display: inline-flex;
  align-items: baseline;
  gap: 0.12em;
  font-family: var(--l-pixel);
  font-size: 1.625rem;
  line-height: 1;
  color: inherit;
  text-decoration: none;
}
.name i {
  width: 0.2em;
  height: 0.2em;
  background: var(--l-accent);
}
nav {
  position: relative;
}
nav > ul {
  display: flex;
  list-style: none;
  margin: 0;
  padding: 0;
}
nav > ul a {
  display: flex;
  align-items: center;
  height: 4rem;
  padding: 0 1rem;
  color: var(--l-muted);
  font-weight: 500;
  text-decoration: none;
  transition: color 180ms ease;
}
nav > ul a.on,
nav > ul a:focus-visible {
  color: var(--l-ink);
  outline: 0;
}
/* the chunk's square travels under the row to the section pointed at */
.marker {
  position: absolute;
  left: -3px;
  bottom: 0.85rem;
  width: 6px;
  height: 6px;
  background: var(--l-accent);
  opacity: 0;
  transition:
    transform 320ms var(--ease-out),
    opacity 180ms ease;
}
.marker.shown {
  opacity: 1;
}
.drop {
  position: absolute;
  top: 100%;
  left: 50%;
  display: flex;
  justify-content: center;
  width: 0;
  /* a gap the pointer can cross without the panel closing */
  padding-top: 0.5rem;
  visibility: hidden;
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
  transform-origin: top center;
  transition:
    opacity 140ms ease,
    transform 140ms var(--ease-out),
    visibility 0s 140ms;
}
.drop.shown {
  visibility: visible;
  opacity: 1;
  transform: none;
  transition:
    opacity 200ms ease,
    transform 260ms var(--ease-out);
}
.surface {
  position: relative;
  flex: none;
  overflow: hidden;
  background: #0c0c0d;
  box-shadow:
    0 0 0 1px rgb(255 255 255 / 0.1),
    0 24px 60px rgb(0 0 0 / 0.6);
  transition:
    width 280ms var(--ease-out),
    height 280ms var(--ease-out);
}
/* a frame inside the surface's edge, as a window in its sash */
.surface::after {
  content: '';
  position: absolute;
  inset: 6px;
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.07);
  pointer-events: none;
}
.panel {
  position: absolute;
  top: 0;
  left: 50%;
  display: grid;
  width: 23rem;
  margin: 0 0 0 -11.5rem;
  padding: 0.875rem;
  list-style: none;
  opacity: 0;
  transform: translateX(calc(var(--from) * -2.5rem));
  transition:
    opacity 160ms ease,
    transform 280ms var(--ease-out);
}
.panel.wide {
  grid-template-columns: 1fr 1fr;
  width: 43rem;
  margin-left: -21.5rem;
}
.panel.on {
  opacity: 1;
  transform: none;
  transition-delay: 40ms;
}
.panel a {
  display: flex;
  align-items: flex-start;
  /* the whole cell of its row: a hover is as tall as its neighbour's */
  height: 100%;
  gap: 0.875rem;
  padding: 0.75rem 0.875rem;
  color: var(--l-muted);
  text-decoration: none;
  transition: background-color 150ms ease;
}
.panel svg {
  flex: none;
  margin-top: 0.1rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: square;
  stroke-linejoin: miter;
  transition: color 150ms ease;
}
.panel a span {
  display: grid;
  gap: 0.2rem;
}
.panel strong {
  color: var(--l-ink);
  font-weight: 500;
  line-height: 1.3;
}
.panel small {
  font-size: 0.875rem;
  line-height: 1.4;
}
.panel a:focus-visible {
  outline: 2px solid var(--l-ink);
  outline-offset: -2px;
}
.tools {
  justify-self: end;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.search {
  display: inline-flex;
  align-items: center;
  gap: 1.5rem;
  height: 2.25rem;
  padding: 0 0.5rem 0 0.875rem;
  border: 0;
  background: rgb(255 255 255 / 0.06);
  color: var(--l-muted);
  font: inherit;
  font-size: 0.875rem;
  cursor: pointer;
  transition:
    background-color 180ms ease,
    color 180ms ease,
    transform 140ms var(--ease-out);
}
.search:active {
  transform: scale(0.97);
}
kbd {
  padding: 0.1rem 0.4rem;
  background: rgb(255 255 255 / 0.08);
  font: inherit;
  font-size: 0.75rem;
}
.icon {
  display: grid;
  place-items: center;
  width: 2.25rem;
  height: 2.25rem;
  color: var(--l-muted);
  transition: color 180ms ease;
}
.start {
  display: inline-flex;
  align-items: center;
  min-height: 2.25rem;
  padding: 0 0.875rem;
  background: var(--l-accent);
  color: var(--l-accent-ink);
  font-size: 0.875rem;
  font-weight: 600;
  text-decoration: none;
  transition:
    transform 140ms var(--ease-out),
    background-color 180ms ease;
}
.start:active {
  transform: scale(0.97);
}
.start:focus-visible,
.search:focus-visible,
.icon:focus-visible,
.name:focus-visible {
  outline: 2px solid var(--l-ink);
  outline-offset: 2px;
}
@media (hover: hover) and (pointer: fine) {
  nav > ul a:hover,
  .icon:hover,
  .search:hover {
    color: var(--l-ink);
  }
  .search:hover {
    background: rgb(255 255 255 / 0.1);
  }
  .start:hover {
    background: #ff8259;
  }
  .panel a:hover {
    background: rgb(255 255 255 / 0.05);
  }
  .panel a:hover svg {
    color: var(--l-accent);
  }
}
@media (prefers-reduced-motion: reduce) {
  .marker,
  .drop,
  .drop.shown,
  .surface,
  .panel {
    transition: opacity 120ms ease;
    transform: none;
  }
  .marker {
    transition: none;
  }
}
@media (prefers-reduced-transparency: reduce) {
  .top {
    background: var(--l-bg);
    backdrop-filter: none;
  }
}
</style>
