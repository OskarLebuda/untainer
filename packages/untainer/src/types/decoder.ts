/** A request to the browser's decoder worker. Both buffers are transferred. */
export interface DecodeRequest {
  id: number;
  compressed: ArrayBuffer;
  /** Where the chunk goes; at least as long as the chunk. */
  out: ArrayBuffer;
  hash: string;
}

/** The decoder worker's answer. Both buffers come back, transferred. */
export interface DecodeReply {
  id: number;
  compressed: ArrayBuffer;
  out: ArrayBuffer;
  /** Bytes written to `out`. */
  written: number;
  /** Set when the chunk does not decompress or does not match its hash. */
  error?: string;
}

/** The parts of zstd's WebAssembly module the decoder calls. */
export interface ZstdExports {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(pointer: number): void;
  ZSTD_decompress(dst: number, dstCapacity: number, src: number, srcSize: number): number;
}

/** What a worker's global scope offers the decoder. */
export interface WorkerScope {
  onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(message: DecodeReply, transfer: Transferable[]): void;
}
