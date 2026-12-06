<script setup lang="ts">
// The close: the name set in chunks. Each letter is a 5 by 7 bitmap; a lit square is part of a
// letter, the rest is the field around it, as in the hero.
const GLYPHS: Record<string, string[]> = {
  u: ['.....', '.....', '#...#', '#...#', '#...#', '#..##', '.##.#'],
  n: ['.....', '.....', '#.##.', '##..#', '#...#', '#...#', '#...#'],
  t: ['.#...', '.#...', '####.', '.#...', '.#...', '.#..#', '..##.'],
  a: ['.....', '.....', '.###.', '....#', '.####', '#...#', '.####'],
  i: ['#', '.', '#', '#', '#', '#', '#'],
  e: ['.....', '.....', '.###.', '#...#', '#####', '#....', '.###.'],
  r: ['.....', '.....', '#.##.', '##..#', '#....', '#....', '#....'],
};
const rows = Array.from({ length: 7 }, (_, y) =>
  [...'untainer'].map((letter) => GLYPHS[letter]![y]!).join('.'),
);
const columns = rows[0]!.length;
// row by row, as the grid lays them out; each square knows its column, for the order they light in
const cells = rows.flatMap((row) => [...row].map((mark, x) => ({ on: mark === '#', x })));
</script>

<template>
  <section class="close">
    <div class="say">
      <h2 data-reveal>Run your first container in a tab.</h2>
      <div class="actions" data-reveal style="--i: 1">
        <a class="button" href="/guide">Get started</a>
        <a class="more" href="https://github.com/OskarLebuda/untainer">GitHub</a>
      </div>
    </div>
    <div
      class="mark"
      data-ui
      data-reveal
      role="img"
      aria-label="untainer"
      :style="{ '--columns': columns }"
    >
      <i v-for="(cell, i) in cells" :key="i" :class="{ on: cell.on }" :style="{ '--x': cell.x }" />
    </div>
  </section>
</template>

<style scoped>
.landing > .close {
  padding-bottom: var(--gutter);
}
.say {
  display: grid;
  gap: 2rem;
}
h2 {
  max-width: 12em;
}
.actions {
  display: flex;
  align-items: center;
  gap: 2rem;
  flex-wrap: wrap;
}
.mark {
  display: grid;
  grid-template-columns: repeat(var(--columns), 1fr);
  gap: 2px;
  margin-top: clamp(4rem, 9vw, 9rem);
}
@media (min-width: 640px) {
  .mark {
    gap: 4px;
  }
}
.mark i {
  display: block;
  aspect-ratio: 1;
  background: var(--l-surface);
}
.mark .on {
  background: var(--l-accent);
}
/* the name is read like an image: its chunks light up left to right */
.landing .mark[data-reveal] {
  opacity: 1;
  transform: none;
}
.mark[data-reveal='pending'] .on {
  background: var(--l-surface);
}
.mark[data-reveal='in'] .on {
  animation: lit 700ms var(--ease-out) backwards;
  animation-delay: calc(var(--x) * 28ms + 150ms);
}
@keyframes lit {
  from {
    background: var(--l-surface);
    transform: scale(0.5);
  }
  35% {
    background: #fff;
  }
}
@media (hover: hover) and (pointer: fine) {
  .mark i {
    transition: transform 1100ms var(--ease-out);
  }
  .mark i:hover {
    transform: scale(0.4);
    transition-duration: 70ms;
  }
}
@media (prefers-reduced-motion: reduce) {
  .mark[data-reveal='in'] .on {
    animation: none;
  }
  .mark i {
    transition: none;
  }
  .mark i:hover {
    transform: none;
  }
}
</style>
