<script setup lang="ts">
// The landing page. Its sections keep their own dark colours whatever mode undocs is in. The
// accent comes from ?accent= (a prototype of two variants: coral, mint); the default is coral.
import { onMounted, ref } from 'vue';
import { usePageSEO } from 'undocs/src/app/composables/usePageSEO';
import chunks from '../data/node-chunks.json';

usePageSEO({
  title: 'untainer: OCI images as containers in a browser tab',
  description:
    'untainer turns OCI images into lazily loaded micro-images and runs them as containers in a Linux VM compiled to WebAssembly, in Node and in the browser.',
});

const accent = ref<'coral' | 'mint'>('coral');
onMounted(() => {
  const asked = new URLSearchParams(location.search).get('accent');
  if (asked === 'mint' || asked === 'coral') accent.value = asked;
});
</script>

<template>
  <div class="landing" :data-accent="accent">
    <LandingHero :chunks="chunks" />
    <LandingChunks :chunks="chunks" />
    <LandingSteps />
    <LandingLimits />
  </div>
</template>

<style>
.landing {
  --l-bg: #0a0a0a;
  --l-panel: #111;
  --l-line: #262626;
  --l-text: #ededed;
  --l-muted: #a1a1a1;
  --l-accent: #ff6a3d;
  --l-accent-dim: rgb(255 106 61 / 0.16);
  color: var(--l-text);
  background: var(--l-bg);
  border-radius: 12px;
  overflow: hidden;
  margin: 1rem 0 3rem;
  font-feature-settings: 'tnum';
}
.landing[data-accent='mint'] {
  --l-accent: #3ddc97;
  --l-accent-dim: rgb(61 220 151 / 0.16);
}
.landing section {
  padding: 3.5rem 1.25rem;
  border-top: 1px solid var(--l-line);
}
.landing section:first-child {
  border-top: 0;
}
@media (min-width: 768px) {
  .landing section {
    padding: 5rem 3rem;
  }
}
.landing h2 {
  font-size: 1.5rem;
  line-height: 1.25;
  letter-spacing: -0.02em;
  margin: 0 0 0.75rem;
  color: var(--l-text);
}
.landing p {
  color: var(--l-muted);
  margin: 0;
}
.landing code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.875em;
}
.landing .accent {
  color: var(--l-accent);
}
@media (prefers-reduced-motion: reduce) {
  .landing * {
    animation: none !important;
    transition: none !important;
  }
}
</style>
