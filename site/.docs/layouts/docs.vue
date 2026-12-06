<script setup lang="ts">
// The documentation's layout, in place of undocs' own: the site's header, every section and its
// pages down the left, the page in a column narrow enough to read, and (from the page itself)
// what is on it down the right. Three columns parted by hairlines, as the landing's sections are.
//
// The page inside is undocs' (`pages/[...slug].vue`): its markup is not ours, so the styles here
// are not scoped, and reach it under `.docs`.
import { computed, inject, type Ref } from 'vue';
import { useRoute } from 'undocs/src/app/router';

interface NavItem {
  title: string;
  path: string;
  root?: boolean;
  children?: NavItem[];
}

const navigation = inject<Ref<NavItem[]>>('navigation');
const route = useRoute();
const path = computed(() => route.path.replace(/(.)\/$/, '$1'));
// a section's own page is its first child, and is what its name links to
const sections = computed(() =>
  (navigation?.value ?? [])
    .filter((item) => !item.root && item.path !== '/')
    .map((item) => ({
      title: item.title,
      path: item.path,
      pages: (item.children ?? []).filter((page) => page.path !== item.path),
    })),
);
</script>

<template>
  <div class="docs">
    <TopBar />
    <div class="shell">
      <nav class="side" aria-label="Pages">
        <section v-for="section in sections" :key="section.path">
          <a
            class="head"
            :href="section.path"
            :aria-current="path === section.path ? 'page' : undefined"
            >{{ section.title }}</a
          >
          <ul v-if="section.pages.length">
            <li v-for="page in section.pages" :key="page.path">
              <a :href="page.path" :aria-current="path === page.path ? 'page' : undefined">{{
                page.title
              }}</a>
            </li>
          </ul>
        </section>
      </nav>
      <div class="content">
        <slot />
      </div>
    </div>
  </div>
</template>

<style>
.docs {
  /* what stays at the top while the page scrolls: undocs' header and, from 768 px, its tabs */
  --top: 4rem;
  color: var(--l-ink);
}
.docs .shell {
  max-width: 88rem;
  margin: 0 auto;
  padding: 0 var(--gutter);
}
.docs .side {
  display: none;
}
.docs .content {
  min-width: 0;
  padding-top: 2rem;
}
@media (min-width: 768px) {
  .docs {
    --top: 7rem;
  }
  .docs .shell {
    display: grid;
    grid-template-columns: 13rem minmax(0, 1fr);
  }
  .docs .side {
    display: block;
    position: sticky;
    top: var(--top);
    align-self: start;
    height: calc(100vh - var(--top));
    overflow-y: auto;
    padding: 2.5rem 1.5rem 2.5rem 0;
    box-shadow: 1px 0 0 var(--l-rule);
    font-size: 0.9375rem;
  }
  .docs .content {
    padding: 2.5rem 0 0 2.5rem;
  }
}
@media (min-width: 1024px) {
  .docs {
    /* the site's own header, which is fixed */
    --top: 4rem;
    padding-top: 4rem;
  }
}
@media (min-width: 1280px) {
  .docs .shell {
    grid-template-columns: 15rem minmax(0, 1fr);
  }
  .docs .content {
    padding: 3rem 0 0 3.5rem;
  }
}

/* the pages: a section's name, then its pages on a rule */
.docs .side section + section {
  margin-top: 2rem;
}
.docs .side a {
  display: block;
  color: var(--l-muted);
  text-decoration: none;
  transition: color 150ms ease;
}
.docs .side .head {
  color: var(--l-ink);
  font-weight: 600;
}
.docs .side ul {
  list-style: none;
  margin: 0.75rem 0 0;
  padding: 0;
  box-shadow: inset 1px 0 0 var(--l-rule);
}
.docs .side li a {
  position: relative;
  padding: 0.3rem 0 0.3rem 1rem;
  line-height: 1.4;
}
/* the chunk's square sits on the rule, beside the page shown */
.docs .side li a::before {
  content: '';
  position: absolute;
  left: -2px;
  top: 50%;
  width: 5px;
  height: 5px;
  margin-top: -2.5px;
  background: var(--l-accent);
  transform: scale(0);
  transition: transform 200ms var(--ease-out);
}
.docs .side a[aria-current] {
  color: var(--l-accent);
}
.docs .side li a[aria-current]::before {
  transform: none;
}
.docs .side a:focus-visible {
  outline: 2px solid var(--l-ink);
  outline-offset: 2px;
}
@media (hover: hover) and (pointer: fine) {
  .docs .side a:not([aria-current]):hover {
    color: var(--l-ink);
  }
}

/* the page: its text in a readable column, and what is on it at the right from 1280 px */
.docs .content > div > div:first-child {
  max-width: 46rem;
  padding: 0;
}
.docs .content > div > div:nth-child(2) {
  display: none;
}
@media (min-width: 1280px) {
  .docs .content > div {
    display: grid;
    grid-template-columns: minmax(0, 46rem) 13rem;
    justify-content: space-between;
    gap: 3rem;
  }
  .docs .content > div > div:nth-child(2) {
    display: block;
    margin-top: -3rem;
    padding-left: 1.5rem;
    box-shadow: inset 1px 0 0 var(--l-rule);
  }
  .docs .content > div > div:nth-child(2) > div {
    top: var(--top);
    max-height: calc(100vh - var(--top));
    padding-top: 3rem;
  }
}
/* "On this page", as a label */
.docs .content > div > div:nth-child(2) > div > p {
  margin-bottom: 1rem;
  color: var(--l-muted);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  font-weight: 500;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.docs .toc-progress {
  background: var(--l-accent);
}

/* the page's head: where it is, its title in the site's pixel face, and what it is about */
.docs .content nav[aria-label='Breadcrumb'] ol {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--l-accent);
}
.docs .content nav[aria-label='Breadcrumb'] ol:empty {
  display: none;
}
.docs .content div:has(> nav[aria-label='Breadcrumb']):not(:has(li)) {
  display: none;
}
.docs .content h1 {
  font-family: var(--l-pixel);
  font-size: clamp(2.25rem, 1.6rem + 2.4vw, 3.25rem);
  font-weight: 400;
  letter-spacing: -0.02em;
  line-height: 1.1;
}
.docs .content h1 + div button {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--l-rule);
  color: var(--l-muted);
}

/* the text */
.docs .md {
  color: #d9d9d6;
  font-size: 1rem;
  line-height: 1.75;
}
.docs .md h2 {
  margin-top: 3.5rem;
  padding-top: 0;
  border-top: 0;
  font-size: 1.75rem;
  line-height: 1.2;
  letter-spacing: -0.035em;
}
.docs .md h3 {
  margin-top: 2.5rem;
  font-size: 1.25rem;
  letter-spacing: -0.02em;
}
.docs .md h2,
.docs .md h3,
.docs .md h4 {
  color: var(--l-ink);
  scroll-margin-top: calc(var(--top) + 1.5rem);
}
.docs .md strong {
  color: var(--l-ink);
}
.docs .md a {
  font-weight: inherit;
  text-decoration-color: rgb(255 106 61 / 0.4);
  text-underline-offset: 3px;
  transition: text-decoration-color 150ms ease;
}
.docs .md a:hover {
  text-decoration: underline;
  text-decoration-color: currentColor;
}
.docs .md .md-anchor {
  text-decoration: none;
}
.docs .md ul {
  list-style-type: square;
}
.docs .md li::marker {
  color: var(--l-muted);
}
.docs .md :not(pre) > code {
  padding: 0.1rem 0.35rem;
  border: 0;
  background: rgb(255 255 255 / 0.08);
  color: var(--l-ink);
  font-size: 0.85em;
}
.docs .md hr {
  border-color: var(--l-rule);
}
.docs .md blockquote {
  border-left: 1px solid var(--l-accent);
  font-style: normal;
}

/* code: a dark sheet with a hairline, and the file's name on a bar when it has one */
.docs .md .prose-pre {
  margin: 1.5rem 0;
  background: #0d0d0e;
  border-color: var(--l-rule);
}
.docs .md .prose-pre > div:first-child:not(.code-hl-wrapper) {
  min-height: 2.5rem;
  background: none;
  font-family: var(--font-mono);
  font-weight: 400;
}
/* the copy button: on the file's bar when there is one, else in the corner, on a ground of its
   own that fades the line under it out */
.docs .md .prose-pre > button {
  top: 0.8rem;
  right: 0.75rem;
  border: 0;
  background: #0d0d0e;
  box-shadow:
    inset 0 0 0 1px var(--l-rule),
    -0.75rem 0 0.75rem 0.25rem #0d0d0e;
}
.docs .md .prose-pre > div:first-child:not(.code-hl-wrapper) ~ button {
  top: 0.375rem;
  right: 0.5rem;
  box-shadow: inset 0 0 0 1px var(--l-rule);
}
.docs .md .prose-pre > button:focus-visible {
  opacity: 1;
  outline: 2px solid var(--l-ink);
  outline-offset: 2px;
}
.docs .md .prose-pre .code-hl-wrapper,
.docs .md .prose-pre pre {
  font-size: 0.8125rem;
  line-height: 1.7;
}
.docs .md .prose-pre pre,
.docs .md .prose-pre .code-hl {
  padding: 1rem 1.25rem;
}

/* a callout: the same sheet, marked by a square in the colour of its kind */
.docs .md .alert {
  margin: 1.75rem 0;
  padding: 1rem 1.25rem;
}
.docs .md .alert-title {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  font-weight: 500;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.docs .md .alert-title svg {
  display: none;
}
.docs .md .alert-title::before {
  content: '';
  width: 0.5rem;
  height: 0.5rem;
  background: currentColor;
}
.docs .md .alert-body {
  color: #d9d9d6;
}
.docs .md .alert-body > :first-child {
  margin-top: 0;
}
.docs .md .alert-body > :last-child {
  margin-bottom: 0;
}

/* a table: ruled under each row, its head as a label */
.docs .md th,
.docs .md td {
  padding: 0.6rem 1rem 0.6rem 0;
  border: 0;
  border-bottom: 1px solid var(--l-rule);
  vertical-align: top;
}
.docs .md th {
  background: none;
  color: var(--l-muted);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  font-weight: 500;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.docs .md thead th:empty {
  padding: 0;
}
/* a row's name stays on one line where it is code, and its column never gets too narrow to read */
.docs .md td:first-child {
  min-width: 7.5rem;
}
.docs .md td:first-child code {
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .docs .side a,
  .docs .side li a::before {
    transition: none;
  }
}
</style>
