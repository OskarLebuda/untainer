<script setup lang="ts">
// Every chunk of node:24-alpine, and the ones a cold start of a Node server read until it
// answered. Data: site/scripts/chunk-map.ts (a real run), not an illustration.
import { computed } from 'vue';

const props = defineProps<{
  chunks: {
    chunks: number;
    fetched: number;
    fetchedBytes: number;
    storedBytes: number;
    chunkSize: number;
    map: string;
  };
}>();
const cells = computed(() => props.chunks.map.split(''));
/**
 * Bytes as megabytes, as the page shows them.
 *
 * @param bytes - A byte count.
 * @returns For example `25.4 MB`.
 */
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
const share = computed(() =>
  ((100 * props.chunks.fetchedBytes) / props.chunks.storedBytes).toFixed(1),
);
</script>

<template>
  <section class="chunks">
    <h2>Only what the container reads</h2>
    <p>
      node:24-alpine is {{ chunks.chunks }} chunks of {{ chunks.chunkSize / 1024 }} KiB. Starting a
      Node.js server read <span class="accent">{{ chunks.fetched }}</span> of them:
      {{ mb(chunks.fetchedBytes) }} of {{ mb(chunks.storedBytes) }} ({{ share }}%). The rest is
      never downloaded unless the container reads it.
    </p>
    <div
      class="grid"
      role="img"
      :aria-label="`${chunks.fetched} of ${chunks.chunks} chunks read until the server answered`"
    >
      <i v-for="(state, i) in cells" :key="i" :class="`s${state}`" />
    </div>
    <p class="legend">
      <span><i class="s2" /> read until ready</span>
      <span><i class="s1" /> never read</span>
    </p>
  </section>
</template>

<style scoped>
.grid {
  display: grid;
  grid-template-columns: repeat(32, 1fr);
  gap: 2px;
  margin-top: 2rem;
  max-width: 44rem;
}
@media (min-width: 768px) {
  .grid {
    grid-template-columns: repeat(40, 1fr);
    gap: 3px;
  }
}
.grid i,
.legend i {
  display: block;
  aspect-ratio: 1;
  border-radius: 2px;
}
.s0 {
  background: transparent;
  outline: 1px solid #1c1c1c;
}
.s1 {
  background: #262626;
}
.s2 {
  background: var(--l-accent);
}
.legend {
  display: flex;
  gap: 1.5rem;
  margin-top: 1rem;
  font-size: 0.8125rem;
}
.legend span {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
}
.legend i {
  width: 10px;
}
</style>
