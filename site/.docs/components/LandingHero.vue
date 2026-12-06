<script setup lang="ts">
// The hero: what untainer is, over the image's chunks (LandingChunks, the ground of the whole
// first screen), and the demo in the middle (LandingDemo: a live run in this tab, or a
// recording), which lights the chunks up as it reads them. Everything is prerendered in its
// resting state; the entrance is CSS only, so nothing waits for the script.
defineProps<{
  chunks: {
    chunks: number;
    fetched: number;
    fetchedBytes: number;
    storedBytes: number;
    chunkSize: number;
    map: string;
  };
}>();
</script>

<template>
  <section class="hero">
    <LandingChunks :chunks="chunks" />
    <div class="copy">
      <h1>
        <span class="rise" style="--i: 0">Docker images,</span>
        <span class="rise" style="--i: 1">running in this tab<i>.</i></span>
      </h1>
      <p class="lead rise" style="--i: 2">
        untainer turns an OCI image into static files and runs it as a container in a Linux VM
        compiled to WebAssembly. Only the parts a container reads are downloaded.
      </p>
      <div class="actions rise" style="--i: 3">
        <a class="button" href="/guide">Get started</a>
        <a class="more" href="https://github.com/OskarLebuda/untainer">GitHub</a>
      </div>
    </div>
    <LandingDemo class="demo rise" style="--i: 4" :chunks="chunks" />
  </section>
</template>

<style scoped>
.landing > .hero {
  position: relative;
  isolation: isolate;
  /* the terminal's shadow stays in the hero */
  overflow: clip;
  display: grid;
  justify-items: center;
  align-content: center;
  /* the first screen and nothing else: under undocs' own header on a narrow screen */
  min-height: calc(100svh - var(--ug-header-height, 4rem));
  gap: clamp(2rem, 4.5vh, 4rem);
  padding-top: clamp(2rem, 5vh, 4rem);
  padding-bottom: clamp(2rem, 5vh, 4rem);
}
@media (min-width: 1024px) {
  .landing > .hero {
    min-height: 100svh;
    /* the fixed header's row */
    padding-top: calc(4rem + clamp(1rem, 3vh, 3rem));
  }
}
.copy {
  display: grid;
  justify-items: center;
  gap: clamp(1.125rem, 2.6vh, 1.75rem);
  text-align: center;
  /* the chunks behind stay under the pointer wherever there is no text */
  pointer-events: none;
}
.copy > * {
  pointer-events: auto;
}
h1 {
  font-family: var(--l-pixel);
  font-size: clamp(2.125rem, min(6vw, 9.5vh), 5rem);
  font-weight: 400;
  letter-spacing: -0.02em;
  line-height: 1.05;
  text-shadow: 0 4px 24px rgb(0 0 0 / 0.5);
}
h1 span {
  display: block;
}
h1 i {
  font-style: normal;
  color: var(--l-accent);
}
.lead {
  max-width: 36em;
  font-size: clamp(1.0625rem, 0.98rem + 0.4vw, 1.25rem);
  line-height: 1.5;
  letter-spacing: -0.01em;
  color: var(--l-muted);
  text-wrap: balance;
}
.actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2rem;
  flex-wrap: wrap;
}
.demo {
  width: 100%;
  max-width: 54rem;
}
/* a short window (a laptop with its browser's bars): everything a size down, so it still fits */
@media (min-width: 1024px) and (max-height: 860px) {
  .landing > .hero {
    gap: 1.5rem;
    padding-top: calc(4rem + 0.5rem);
    padding-bottom: 1.25rem;
  }
  .copy {
    gap: 1rem;
  }
  h1 {
    font-size: clamp(2.125rem, 8vh, 5rem);
  }
  .copy .lead {
    font-size: 1.0625rem;
  }
  .actions :deep(.button),
  .actions :deep(.more) {
    min-height: 2.75rem;
  }
}
/* The copy settles line by line, then the terminal rises under it. The copy is legible from the
   first frame (it is what a visitor came for, and what a browser times the page by); only the
   terminal starts unseen. Opacity and transform alone, so the compositor runs it. */
.rise {
  animation: rise 700ms var(--ease-out) backwards;
  animation-delay: calc(var(--i) * 70ms);
}
.demo.rise {
  animation-name: rise-in;
  animation-duration: 900ms;
}
@keyframes rise {
  from {
    opacity: 0.4;
    transform: translateY(14px);
  }
}
@keyframes rise-in {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
}
@media (prefers-reduced-motion: reduce) {
  .rise,
  .demo.rise {
    animation: fade 300ms ease backwards;
  }
  @keyframes fade {
    from {
      opacity: 0;
    }
  }
}
</style>
