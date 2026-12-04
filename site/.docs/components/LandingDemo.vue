<script setup lang="ts">
// The hero's terminal: a real run of node:24-alpine in this tab, or a recording of one. On a
// large screen with a mouse it starts by itself once it is in view; elsewhere it waits for a tap,
// with what it will download written on the button.
import { computed, onMounted, ref } from 'vue';
import chunks from '../data/node-chunks.json';
import { demo, DEMO_IMAGE, liveBlocker, playRecording, runLive } from '../utils/demo';

const root = ref<HTMLElement>();
// the prerendered page assumes a browser that can run it when an image is configured; the
// browser checks once mounted
const blocker = ref<'no-image' | 'no-jspi' | undefined>(DEMO_IMAGE ? undefined : 'no-image');
/**
 * Bytes as megabytes.
 *
 * @param bytes - A byte count.
 * @returns For example `25.4 MB`.
 */
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
const seconds = computed(() => (demo.elapsedMs / 1000).toFixed(1));

/**
 * Start a live run and keep its events where the recording script finds them.
 *
 * @returns Nothing.
 */
function start(): void {
  if (demo.phase === 'running') return;
  void runLive().then((trace) => trace && Object.assign(window, { __untainerTrace: trace }));
}

/**
 * Play the recording.
 *
 * @returns Nothing.
 */
function replay(): void {
  if (demo.phase === 'running') return;
  void playRecording();
}

onMounted(() => {
  blocker.value = liveBlocker();
  const params = new URLSearchParams(location.search);
  if (params.has('autostart') && !blocker.value) return start();
  const auto =
    !blocker.value &&
    matchMedia('(pointer: fine) and (min-width: 1024px)').matches &&
    !(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  if (!auto || !root.value) return;
  const seen = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      seen.disconnect();
      start();
    }
  });
  seen.observe(root.value);
});
</script>

<template>
  <div ref="root" class="terminal">
    <div class="bar">
      <span>node:24-alpine</span>
      <span class="meta">
        <span v-if="demo.phase !== 'idle'">{{ seconds }} s · {{ mb(demo.bytes) }}</span>
        <span v-if="demo.mode === 'recording'" class="tag">recording</span>
        <span v-else-if="demo.phase !== 'idle'" class="tag">live, in this tab</span>
      </span>
    </div>
    <div class="screen" aria-live="polite">
      <p v-if="demo.notice" class="notice">{{ demo.notice }}</p>
      <template v-if="demo.phase === 'idle'">
        <p class="hint">
          A Linux VM in this tab runs the official <code>node:24-alpine</code> image and starts an
          HTTP server in it.
        </p>
      </template>
      <template v-for="(line, i) in demo.lines" :key="i">
        <div v-if="line.kind === 'output'" class="output">{{ line.text }}</div>
        <div v-else :class="['line', line.kind]">
          <span class="mark">{{
            line.kind === 'done' ? '✓' : line.kind === 'error' ? '✗' : '·'
          }}</span>
          <span class="text">{{ line.text }}</span>
          <span v-if="line.ms !== undefined" class="ms">{{ line.ms }} ms</span>
        </div>
      </template>
    </div>
    <div class="actions">
      <!-- two rows either way: the page is prerendered as if the browser can run it, and a
           browser that cannot must not move what is below -->
      <template v-if="!blocker">
        <button type="button" class="run" :disabled="demo.phase === 'running'" @click="start">
          {{ demo.phase === 'idle' ? 'Run it here' : 'Run again' }}
          <span class="dim">({{ mb(chunks.bootBytes) }} image + the VM)</span>
        </button>
        <button type="button" class="replay" :disabled="demo.phase === 'running'" @click="replay">
          Replay a recording
        </button>
      </template>
      <template v-else>
        <button type="button" class="run" :disabled="demo.phase === 'running'" @click="replay">
          Replay a recording
        </button>
        <p class="note">
          {{
            blocker === 'no-jspi'
              ? 'This browser cannot run the VM yet (it needs WebAssembly JSPI).'
              : 'A recording of a real run in Chrome.'
          }}
        </p>
      </template>
    </div>
  </div>
</template>

<style scoped>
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
  gap: 0.75rem;
  padding: 0.6rem 0.9rem;
  border-bottom: 1px solid var(--l-line);
  font-size: 0.8125rem;
  color: var(--l-muted);
}
.meta {
  display: inline-flex;
  gap: 0.75rem;
  font-variant-numeric: tabular-nums;
}
.tag {
  color: var(--l-accent);
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.screen {
  min-height: 11.5rem;
  padding: 0.9rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.8rem;
  line-height: 1.7;
  color: var(--l-text);
}
.notice {
  font-family: var(--font-sans, system-ui);
  font-size: 0.8125rem;
  line-height: 1.5;
  color: var(--l-muted);
  margin: 0 0 0.6rem;
}
.hint {
  font-family: var(--font-sans, system-ui);
  font-size: 0.9rem;
  color: var(--l-muted);
  margin: 0;
}
.line {
  display: flex;
  gap: 0.6rem;
}
.mark {
  width: 1ch;
  color: var(--l-accent);
}
.step .mark {
  color: #8a8a8a;
}
.error {
  color: #ff8a80;
}
.text {
  flex: 1;
  min-width: 0;
}
.ms {
  color: #8a8a8a;
  font-variant-numeric: tabular-nums;
}
.output {
  white-space: pre-wrap;
  margin-top: 0.4rem;
  color: var(--l-accent);
}
.actions {
  display: grid;
  gap: 0.5rem;
  padding: 0 0.9rem 0.9rem;
}
button {
  min-height: 44px;
  border-radius: 8px;
  font: inherit;
  font-size: 0.875rem;
  cursor: pointer;
}
.run {
  background: var(--l-accent);
  color: #0a0a0a;
  border: 0;
  font-weight: 600;
}
.run .dim {
  font-weight: 400;
  opacity: 0.75;
}
.replay {
  background: transparent;
  color: var(--l-muted);
  border: 1px solid var(--l-line);
}
.note {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  margin: 0;
  font-size: 0.8125rem;
  color: var(--l-muted);
  text-align: center;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
