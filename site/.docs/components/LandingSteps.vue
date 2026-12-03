<template>
  <section class="steps">
    <h2>Build once, host anywhere, run anywhere</h2>
    <ol>
      <li>
        <h3>Build</h3>
        <p>An OCI image becomes one read-only file system, cut into hashed chunks.</p>
        <pre><code>untainer build node:24-alpine</code></pre>
      </li>
      <li>
        <h3>Host</h3>
        <p>The result is static files. Any CDN serves it; so does a GitHub repository.</p>
        <pre><code>git push   <span class="dim"># gh:you/images/node#v1</span></code></pre>
      </li>
      <li>
        <h3>Run</h3>
        <p>In Node or in a page, the same code. Chunks are checked against their hash.</p>
        <pre><code>await rt.run('node:24-alpine')</code></pre>
      </li>
    </ol>
  </section>
</template>

<style scoped>
ol {
  list-style: none;
  padding: 0;
  margin: 2rem 0 0;
  display: grid;
  gap: 2rem;
  counter-reset: step;
}
@media (min-width: 1024px) {
  ol {
    grid-template-columns: repeat(3, 1fr);
  }
}
li {
  counter-increment: step;
  min-width: 0;
}
h3 {
  font-size: 1rem;
  margin: 0 0 0.4rem;
  color: var(--l-text);
}
h3::before {
  content: counter(step, decimal-leading-zero) '  ';
  color: var(--l-accent);
  font-family: ui-monospace, monospace;
  font-size: 0.85em;
}
pre {
  margin: 0.9rem 0 0;
  padding: 0.7rem 0.9rem;
  background: var(--l-panel);
  border: 1px solid var(--l-line);
  border-radius: 8px;
  overflow-x: auto;
  font-size: 0.8rem;
  color: var(--l-text);
}
.dim {
  color: #8a8a8a;
}
</style>
