<script setup lang="ts">
// The hero: what untainer is, and a recorded run of the CLI. The live demo replaces the recording
// in the next stage of the site; until then it is labelled as a recording.
defineProps<{ chunks: { fetchedBytes: number } }>();
/**
 * Bytes as megabytes, as the page shows them.
 *
 * @param bytes - A byte count.
 * @returns For example `25.4 MB`.
 */
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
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
    <div
      class="terminal"
      role="img"
      aria-label="A recorded run of untainer run with the hello image from GitHub"
    >
      <div class="bar"><span>untainer run</span><span class="tag">recording</span></div>
      <pre><code><span class="dim">$</span> untainer run gh:OskarLebuda/untainer-images/hello#hello-5ef55c661f82
<span class="dim">Running</span> gh:OskarLebuda/untainer-images/hello#hello-5ef55c661f82

  <span class="ok">✓</span> Loaded image           78 ms
  <span class="ok">✓</span> Booted VM             168 ms
  <span class="ok">✓</span> Started container      37 ms

<span class="name">hello</span> is running <span class="dim">· port 8080 listens inside the VM</span>
  <span class="ok">✓</span> Ready                 112 ms</code></pre>
      <button class="demo" type="button" disabled>
        Run node:24-alpine here <span class="dim">({{ mb(chunks.fetchedBytes) }} to download)</span>
      </button>
    </div>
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
.terminal {
  background: var(--l-panel);
  border: 1px solid var(--l-line);
  border-radius: 10px;
  overflow: hidden;
  min-width: 0;
}
.bar {
  display: flex;
  justify-content: space-between;
  padding: 0.6rem 0.9rem;
  border-bottom: 1px solid var(--l-line);
  font-size: 0.8125rem;
  color: var(--l-muted);
}
.tag {
  color: var(--l-accent);
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
pre {
  margin: 0;
  padding: 1rem 0.9rem;
  overflow-x: auto;
  font-size: 0.78rem;
  line-height: 1.6;
  color: var(--l-text);
  background: transparent;
}
.dim {
  color: #8a8a8a;
}
.ok {
  color: var(--l-accent);
}
.name {
  color: var(--l-accent);
  font-weight: 600;
}
.demo {
  display: block;
  width: calc(100% - 1.8rem);
  margin: 0 0.9rem 0.9rem;
  min-height: 44px;
  border-radius: 8px;
  border: 1px dashed var(--l-line);
  background: transparent;
  color: var(--l-muted);
  font: inherit;
  font-size: 0.875rem;
}
</style>
