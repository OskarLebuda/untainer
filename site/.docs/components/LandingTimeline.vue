<script setup lang="ts">
// How long each stage of a start took, as one bar drawn to scale. The numbers are the recording
// the demo plays (public/demo/node-trace.json, written by scripts/record-trace.ts from a real
// run): nothing here is typed in by hand. When the section scrolls into view the bar fills in the
// time the run took.
import trace from '../../public/demo/node-trace.json';

const stages = trace.events.flatMap((event) => {
  const line = (event as { line?: { kind: string; text: string; ms?: number } }).line;
  return line?.kind === 'done' && line.ms !== undefined
    ? [{ text: line.text, ms: line.ms, end: event.t }]
    : [];
});
const total = stages.at(-1)?.end ?? 0;
const seconds = (total / 1000).toFixed(1);
// `chrome 158.0.8127.108` as `Chrome 158`
const browser = trace.browser.replace(
  /^(\w)(\w*) (\d+).*$/,
  (_, a: string, b: string, major: string) => `${a.toUpperCase()}${b} ${major}`,
);
</script>

<template>
  <section class="timeline">
    <h2 data-reveal>
      Ready in <em>{{ seconds }} seconds</em>.
    </h2>
    <p class="lead" data-reveal style="--i: 1">
      One recorded cold start of node:24-alpine in {{ browser }}, with the image served from the
      same machine, so the network costs nothing here. The bar is that run, drawn to scale.
    </p>
    <div class="run" data-reveal style="--i: 2">
      <div class="bar" data-ui role="img" :aria-label="`The start's ${stages.length} stages`">
        <span
          v-for="stage in stages"
          :key="stage.text"
          :style="{ flexGrow: stage.ms, '--ms': stage.ms, '--at': stage.end - stage.ms }"
        >
          <i />
        </span>
      </div>
      <ol>
        <li v-for="stage in stages" :key="stage.text" :style="{ '--at': stage.end - stage.ms }">
          <strong>{{ stage.text }}</strong>
          <span>{{ stage.ms }} ms</span>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
h2 em {
  font-style: normal;
  color: var(--l-accent);
}
.lead {
  margin-top: 1.5rem;
  color: var(--l-muted);
}
.run {
  margin-top: clamp(2.5rem, 5vw, 4rem);
}
/* the run as a strip of chunks: every other stage in the other colour */
.bar {
  --cell: 14px;
  position: relative;
  display: flex;
  height: calc(var(--cell) * 6);
}
.bar span {
  position: relative;
  min-width: 0;
  background: var(--l-surface-2);
}
.bar i {
  position: absolute;
  inset: 0;
  background: var(--l-accent);
  transform-origin: left;
}
.bar span:nth-child(even) i {
  background: var(--l-ink);
}
/* the ground's colour drawn over the strip as a grid cuts it into squares */
.bar::after {
  content: '';
  position: absolute;
  inset: 0;
  background:
    linear-gradient(to right, var(--l-bg) 3px, transparent 3px) 0 0 / var(--cell) var(--cell) round,
    linear-gradient(to bottom, var(--l-bg) 3px, transparent 3px) 0 0 / var(--cell) var(--cell) round;
  pointer-events: none;
}
ol {
  list-style: none;
  margin: 1.75rem 0 0;
  padding: 0;
  display: grid;
  gap: 0.75rem 2rem;
}
li {
  display: grid;
  grid-template-columns: 0.6rem 1fr auto;
  align-items: baseline;
  gap: 0.75rem;
}
li::before {
  content: '';
  width: 0.6rem;
  height: 0.6rem;
  background: var(--l-accent);
}
li:nth-child(even)::before {
  background: var(--l-ink);
}
strong {
  font-weight: 600;
}
li span {
  color: var(--l-muted);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: var(--step-small);
}
@media (min-width: 900px) {
  ol {
    grid-template-columns: repeat(5, 1fr);
  }
  li {
    grid-template-columns: 0.6rem 1fr;
  }
  li span {
    grid-column: 2;
  }
}
/* the strip fills in the time the run took, each stage when it happened; the list follows */
[data-reveal='pending'] .bar i {
  transform: scaleX(0);
}
[data-reveal='pending'] li {
  opacity: 0;
}
[data-reveal='in'] .bar i {
  transition: transform calc(var(--ms) * 1ms) linear calc(var(--at) * 1ms + 500ms);
}
[data-reveal='in'] li {
  transition: opacity 400ms ease calc(var(--at) * 1ms + 500ms);
}
@media (prefers-reduced-motion: reduce) {
  [data-reveal='in'] .bar i,
  [data-reveal='in'] li {
    transition: none;
  }
}
</style>
