<script setup lang="ts">
// The hero's ground: every chunk of node:24-alpine as one square, and the ones a cold start of a
// Node server read until it answered. Data: docs/scripts/chunk-map.ts (a real run), not an
// illustration. While the demo runs (or plays a recording) the squares light up as the VM reads
// them, and the ones the visitor's commands read later in the ink's colour. The figures themselves
// are in the demo's status line.
import { computed } from 'vue';
import { demo } from '../utils/demo';

const props = defineProps<{
  chunks: {
    chunks: number;
    fetched: number;
    map: string;
  };
}>();
// at rest, the measured start; while the demo runs (or plays a recording), what it reads so far
const live = computed(() => demo.phase !== 'idle');
const cells = computed(() =>
  live.value ? demo.read.map((r) => (r === 2 ? '3' : r ? '2' : '1')) : props.chunks.map.split(''),
);
</script>

<template>
  <div
    :class="['field', { live }]"
    role="img"
    :aria-label="`${chunks.fetched} of ${chunks.chunks} chunks read until the server answered`"
  >
    <i v-for="(state, i) in cells" :key="i" :class="`s${state}`" />
  </div>
</template>

<style scoped>
.field {
  position: absolute;
  inset: 0 0 auto;
  z-index: -1;
  display: grid;
  grid-template-columns: repeat(17, 1fr);
  /* fainter where the copy is read, and gone before the next section */
  mask-image:
    radial-gradient(ellipse 58% 44% at 50% 36%, rgb(0 0 0 / 0.28), #000 100%),
    linear-gradient(to bottom, #000 50%, transparent 97%);
  mask-composite: intersect;
  animation: field-in 1600ms ease backwards;
}
@keyframes field-in {
  from {
    opacity: 0;
  }
}
@media (min-width: 640px) {
  .field {
    grid-template-columns: repeat(24, 1fr);
  }
}
@media (min-width: 1024px) {
  .field {
    grid-template-columns: repeat(34, 1fr);
  }
}
/* a chunk is a small square in the middle of its cell; the cell is what the pointer touches */
.field i {
  display: grid;
  place-items: center;
  aspect-ratio: 1;
}
.field i::after {
  content: '';
  width: 14%;
  height: 14%;
  min-width: 3px;
  min-height: 3px;
  background: rgb(255 255 255 / 0.16);
  /* the pointer leaves a wake: a square swells at once and settles slowly */
  transition:
    transform 1300ms var(--ease-out),
    background-color 1300ms ease-out;
}
.field .s0::after {
  visibility: hidden;
}
.field .s2::after {
  background: var(--l-accent);
}
.field .s3::after {
  background: var(--l-ink);
}
/* a chunk the VM has just read arrives hot and settles */
.field.live .s2::after {
  animation: chunk-in 1100ms var(--ease-out) backwards;
}
.field.live .s3::after {
  animation: chunk-in-ink 1100ms var(--ease-out) backwards;
}
@keyframes chunk-in-ink {
  from {
    transform: scale(5);
    opacity: 0.9;
  }
}
@keyframes chunk-in {
  from {
    transform: scale(5);
    background: #fff;
    opacity: 0.9;
  }
  35% {
    background: var(--l-accent);
  }
}
@media (hover: hover) and (pointer: fine) {
  .field i:hover::after {
    transform: scale(3.2);
    background: rgb(255 255 255 / 0.7);
    transition-duration: 0ms;
  }
  .field .s2:hover::after {
    background: var(--l-accent);
  }
  .field .s3:hover::after {
    background: var(--l-ink);
  }
}
@media (prefers-reduced-motion: reduce) {
  .field,
  .field.live .s2::after,
  .field.live .s3::after {
    animation: none;
  }
  .field i::after {
    transition: none;
  }
  .field i:hover::after {
    transform: none;
  }
}
</style>
