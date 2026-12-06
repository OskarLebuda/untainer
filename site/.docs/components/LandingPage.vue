<script setup lang="ts">
// The landing's body. It keeps its own dark ground whatever mode undocs is in. Its
// styles live in a component, not in the page: undocs links only the main stylesheet in the
// prerendered HTML, which takes in the components' styles but not a page's (those arrive with
// the page's script, after the first paint).
//
// One shape runs the page: the square of a chunk. The hero's field is the image's chunks, the
// buttons and list marks are that square, and the name at the end is set in it.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import chunks from '../data/node-chunks.json';
import { watchReveals } from '../utils/reveal';

const root = ref<HTMLElement>();
let stop: (() => void) | undefined;
onMounted(() => {
  if (root.value) stop = watchReveals(root.value);
});
onBeforeUnmount(() => stop?.());
</script>

<template>
  <div ref="root" class="landing">
    <TopBar />
    <LandingHero :chunks="chunks" />
    <LandingTimeline />
    <LandingSteps />
    <LandingLimits />
    <LandingClose />
  </div>
</template>

<style>
.landing {
  /* the colours and the gutter are the site's: TopBar.vue */
  --step-small: 0.875rem;
  --step-body: clamp(1.0625rem, 1rem + 0.25vw, 1.1875rem);
  --step-lead: clamp(1.25rem, 1.1rem + 0.7vw, 1.625rem);
  --step-head: clamp(2rem, 1.3rem + 3.2vw, 4rem);
  color: var(--l-ink);
  background: var(--l-bg);
  font-size: var(--step-body);
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  overflow-x: clip;
}
.landing > section {
  padding: clamp(4.5rem, 9vw, 9rem) var(--edge);
}
/* one ground from the hero to the name at the end; a hairline is all that parts the sections */
.landing > section + section {
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.08);
}
.landing h1,
.landing h2,
.landing h3 {
  margin: 0;
  color: inherit;
  font-weight: 600;
  letter-spacing: -0.04em;
  line-height: 1;
  text-wrap: balance;
}
.landing h2 {
  font-size: var(--step-head);
}
.landing p {
  margin: 0;
  color: inherit;
}
.landing .lead {
  font-size: var(--step-lead);
  line-height: 1.35;
  letter-spacing: -0.015em;
  max-width: 34em;
}
.landing code,
.landing pre {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}

/* the one button: a filled square-cornered block that gives under the hand */
.landing .button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.6em;
  min-height: 3.25rem;
  padding: 0 1.5rem;
  border: 0;
  border-radius: 0;
  background: var(--l-accent);
  color: var(--l-accent-ink);
  font: inherit;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  transition:
    transform 140ms var(--ease-out),
    background-color 180ms ease;
}
.landing .button:active {
  transform: scale(0.97);
}
/* a text link: a square that slides to the right when pointed at */
.landing .more {
  display: inline-flex;
  align-items: center;
  gap: 0.6em;
  min-height: 3.25rem;
  color: inherit;
  font-weight: 600;
  text-decoration: none;
}
.landing .more::after {
  content: '';
  width: 0.5em;
  height: 0.5em;
  background: currentColor;
  transition: transform 180ms var(--ease-out);
}
.landing .button:focus-visible,
.landing .more:focus-visible,
.landing button:focus-visible {
  outline: 3px solid var(--l-ink);
  outline-offset: 3px;
}
@media (hover: hover) and (pointer: fine) {
  .landing .button:hover {
    background: #ff8259;
  }
  .landing .more:hover::after {
    transform: translateX(0.35em);
  }
}

/* entrances: see utils/reveal.ts */
.landing [data-reveal='pending'] {
  opacity: 0;
  transform: translateY(28px);
}
.landing [data-reveal='in'] {
  transition:
    opacity 800ms var(--ease-out),
    transform 800ms var(--ease-out);
  transition-delay: calc(var(--i, 0) * 80ms);
}
@media (prefers-reduced-motion: reduce) {
  .landing [data-reveal='pending'] {
    transform: none;
  }
  .landing [data-reveal='in'] {
    transition: opacity 200ms ease;
    transition-delay: 0ms;
  }
  .landing .button,
  .landing .more::after {
    transition: none;
  }
}
</style>
