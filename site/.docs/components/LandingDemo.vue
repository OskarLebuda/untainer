<script setup lang="ts">
// The hero's terminal: a real run of node:24-alpine in this tab, or a recording of one. On a
// large screen with a mouse it starts by itself once it is in view; elsewhere it waits for a tap,
// with what it will download written on the button.
import { computed, onMounted, ref } from 'vue';
import { demo, DEMO_IMAGE, liveBlocker, playRecording, runLive } from '../utils/demo';

defineProps<{
  chunks: {
    chunks: number;
    fetched: number;
    fetchedBytes: number;
    storedBytes: number;
    bootBytes: number;
  };
}>();

const root = ref<{ $el: HTMLElement }>();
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
  const el = root.value.$el;
  const seen = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      seen.disconnect();
      // the run is the show: it waits until the hero's entrance has ended
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      setTimeout(start, reduced ? 0 : 1500);
    }
  });
  seen.observe(el);
});
</script>

<template>
  <LandingWindow ref="root" class="terminal" name="node:24-alpine">
    <template #meta>
      <span v-if="demo.phase !== 'idle'">{{ seconds }} s · {{ mb(demo.bytes) }}</span>
      <span v-if="demo.mode === 'recording'" class="tag">recording</span>
      <span v-else-if="demo.phase !== 'idle'" class="tag">live, in this tab</span>
    </template>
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
          <span class="mark" aria-hidden="true" />
          <span class="text">{{ line.text }}</span>
          <span v-if="line.ms !== undefined" class="ms">{{ line.ms }} ms</span>
        </div>
      </template>
    </div>
    <div :class="['foot', { blocked: blocker && demo.phase === 'idle' }]">
      <p class="status">
        <strong>{{ demo.phase === 'idle' ? chunks.fetched : demo.readCount }}</strong>
        <template v-if="demo.phase === 'idle'">
          of {{ chunks.chunks }} chunks read until the server answered:
          {{ mb(chunks.fetchedBytes) }} of {{ mb(chunks.storedBytes) }}
        </template>
        <template v-else>
          of {{ chunks.chunks }} chunks read
          {{ demo.phase === 'ready' ? 'until the server answered' : 'so far' }}:
          {{ mb(demo.bytes) }} of {{ mb(chunks.storedBytes) }}
        </template>
      </p>
      <!-- one row on a wide screen, whatever the browser can do: the page is prerendered as if
           it can run the image, and a browser that cannot must not move what is around -->
      <div class="actions">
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
  </LandingWindow>
</template>

<style scoped>
.terminal {
  box-shadow:
    0 0 0 1px rgb(255 255 255 / 0.1),
    0 40px 120px rgb(0 0 0 / 0.7);
}
.tag {
  display: inline-flex;
  align-items: center;
  gap: 0.5em;
  color: var(--l-ink);
}
/* the chunk's square says the run is this tab's own */
.tag::before {
  content: '';
  width: 0.55em;
  height: 0.55em;
  background: var(--l-accent);
  animation: working 900ms ease-in-out infinite alternate;
}
.screen {
  /* the height of a finished run, kept from the start: the hero around it does not move */
  min-height: 13.25rem;
  padding: 1rem 1.25rem;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.8125rem;
  line-height: 1.7;
}
.notice {
  font-family: var(--font-sans, system-ui);
  font-size: var(--step-small);
  line-height: 1.5;
  color: var(--l-muted);
  margin: 0 0 0.6rem;
}
.hint {
  font-family: var(--font-sans, system-ui);
  font-size: 1rem;
  line-height: 1.5;
  color: var(--l-muted);
}
.line {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
/* a line arrives from just below, where the next one will be written */
.line,
.output {
  transition:
    opacity 240ms var(--ease-out),
    transform 240ms var(--ease-out);
}
@starting-style {
  .line,
  .output {
    opacity: 0;
    transform: translateY(6px);
  }
}
.mark {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  background: var(--l-accent);
}
.step .mark {
  background: var(--l-muted);
  animation: working 700ms ease-in-out infinite alternate;
}
@keyframes working {
  to {
    opacity: 0.25;
  }
}
.error {
  color: #ff8a80;
}
.error .mark {
  background: #ff8a80;
}
.text {
  flex: 1;
  min-width: 0;
}
.ms {
  color: var(--l-muted);
}
.output {
  white-space: pre-wrap;
  margin-top: 0.5rem;
  color: var(--l-accent);
}
.foot {
  display: grid;
  gap: 0.75rem;
  padding: 0.875rem 1.25rem 1.25rem;
  box-shadow: 0 -1px 0 rgb(255 255 255 / 0.08);
}
.status {
  font-size: var(--step-small);
  color: var(--l-muted);
}
.status strong {
  color: var(--l-accent);
  font-weight: 600;
}
.actions {
  display: grid;
  gap: 0.5rem;
}
@media (min-width: 640px) {
  .actions {
    grid-template-columns: 1fr 1fr;
  }
}
@media (min-width: 1024px) {
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1.5rem;
    min-height: 3.5rem;
    padding: 0.5rem 0.5rem 0.5rem 1.25rem;
  }
  /* where the VM cannot run, the line that says so takes the place of the count until a
     recording plays */
  .foot.blocked .status,
  .foot:not(.blocked) .note {
    display: none;
  }
  .foot.blocked .actions {
    flex: 1;
    flex-direction: row-reverse;
    justify-content: space-between;
  }
  .actions {
    display: flex;
  }
  .actions button {
    min-height: 2.5rem;
    padding: 0 1rem;
    font-size: var(--step-small);
  }
  /* the size of the download is in the line beside the button */
  .run .dim {
    display: none;
  }
  .actions .note {
    min-height: 2.5rem;
  }
}
button {
  min-height: 3rem;
  border: 0;
  border-radius: 0;
  font: inherit;
  font-size: 0.9375rem;
  cursor: pointer;
  transition:
    transform 140ms var(--ease-out),
    background-color 180ms ease,
    opacity 180ms ease;
}
button:not(:disabled):active {
  transform: scale(0.98);
}
.run {
  background: var(--l-accent);
  color: var(--l-accent-ink);
  font-weight: 600;
}
.run .dim {
  font-weight: 400;
  opacity: 0.75;
}
.replay {
  background: rgb(255 255 255 / 0.07);
  color: var(--l-ink);
}
.note {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 3rem;
  font-size: var(--step-small);
  color: var(--l-muted);
  text-align: center;
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
@media (hover: hover) and (pointer: fine) {
  .run:not(:disabled):hover {
    background: #ff8259;
  }
  .replay:not(:disabled):hover {
    background: rgb(255 255 255 / 0.12);
  }
}
@media (prefers-reduced-motion: reduce) {
  .line,
  .output,
  button {
    transition: none;
  }
  .step .mark,
  .tag::before {
    animation: none;
  }
}
</style>
