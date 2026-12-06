<script setup lang="ts">
// Build, host, run: three rows, and one terminal window that shows the row pointed at (or
// focused). On a narrow or touch screen each row carries its own window.
import { ref } from 'vue';

const active = ref(0);
const steps = [
  {
    name: 'Build',
    text: 'An OCI image becomes one read-only file system, cut into chunks named by their hash.',
    window: 'sh',
    code: `$ untainer build node:24-alpine

dist/node-24-alpine/
  manifest.json        how to run it
  layers/<hash>.json   the list of chunks
  chunks/              one file per chunk`,
  },
  {
    name: 'Host',
    text: 'The result is static files. Any CDN serves them; so does a GitHub repository.',
    window: 'sh',
    code: `$ untainer build node:24-alpine -o images/node-24-alpine
$ git add images && git commit -m "add node-24-alpine"
$ git tag node-24-alpine-v1 && git push --follow-tags

# the image is now
# gh:you/your-images/node-24-alpine#node-24-alpine-v1`,
  },
  {
    name: 'Run',
    text: 'In Node or in a page, the same code. Every chunk is checked against its hash.',
    window: 'main.ts',
    code: `import { createRuntime, loadImage } from 'untainer';

const serve = "require('http').createServer((q, s) => s.end('hi')).listen(3000)";

const rt = await createRuntime({ worker: true, memoryMiB: 256 });
const image = await loadImage('/images/node-24-alpine/');
const app = await rt.run(image, {
  cmd: ['node', '-e', serve],
  probe: 'http:3000/',
});
await app.ready();

const res = await app.fetch('/', { port: 3000 });
console.log(await res.text());`,
  },
].map((step) => {
  const shell = step.window === 'sh';
  // a shell session: commands after their prompt, comments, and what was printed; a file: its
  // lines, numbered and coloured
  const lines = step.code.split('\n').map((text) => {
    if (shell && text.startsWith('$ '))
      return { kind: 'cmd', parts: [{ kind: '', text: text.slice(2) }] };
    if (shell && text.startsWith('#')) return { kind: 'note', parts: [{ kind: '', text }] };
    return { kind: shell ? 'out' : 'src', parts: shell ? [{ kind: '', text }] : tokens(text) };
  });
  return { ...step, shell, lines };
});

/**
 * Cut a line of TypeScript into coloured parts: comments, strings, keywords, literals and the
 * names of called functions. It knows only what the snippet here uses; it is not a parser.
 *
 * @param line - One line of source.
 * @returns The line's parts in order, each with the kind that colours it ('' for plain text).
 */
function tokens(line: string): { kind: string; text: string }[] {
  const pattern =
    /(\/\/.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|\b(import|from|const|await)\b|\b(true|false|\d+)\b|([A-Za-z_]\w*)(?=\()/g;
  const kinds = ['comment', 'string', 'keyword', 'literal', 'call'];
  const parts: { kind: string; text: string }[] = [];
  let at = 0;
  for (const match of line.matchAll(pattern)) {
    if (match.index > at) parts.push({ kind: '', text: line.slice(at, match.index) });
    parts.push({
      kind: kinds[match.slice(1).findIndex((group) => group !== undefined)]!,
      text: match[0],
    });
    at = match.index + match[0].length;
  }
  if (at < line.length) parts.push({ kind: '', text: line.slice(at) });
  return parts;
}
</script>

<template>
  <section class="steps">
    <h2 data-reveal>Build once, host anywhere.</h2>
    <div class="index">
      <ol>
        <li
          v-for="(step, i) in steps"
          :key="step.name"
          :class="{ on: active === i }"
          data-reveal
          :style="{ '--i': i + 1 }"
          tabindex="0"
          @pointerenter="active = i"
          @focus="active = i"
        >
          <h3>{{ step.name }}</h3>
          <p>{{ step.text }}</p>
          <LandingWindow class="own" :name="step.window">
            <pre :class="{ file: !step.shell }"><code><span
              v-for="(line, n) in step.lines"
              :key="n"
              :class="line.kind"
            ><b v-for="(part, k) in line.parts" :key="k" :class="part.kind">{{ part.text }}</b>
</span></code></pre>
          </LandingWindow>
        </li>
      </ol>
      <LandingWindow
        class="frame"
        :name="steps[active]!.window"
        data-reveal
        style="--i: 2"
        aria-hidden="true"
      >
        <div class="stack">
          <pre
            v-for="(step, i) in steps"
            :key="step.name"
            :class="{ on: active === i, file: !step.shell }"
          ><code><span
            v-for="(line, n) in step.lines"
            :key="n"
            :class="line.kind"
          ><b v-for="(part, k) in line.parts" :key="k" :class="part.kind">{{ part.text }}</b>
</span></code></pre>
        </div>
      </LandingWindow>
    </div>
  </section>
</template>

<style scoped>
.index {
  margin-top: clamp(2.5rem, 5vw, 4.5rem);
}
ol {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 3rem;
}
li {
  min-width: 0;
  outline: 0;
}
h3 {
  display: flex;
  align-items: center;
  gap: 0.35em;
  font-size: var(--step-head);
}
/* the chunk's square marks the row whose code the window shows */
h3::before {
  content: '';
  flex: none;
  width: 0.36em;
  height: 0.36em;
  background: var(--l-accent);
}
li p {
  margin-top: 0.9rem;
  max-width: 26em;
  color: var(--l-muted);
}
.own {
  margin-top: 1.5rem;
}
pre {
  margin: 0;
  padding: 1.25rem;
  color: var(--l-ink);
  font-size: 0.8125rem;
  line-height: 1.75;
  overflow-x: auto;
}
pre span {
  display: block;
  /* an empty line keeps its height */
  min-height: 1.75em;
}
.cmd::before {
  content: '$ ';
  color: var(--l-accent);
}
.out {
  color: var(--l-muted);
}
.note,
.comment {
  color: #77777c;
}
pre b {
  font-weight: inherit;
}
.keyword {
  color: var(--l-accent);
}
.string {
  color: #e9c79a;
}
.literal {
  color: #c9a8ff;
}
.call {
  color: #8fc1ff;
}
/* a file's lines are numbered */
.file {
  counter-reset: line;
}
.file span::before {
  counter-increment: line;
  content: counter(line);
  display: inline-block;
  width: 1.5em;
  margin-right: 1.5em;
  text-align: right;
  color: rgb(255 255 255 / 0.28);
}
.frame {
  display: none;
}
@media (min-width: 1024px) and (hover: hover) and (pointer: fine) {
  .index {
    display: grid;
    grid-template-columns: minmax(0, 4fr) minmax(0, 8fr);
    gap: 4rem;
    align-items: start;
  }
  ol {
    gap: 0;
  }
  li {
    padding: 1.5rem 0;
    cursor: default;
  }
  .own {
    display: none;
  }
  /* the rows not pointed at step back, and only the one that is keeps its square */
  li h3,
  li p {
    transition: opacity 240ms ease;
  }
  li:not(.on) h3,
  li:not(.on) p {
    opacity: 0.36;
  }
  li h3::before {
    transition: transform 240ms var(--ease-out);
  }
  li:not(.on) h3::before {
    transform: scale(0.45);
  }
  li:focus-visible h3 {
    text-decoration: underline;
    text-decoration-thickness: 3px;
    text-underline-offset: 0.12em;
  }
  .frame {
    display: block;
    position: sticky;
    top: 8rem;
    box-shadow:
      0 0 0 1px rgb(255 255 255 / 0.1),
      0 40px 120px rgb(0 0 0 / 0.7);
  }
  .stack {
    display: grid;
    min-height: 23rem;
  }
  .stack pre {
    grid-area: 1 / 1;
    padding: 1.5rem;
    transition:
      opacity 240ms ease,
      transform 240ms var(--ease-out),
      filter 240ms ease;
  }
  .stack pre:not(.on) {
    opacity: 0;
    transform: translateY(8px);
    filter: blur(3px);
    pointer-events: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  li h3,
  li p,
  li h3::before,
  .stack pre {
    transition: opacity 150ms ease !important;
    transform: none !important;
    filter: none !important;
  }
}
</style>
