<template>
  <section class="limits">
    <h2>What it is not</h2>
    <ul>
      <li>
        <strong>Not Docker.</strong> The user space is emulated aarch64 (an interpreter and a JIT):
        CPU-heavy work runs slower than natively.
      </li>
      <li>
        <strong>No incoming connections.</strong> Containers reach each other and the page reaches
        them; nothing else does.
      </li>
      <li>
        <strong>One memory pool.</strong> All containers share the VM's memory, with no limit per
        container.
      </li>
      <li>
        <strong>linux/arm64 images only.</strong> Official images have them; your own need an arm64
        build.
      </li>
    </ul>
    <p class="more"><a href="/reference">Limits</a></p>
  </section>
</template>

<style scoped>
ul {
  margin: 1.5rem 0 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 0.9rem;
  max-width: 44rem;
}
li {
  color: var(--l-muted);
  line-height: 1.55;
  padding-left: 1rem;
  border-left: 2px solid var(--l-line);
}
strong {
  color: var(--l-text);
  font-weight: 600;
}
.more {
  margin-top: 1.5rem;
}
.more a {
  color: var(--l-accent);
  display: inline-flex;
  align-items: center;
  min-height: 44px;
}
</style>
