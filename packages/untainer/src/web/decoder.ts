import { UntainerError } from '../core/errors.ts';
import type { ChunkDecoder, DecodedChunk } from '../types/chunks.ts';
import type { DecodeReply, DecodeRequest } from '../types/decoder.ts';

let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, (reply: DecodeReply) => void>();

/**
 * The worker that decodes chunks, started on first use: `decoder-worker.mjs` next to this file.
 *
 * @returns The worker.
 */
function decoderWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./decoder-worker.mjs', import.meta.url), { type: 'module' });
  /**
   * Hand a reply to the call that waits for it.
   *
   * @param event - The worker's message.
   * @param event.data - The reply.
   * @returns Nothing.
   */
  worker.onmessage = ({ data }: MessageEvent<DecodeReply>) => {
    pending.get(data.id)?.(data);
    pending.delete(data.id);
  };
  return worker;
}

/**
 * A whole ArrayBuffer with exactly these bytes, to transfer: the view's own buffer when it is
 * the whole of it, else a copy.
 *
 * @param view - The bytes.
 * @returns An ArrayBuffer holding them from offset 0.
 */
function whole(view: Uint8Array): ArrayBuffer {
  const buffer = view.buffer as ArrayBuffer;
  if (view.byteOffset === 0 && view.byteLength === buffer.byteLength) return buffer;
  return view.slice().buffer as ArrayBuffer;
}

/**
 * Decodes chunks in a dedicated worker (zstd in WebAssembly, SHA-256 there too); the page's
 * thread only moves buffers. The output buffer goes to the worker and comes back, so a pooled
 * buffer stays in use.
 */
export const workerDecoder: ChunkDecoder = {
  /**
   * Decompress a chunk into `out` in the worker and check its hash.
   *
   * @param compressed - The zstd-compressed chunk; its buffer is transferred.
   * @param hash - The expected SHA-256, hex.
   * @param out - Where to write; its buffer is transferred and returned.
   * @returns The returned buffers and the bytes written.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when the content does not match or does not fit.
   */
  decode(compressed, hash, out): Promise<DecodedChunk> {
    const id = nextId++;
    const request: DecodeRequest = {
      id,
      compressed: whole(compressed),
      out: whole(out),
      hash,
    };
    return new Promise((resolve, reject) => {
      pending.set(id, (reply) => {
        const back = {
          out: new Uint8Array(reply.out),
          written: reply.written,
          compressed: new Uint8Array(reply.compressed),
        };
        if (reply.error) {
          reject(
            Object.assign(new UntainerError('ERR_CHUNK_HASH', `chunk ${hash} ${reply.error}`), {
              out: back.out,
            }),
          );
        } else {
          resolve(back);
        }
      });
      decoderWorker().postMessage(request, [request.compressed, request.out]);
    });
  },
};
