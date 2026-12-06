<script setup lang="ts">
// A terminal window's frame: the bar with its three squares and a name, and whatever runs in it.
// The hero's demo and the code of the steps sit in the same one.
defineProps<{ name: string }>();
</script>

<template>
  <div class="window" data-ui>
    <div class="bar">
      <span class="dots" aria-hidden="true"><i /><i /><i /></span>
      <span class="name">{{ name }}</span>
      <span class="meta"><slot name="meta" /></span>
    </div>
    <slot />
  </div>
</template>

<style scoped>
.window {
  background: rgb(13 13 14 / 0.94);
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.1);
  min-width: 0;
  text-align: left;
}
.bar {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 0.75rem;
  min-height: 2.75rem;
  padding: 0 1rem;
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.08);
  font-size: var(--step-small);
}
.dots {
  display: inline-flex;
  gap: 6px;
}
.dots i {
  width: 9px;
  height: 9px;
  background: rgb(255 255 255 / 0.16);
}
.name {
  color: var(--l-muted);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.8125rem;
}
.meta {
  justify-self: end;
  display: inline-flex;
  align-items: center;
  gap: 1rem;
  color: var(--l-muted);
  white-space: nowrap;
}
</style>
