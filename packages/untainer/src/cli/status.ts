import { paint } from './style.ts';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * One live status line on stderr: a spinner, the running step, the time it has taken and a
 * detail (such as download progress), redrawn in place. On a terminal only; elsewhere (pipes,
 * CI logs) nothing is drawn until the step ends, so logs get one line per step.
 */
export class StatusLine {
  readonly #stream = process.stderr;
  readonly #live = Boolean(process.stderr.isTTY);
  #timer: ReturnType<typeof setInterval> | undefined;
  #label = '';
  #detail = '';
  #started = 0;
  #frame = 0;

  /**
   * Start showing a step.
   *
   * @param label - What runs, such as `Fetching layers`.
   * @returns Nothing.
   */
  start(label: string): void {
    this.#label = label;
    this.#detail = '';
    this.#started = performance.now();
    if (!this.#live) return;
    this.#draw();
    this.#timer = setInterval(() => this.#draw(), 80);
  }

  /**
   * Change the detail shown after the label; drawn with the next frame.
   *
   * @param detail - For example `12.3 / 62.4 MB · 4.1 MB/s`.
   * @returns Nothing.
   */
  update(detail: string): void {
    this.#detail = detail;
  }

  /**
   * Replace the status with a finished line.
   *
   * @param line - The line to keep, such as `✓ Fetched layers  3.2 s`.
   * @returns Nothing.
   */
  done(line: string): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#stream.write(`${this.#live ? '\r\u001B[2K' : ''}${line}\n`);
  }

  /**
   * Print a line above the status (a warning that comes while a step runs), then draw the
   * status again under it.
   *
   * @param line - The line.
   * @returns Nothing.
   */
  log(line: string): void {
    this.#stream.write(`${this.#live ? '\r\u001B[2K' : ''}${line}\n`);
    if (this.#timer) this.#draw();
  }

  /**
   * How long the current step has been running, in milliseconds.
   *
   * @returns Milliseconds since `start()`.
   */
  elapsed(): number {
    return performance.now() - this.#started;
  }

  /**
   * Redraw the line: next spinner frame, label, detail, elapsed time.
   *
   * @returns Nothing.
   */
  #draw(): void {
    const frame = paint('cyan', FRAMES[this.#frame++ % FRAMES.length]!, this.#stream);
    const time = paint('gray', `${(this.elapsed() / 1000).toFixed(1)} s`, this.#stream);
    const detail = this.#detail ? `  ${paint('gray', this.#detail, this.#stream)}` : '';
    this.#stream.write(`\r\u001B[2K  ${frame} ${this.#label}${detail}  ${time}`);
  }
}
