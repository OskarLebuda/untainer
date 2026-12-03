// The browser's chunk decoder, run in a dedicated worker so that decompressing and hashing
// chunks never takes the page's thread. zstd comes from zstddec (WebAssembly), bundled into this
// file only: the Node entry never loads it.
import { ZSTDDecoder } from 'zstddec';
import type { DecodeReply, DecodeRequest, WorkerScope, ZstdExports } from '../types/decoder.ts';

let zstd: ZstdExports | undefined;
// one input and one output region in the WebAssembly memory, grown when a chunk needs more
const region = { input: 0, inputSize: 0, output: 0, outputSize: 0 };

/** zstddec's decoder, kept only to get its WebAssembly instance. */
class Decoder extends ZSTDDecoder {
  /**
   * Keep the instance zstddec has just created, so that chunks can be decompressed into the
   * caller's buffer without the copy `decode()` makes.
   *
   * @param result - The instantiated module.
   * @returns Nothing.
   */
  override _init(result: WebAssembly.WebAssemblyInstantiatedSource): void {
    zstd = result.instance.exports as unknown as ZstdExports;
    ZSTDDecoder.prototype._init(result);
  }
}

const ready = new Decoder().init();

/**
 * Make sure a region of the WebAssembly memory holds at least `size` bytes.
 *
 * @param which - The input or the output region.
 * @param size - Bytes needed.
 * @returns The region's address.
 */
function reserve(which: 'input' | 'output', size: number): number {
  const sizeKey = which === 'input' ? 'inputSize' : 'outputSize';
  if (region[sizeKey] < size) {
    if (region[which]) zstd!.free(region[which]);
    region[which] = zstd!.malloc(size);
    region[sizeKey] = size;
  }
  return region[which];
}

/**
 * Decompress one chunk into `out` and check its SHA-256.
 *
 * @param request - The chunk, the output buffer and the expected hash.
 * @returns The bytes written, or an error message.
 */
async function decode(request: DecodeRequest): Promise<{ written: number; error?: string }> {
  await ready;
  const input = new Uint8Array(request.compressed);
  const out = new Uint8Array(request.out);
  const src = reserve('input', input.length);
  const dst = reserve('output', out.length);
  new Uint8Array(zstd!.memory.buffer, src, input.length).set(input);
  const written = zstd!.ZSTD_decompress(dst, out.length, src, input.length);
  // zstd reports errors as sizes near the top of the address space; >>> 0 reads them unsigned
  if (written >>> 0 > out.length) return { written: 0, error: 'does not decompress' };
  out.set(new Uint8Array(zstd!.memory.buffer, dst, written));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', out.subarray(0, written)));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  if (hex !== request.hash) return { written, error: `has hash ${hex}` };
  return { written };
}

const scope = self as unknown as WorkerScope;
scope.onmessage = async ({ data }) => {
  let result: { written: number; error?: string };
  try {
    result = await decode(data);
  } catch (error) {
    result = { written: 0, error: String(error) };
  }
  const reply: DecodeReply = { id: data.id, compressed: data.compressed, out: data.out, ...result };
  scope.postMessage(reply, [data.compressed, data.out]);
};
