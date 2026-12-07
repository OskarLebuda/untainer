<script setup lang="ts">
// The hero's terminal: a real run of node:24-alpine in this tab, or a recording of one. On a
// large screen with a mouse it starts by itself once it is in view; elsewhere it waits for a tap,
// with what it will download written on the button. Once a live run's server answered, the VM
// stays up and takes commands: typed at the prompt or picked from the suggestions under it.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  demo,
  DEMO_IMAGE,
  endSession,
  liveBlocker,
  playRecording,
  runCommand,
  runLive,
  stopCommand,
  SUGGESTIONS,
} from '../utils/demo';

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
const screen = ref<HTMLElement>();
const prompt = ref<HTMLInputElement>();
// the prerendered page assumes a browser that can run it when an image is configured; the
// browser checks once mounted
const blocker = ref<'no-image' | 'no-jspi' | undefined>(DEMO_IMAGE ? undefined : 'no-image');
const command = ref('');
/** Commands typed so far, newest last, and where ArrowUp has got to. */
const history: string[] = [];
let back = 0;
/** A suggestion picked before the VM was up: it runs once it is. */
let queued = '';
/** Whether the visitor asked for this run (a click), so the prompt may take the focus. */
let asked = false;
/**
 * Bytes as megabytes.
 *
 * @param bytes - A byte count.
 * @returns For example `25.4 MB`.
 */
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
const seconds = computed(() => (demo.elapsedMs / 1000).toFixed(1));
const mine = computed(() => demo.readCount - demo.startCount);
const typing = computed(() => demo.shell !== 'off');
const placeholder = computed(() => {
  if (demo.shell === 'busy') return 'running: Ctrl+C stops it';
  if (demo.shell !== 'off') return 'type a command';
  if (demo.ended) return 'stopped: run it again';
  if (demo.phase === 'running') return demo.mode === 'live' ? 'starting…' : 'a recording';
  if (blocker.value === 'no-jspi') return 'Chrome can run this';
  if (blocker.value) return 'only a recording here';
  if (demo.mode === 'recording' && demo.phase !== 'idle') return 'run it live to type';
  return 'run it, then type here';
});

/**
 * Start a live run and keep its events where the recording script finds them.
 *
 * @param byVisitor - Whether a click started it (the prompt then takes the focus).
 * @returns Nothing.
 */
function start(byVisitor = true): void {
  if (demo.phase === 'running') return;
  asked = byVisitor;
  void runLive().then((trace) => {
    // a run that ended in the recording takes no commands, a queued one included
    if (!trace) queued = '';
    else Object.assign(window, { __untainerTrace: trace });
  });
}

/**
 * Play the recording.
 *
 * @returns Nothing.
 */
function replay(): void {
  if (demo.phase === 'running') return;
  queued = '';
  void playRecording();
}

/**
 * Run what is at the prompt and keep it for ArrowUp.
 *
 * @param text - The command; the prompt's own when none is given.
 * @returns Nothing.
 */
function submit(text = command.value): void {
  const line = text.trim();
  if (!line || demo.shell !== 'idle') return;
  if (history.at(-1) !== line) history.push(line);
  back = history.length;
  command.value = '';
  void runCommand(line);
}

/**
 * Run a suggestion: at once when the VM is up, else once a run started by it is.
 *
 * @param text - The command.
 * @returns Nothing.
 */
function pick(text: string): void {
  if (demo.shell === 'idle') {
    submit(text);
    prompt.value?.focus({ preventScroll: true });
    return;
  }
  if (demo.shell === 'busy' || demo.phase === 'running' || blocker.value) return;
  queued = text;
  start();
}

/**
 * The prompt's keys: Enter runs, ArrowUp and ArrowDown walk the history, Ctrl+C stops the
 * command (or clears the line), Ctrl+L clears the terminal.
 *
 * @param event - The key.
 * @returns Nothing.
 */
function onKey(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault();
    submit();
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    if (!history.length) return;
    event.preventDefault();
    back = Math.max(0, Math.min(history.length, back + (event.key === 'ArrowUp' ? -1 : 1)));
    command.value = history[back] ?? '';
  } else if (event.ctrlKey && event.key === 'c' && !hasSelection()) {
    event.preventDefault();
    if (demo.shell === 'busy') stopCommand();
    else command.value = '';
  } else if (event.ctrlKey && event.key === 'l') {
    event.preventDefault();
    submit('clear');
  } else if (event.key === 'Escape' && demo.shell === 'busy') stopCommand();
}

/**
 * Whether the visitor has selected text in the page (Ctrl+C then copies it).
 *
 * @returns True when there is a selection.
 */
function hasSelection(): boolean {
  const input = prompt.value;
  if (input && input.selectionStart !== input.selectionEnd) return true;
  return !!getSelection()?.toString();
}

/**
 * A click in the terminal puts the cursor at the prompt, as in a terminal, unless it selected
 * text.
 *
 * @returns Nothing.
 */
function focusPrompt(): void {
  if (demo.shell === 'off' || hasSelection()) return;
  prompt.value?.focus({ preventScroll: true });
}

// the terminal follows its newest line, unless the visitor scrolled up to read
watch(
  () => [demo.lines.length, demo.lines.at(-1)],
  async () => {
    const el = screen.value;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    await nextTick();
    if (atEnd || demo.shell !== 'off') el.scrollTop = el.scrollHeight;
  },
);

// once the VM takes commands: a queued one runs, and a run the visitor asked for gets the focus
watch(
  () => demo.shell,
  async (shell, was) => {
    if (shell !== 'idle' || was !== 'off') return;
    await nextTick();
    if (asked) prompt.value?.focus({ preventScroll: true });
    if (queued) {
      const text = queued;
      queued = '';
      submit(text);
    }
  },
);

/**
 * Stop the VM when the page goes away.
 *
 * @returns Nothing.
 */
const onPageHide = () => void endSession();

onMounted(() => {
  addEventListener('pagehide', onPageHide);
  blocker.value = liveBlocker();
  const params = new URLSearchParams(location.search);
  if (params.has('autostart') && !blocker.value) return start(false);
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
      setTimeout(() => start(false), reduced ? 0 : 1500);
    }
  });
  seen.observe(el);
});

onBeforeUnmount(() => {
  removeEventListener('pagehide', onPageHide);
  void endSession();
});
</script>

<template>
  <LandingWindow ref="root" class="terminal" name="node:24-alpine">
    <template #meta>
      <span v-if="demo.phase !== 'idle'">{{ seconds }} s · {{ mb(demo.bytes) }}</span>
      <span v-if="demo.mode === 'recording'" class="tag">recording</span>
      <span v-else-if="demo.phase !== 'idle'" :class="['tag', { off: demo.ended }]">
        {{ demo.ended ? 'stopped' : 'live, in this tab' }}
      </span>
    </template>
    <div ref="screen" class="screen" aria-live="polite" @click="focusPrompt">
      <p v-if="demo.notice" class="notice">{{ demo.notice }}</p>
      <template v-if="demo.phase === 'idle'">
        <p class="hint">
          A Linux VM in this tab runs the official <code>node:24-alpine</code> image and starts an
          HTTP server in it.<template v-if="!blocker">
            Then it is yours: type commands into the container.</template
          >
        </p>
      </template>
      <template v-for="(line, i) in demo.lines" :key="i">
        <div v-if="line.kind === 'output' || line.kind === 'result'" :class="line.kind">
          {{ line.text }}
        </div>
        <div v-else-if="line.kind === 'input'" class="input">
          <span class="sigil" aria-hidden="true">$</span>{{ line.text }}
        </div>
        <div v-else-if="line.kind === 'info'" class="info">{{ line.text }}</div>
        <div v-else :class="['line', line.kind]">
          <span class="mark" aria-hidden="true" />
          <span class="text">{{ line.text }}</span>
          <span v-if="line.ms !== undefined" class="ms">{{ line.ms }} ms</span>
        </div>
      </template>
      <!-- a command at work: the square of a step that has not ended -->
      <div v-if="demo.shell === 'busy'" class="pending" aria-hidden="true">
        <span class="mark" />
      </div>
    </div>
    <div class="console">
      <form
        :class="['prompt', { on: typing, busy: demo.shell === 'busy' }]"
        @submit.prevent="submit()"
      >
        <span class="sigil" aria-hidden="true">$</span>
        <input
          ref="prompt"
          v-model="command"
          type="text"
          name="command"
          aria-label="A command to run in the container"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          enterkeyhint="send"
          :placeholder="placeholder"
          :disabled="!typing"
          :readonly="demo.shell === 'busy'"
          @keydown="onKey"
        />
        <button
          v-if="demo.shell === 'busy'"
          type="button"
          class="stop"
          title="Stop the command (Ctrl+C)"
          @click="stopCommand"
        >
          Stop
        </button>
      </form>
      <!-- where the VM cannot run there is nothing to try; the row keeps its place -->
      <div :class="['try', { blocked: blocker }]" role="group" aria-label="Commands to try">
        <span class="label">try</span>
        <button
          v-for="text in SUGGESTIONS"
          :key="text"
          type="button"
          :disabled="demo.shell === 'busy' || demo.phase === 'running' || !!blocker"
          @click="pick(text)"
        >
          {{ text }}
        </button>
      </div>
    </div>
    <div :class="['foot', { blocked: blocker && demo.phase === 'idle' }]">
      <p v-if="mine > 0" class="status">
        <strong>{{ demo.startCount }}</strong> to start
        <span class="mine"
          >+ <b>{{ mine }}</b> for your commands</span
        >, of {{ chunks.chunks }} chunks: {{ mb(demo.bytes) }} of {{ mb(chunks.storedBytes) }}
      </p>
      <p v-else class="status">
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
          <button type="button" class="run" :disabled="demo.phase === 'running'" @click="start()">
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
.tag.off {
  color: var(--l-muted);
}
.tag.off::before {
  background: var(--l-muted);
  animation: none;
}
.screen {
  /* the height of a finished run, kept from the start: the hero around it does not move; what
     the visitor's commands print scrolls inside */
  height: 13.25rem;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgb(255 255 255 / 0.18) transparent;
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
.pending {
  display: flex;
  align-items: center;
  height: 1.7em;
}
.step .mark,
.pending .mark {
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
/* a visitor's command, what it printed, and what it cost */
.input {
  margin-top: 0.75rem;
  color: var(--l-ink);
  overflow-wrap: anywhere;
}
.sigil {
  color: var(--l-accent);
  margin-right: 0.75ch;
  user-select: none;
}
.result {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: rgb(243 243 241 / 0.82);
}
.info {
  color: var(--l-muted);
  font-size: 0.75rem;
}
.input,
.result,
.info {
  transition:
    opacity 200ms var(--ease-out),
    transform 200ms var(--ease-out);
}
@starting-style {
  .input,
  .result,
  .info {
    opacity: 0;
    transform: translateY(4px);
  }
}
.prompt {
  display: flex;
  align-items: center;
  gap: 0.75ch;
  min-height: 2.75rem;
  padding: 0 0.5rem 0 1.25rem;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.8125rem;
  transition: background-color 180ms ease;
}
.prompt .sigil {
  margin: 0;
  color: var(--l-muted);
  transition: color 180ms ease;
}
.prompt.on .sigil {
  color: var(--l-accent);
}
.prompt input {
  flex: 1;
  min-width: 0;
  height: 2.75rem;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--l-ink);
  font: inherit;
  caret-color: var(--l-accent);
  /* a terminal's block cursor, where the browser draws one */
  caret-shape: block;
}
.prompt input::placeholder {
  color: rgb(166 166 163 / 0.7);
}
.prompt input:disabled {
  cursor: default;
}
.prompt.busy input {
  color: var(--l-muted);
}
.prompt .stop {
  min-height: 1.75rem;
  padding: 0 0.75rem;
  background: transparent;
  box-shadow: inset 0 0 0 1px rgb(255 106 61 / 0.55);
  color: var(--l-accent);
  font-size: 0.75rem;
}
/* the prompt and the suggestions: two rows, one on a wide screen; the whole of it lights up
   while the prompt has the focus */
.console {
  box-shadow: 0 -1px 0 rgb(255 255 255 / 0.08);
  transition: background-color 180ms ease;
}
.console:has(.prompt.on:focus-within) {
  background: rgb(255 255 255 / 0.03);
}
@media (min-width: 1024px) {
  .console {
    display: flex;
    align-items: center;
  }
  .console .prompt {
    flex: 1;
    min-width: 12rem;
  }
  .console .try {
    padding: 0 0.5rem 0 0;
  }
  .console .prompt {
    padding-right: 1rem;
  }
  .console .try.blocked {
    visibility: hidden;
  }
}
/* the suggestions: one row, scrolled sideways where it does not fit */
.try {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0 1.25rem 0.75rem;
  overflow-x: auto;
  scrollbar-width: none;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.75rem;
}
.try .label {
  flex: none;
  margin-right: 0.25rem;
  color: var(--l-muted);
  transition: opacity 180ms ease;
}
.try:has(button:disabled) .label {
  opacity: 0.45;
}
.try button {
  flex: none;
  min-height: 1.75rem;
  padding: 0 0.625rem;
  background: transparent;
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.12);
  color: var(--l-muted);
  font-size: 0.75rem;
  white-space: nowrap;
  transition:
    transform 140ms var(--ease-out),
    color 180ms ease,
    box-shadow 180ms ease,
    background-color 180ms ease;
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
/* what the visitor's commands read: the light squares in the grid */
.mine b {
  color: var(--l-ink);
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
    white-space: nowrap;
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
  .prompt .stop:hover {
    background: rgb(255 106 61 / 0.12);
  }
  .try button:not(:disabled):hover {
    color: var(--l-ink);
    background: rgb(255 255 255 / 0.05);
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.28);
  }
}
/* a phone zooms into an input set below 16 px */
@media (pointer: coarse) {
  .prompt input {
    font-size: 16px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .line,
  .output,
  .input,
  .result,
  .info,
  button {
    transition: none;
  }
  .step .mark,
  .pending .mark,
  .tag::before {
    animation: none;
  }
}
</style>
