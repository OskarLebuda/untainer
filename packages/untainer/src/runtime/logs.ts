import type { LogLine, LogStream } from '../types/logs.ts';

/**
 * Collects a container's output line by line. It always drains both streams, because a guest
 * program blocks once nobody reads its output, and keeps the last `limit` lines.
 */
export class LogBuffer {
  readonly #limit: number;
  readonly #lines: LogLine[] = [];
  #dropped = 0;
  #closed = false;
  #wake: (() => void) | undefined;
  #pending = 0;

  /**
   * Create an empty buffer.
   *
   * @param limit - How many lines to keep; older lines are dropped first.
   * @returns The buffer.
   */
  constructor(limit = 10_000) {
    this.#limit = limit;
  }

  /**
   * Read `stream` to its end and add its lines. The buffer closes once every stream given to
   * `drain()` has ended. A stream that errors (the guest session was lost) ends quietly with
   * what was read so far.
   *
   * @param stream - stdout or stderr of the container's main process.
   * @param name - Which of the two it is.
   * @returns A promise that settles when the stream has ended.
   */
  async drain(stream: ReadableStream<Uint8Array>, name: LogStream): Promise<void> {
    this.#pending++;
    const decoder = new TextDecoder();
    let partial = '';
    try {
      for await (const chunk of stream) {
        const parts = (partial + decoder.decode(chunk, { stream: true })).split('\n');
        partial = parts.pop() ?? '';
        for (const part of parts) this.#push({ stream: name, text: part });
      }
    } catch {
      // keep what was read
    } finally {
      partial += decoder.decode();
      if (partial) this.#push({ stream: name, text: partial });
      if (--this.#pending === 0) this.#close();
    }
  }

  /**
   * Iterate over the lines kept so far, then over new ones as they come, until the streams end.
   * Lines dropped by the limit while the reader was slow are skipped.
   *
   * @param filter - Only lines from this stream, or `both`.
   * @returns An async iterator that ends once the container's output has ended.
   * @yields Each line, without its line ending.
   */
  async *lines(filter: LogStream | 'both' = 'both'): AsyncGenerator<string> {
    let index = this.#dropped;
    for (;;) {
      while (index < this.#dropped + this.#lines.length) {
        if (index < this.#dropped) index = this.#dropped;
        const line = this.#lines[index - this.#dropped];
        index++;
        if (line && (filter === 'both' || line.stream === filter)) yield line.text;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        const previous = this.#wake;
        this.#wake = () => {
          previous?.();
          resolve();
        };
      });
    }
  }

  /**
   * Add a line, dropping the oldest one past the limit, and wake waiting readers.
   *
   * @param line - The line and its stream.
   * @returns Nothing.
   */
  #push(line: LogLine): void {
    this.#lines.push(line);
    if (this.#lines.length > this.#limit) {
      this.#lines.shift();
      this.#dropped++;
    }
    this.#notify();
  }

  /**
   * Mark the buffer complete and wake waiting readers, so their iterators end.
   *
   * @returns Nothing.
   */
  #close(): void {
    this.#closed = true;
    this.#notify();
  }

  /**
   * Wake every reader that waits for a new line.
   *
   * @returns Nothing.
   */
  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }
}
