<template>
  <section class="limits">
    <div class="head">
      <h2 data-reveal>What it is not.</h2>
      <p class="lead" data-reveal style="--i: 1">
        A VM in a tab is not a server. These are the four limits that decide whether untainer fits.
      </p>
      <a class="more" href="/reference/limits" data-reveal style="--i: 2">Read every limit</a>
    </div>
    <ul>
      <li data-reveal style="--i: 1">
        <h3>Not Docker</h3>
        <p>
          The user space is emulated aarch64 (an interpreter and a JIT): CPU-heavy work runs slower
          than natively.
        </p>
      </li>
      <li data-reveal style="--i: 2">
        <h3>No incoming connections</h3>
        <p>Containers reach each other and the page reaches them; nothing else does.</p>
      </li>
      <li data-reveal style="--i: 3">
        <h3>One memory pool</h3>
        <p>All containers share the VM's memory, with no limit per container.</p>
      </li>
      <li data-reveal style="--i: 4">
        <h3>linux/arm64 images only</h3>
        <p>Official images have them; your own need an arm64 build.</p>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.head {
  display: grid;
  gap: 1.5rem;
  justify-items: start;
}
.lead {
  color: var(--l-muted);
}
/* four cells on one sheet, ruled by hairlines */
ul {
  list-style: none;
  margin: clamp(2.5rem, 5vw, 4rem) 0 0;
  padding: 0;
  display: grid;
  gap: 1px;
  background: rgb(255 255 255 / 0.1);
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.1);
}
li {
  display: grid;
  align-content: start;
  gap: 0.75rem;
  padding: 1.75rem 1.5rem 2rem;
  background: var(--l-bg);
}
/* an unread chunk: the square, empty of the accent */
li::before {
  content: '';
  width: 0.6rem;
  height: 0.6rem;
  margin-bottom: 1.25rem;
  background: var(--l-muted);
}
h3 {
  font-size: var(--step-lead);
  letter-spacing: -0.03em;
  line-height: 1.2;
}
li p {
  color: var(--l-muted);
  font-size: 1rem;
}
@media (min-width: 640px) {
  ul {
    grid-template-columns: 1fr 1fr;
  }
}
@media (min-width: 1100px) {
  ul {
    grid-template-columns: repeat(4, 1fr);
  }
}
@media (hover: hover) and (pointer: fine) {
  li::before {
    transition:
      background-color 200ms ease,
      transform 300ms var(--ease-out);
  }
  li:hover::before {
    background: var(--l-accent);
    transform: scale(1.5);
  }
}
</style>
