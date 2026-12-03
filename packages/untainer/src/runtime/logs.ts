/** Which output of a container. */
export type LogStream = "stdout" | "stderr";

interface Line {
  stream: LogStream;
  text: string;
}

/**
 * Collects a container's output line by line. It always drains both streams, because the guest
 * program blocks once nobody reads its output, and keeps the last `limit` lines.
 */
export class LogBuffer {
  readonly #limit: number;
  readonly #lines: Line[] = [];
  #dropped = 0;
  #closed = false;
  #wake: (() => void) | undefined;
  #pending = 0;

  constructor(limit = 10_000) {
    this.#limit = limit;
  }

  /** Read `stream` to its end, splitting it into lines. */
  async drain(stream: ReadableStream<Uint8Array>, name: LogStream): Promise<void> {
    this.#pending++;
    const decoder = new TextDecoder();
    let partial = "";
    try {
      for await (const chunk of stream) {
        const text = partial + decoder.decode(chunk, { stream: true });
        const parts = text.split("\n");
        partial = parts.pop() ?? "";
        for (const part of parts) this.#push({ stream: name, text: part });
      }
    } catch {
      // the stream errors when the session is lost; what was read so far stays
    } finally {
      partial += decoder.decode();
      if (partial) this.#push({ stream: name, text: partial });
      if (--this.#pending === 0) this.#close();
    }
  }

  /** Lines so far, then live ones until both streams ended. */
  async *lines(filter: LogStream | "both" = "both"): AsyncGenerator<string> {
    let index = this.#dropped;
    for (;;) {
      while (index < this.#dropped + this.#lines.length) {
        if (index < this.#dropped) index = this.#dropped;
        const line = this.#lines[index - this.#dropped];
        index++;
        if (line && (filter === "both" || line.stream === filter)) yield line.text;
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

  #push(line: Line): void {
    this.#lines.push(line);
    if (this.#lines.length > this.#limit) {
      this.#lines.shift();
      this.#dropped++;
    }
    this.#notify();
  }

  #close(): void {
    this.#closed = true;
    this.#notify();
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }
}
