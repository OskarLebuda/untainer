<script setup lang="ts">
// The hero: what untainer is, and the demo (LandingDemo: a live run in this tab, or a recording).
// The demo is prerendered in its idle state, so nothing moves when it hydrates.
</script>

<template>
  <section class="hero">
    <div class="hero-text">
      <h1>Docker images,<br /><span class="accent">running in this tab.</span></h1>
      <p class="lead">
        untainer turns an OCI image into a directory of static files and runs it as a container in a
        Linux VM compiled to WebAssembly, in Node or in the browser. Only the parts a container
        reads are downloaded.
      </p>
      <div class="actions">
        <a class="primary" href="/guide">Get started</a>
        <a class="secondary" href="https://github.com/OskarLebuda/untainer">GitHub</a>
      </div>
    </div>
    <LandingDemo />
  </section>
</template>

<style scoped>
.hero {
  display: grid;
  gap: 2.5rem;
}
@media (min-width: 1024px) {
  .hero {
    grid-template-columns: 1fr 1fr;
    align-items: center;
  }
}
h1 {
  font-size: clamp(2.1rem, 6vw, 3.4rem);
  line-height: 1.05;
  letter-spacing: -0.035em;
  margin: 0 0 1.25rem;
  color: var(--l-text);
  font-weight: 650;
}
.lead {
  font-size: 1.0625rem;
  line-height: 1.6;
  max-width: 34rem;
}
.actions {
  display: flex;
  gap: 0.75rem;
  margin-top: 2rem;
  flex-wrap: wrap;
}
.actions a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 1.25rem;
  border-radius: 8px;
  font-weight: 550;
  text-decoration: none;
}
.primary {
  background: var(--l-accent);
  color: #0a0a0a;
}
.secondary {
  border: 1px solid var(--l-line);
  color: var(--l-text);
}
</style>
