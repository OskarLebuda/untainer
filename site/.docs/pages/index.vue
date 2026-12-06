<script setup lang="ts">
// The landing page; its body is LandingPage.
//
// undocs reads a page's layout from its source text, not by running a macro, so this comment is
// what selects `.docs/layouts/bare.vue` (without it `/` gets the documentation's layout):
// definePageMeta({ layout: 'bare' })
import { usePageSEO } from 'undocs/src/app/composables/usePageSEO';
import { hintPrerenderRoute } from 'undocs/src/app/composables/useContent';

usePageSEO({
  title: 'untainer: Docker images as containers in a browser tab',
  description:
    'untainer turns OCI images into lazily loaded micro-images and runs them as containers in a Linux VM compiled to WebAssembly, in Node and in the browser.',
});
// This page does not read index.md, so a static build would leave out what the rest of the site
// reads of it: the search palette's preview of the home page, and the markdown llms.txt links to.
hintPrerenderRoute('/api/docs/page/_index.json');
hintPrerenderRoute('/raw/.md');
</script>

<template>
  <LandingPage />
</template>
