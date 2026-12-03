import { UntainerError } from './errors.ts';
import type { BootPartEntry, BootPartEvent } from '../types/boot.ts';

/** The first four bytes of a boot bundle part: `UNCB`. */
const MAGIC = [0x55, 0x4e, 0x43, 0x42];

/**
 * Write a boot bundle part: `UNCB`, the length of a JSON header (32-bit little-endian), the
 * header `{"chunks":[[hash, offset, length], ...]}` (offsets from the end of the header), then the
 * compressed chunks one after another, in the order given.
 *
 * @param entries - The chunks, in read order.
 * @returns The part's bytes.
 */
export function encodeBootPart(entries: readonly BootPartEntry[]): Uint8Array {
  let offset = 0;
  const chunks = entries.map((e) => {
    const entry = [e.hash, offset, e.data.length] as const;
    offset += e.data.length;
    return entry;
  });
  const header = new TextEncoder().encode(JSON.stringify({ chunks }));
  const out = new Uint8Array(8 + header.length + offset);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, header.length, true);
  out.set(header, 8);
  let at = 8 + header.length;
  for (const e of entries) {
    out.set(e.data, at);
    at += e.data.length;
  }
  return out;
}

/**
 * Read a boot bundle part as it streams in: its header as soon as it has arrived, then each chunk
 * as soon as its last byte has.
 *
 * @param stream - The part's bytes.
 * @returns An async iterator over the header and the chunks.
 * @yields The header first, then each chunk.
 * @throws {UntainerError} `ERR_CHUNK_HASH` when the bytes are not a boot bundle part or end early.
 */
export async function* readBootPart(
  stream: AsyncIterable<Uint8Array>,
): AsyncGenerator<BootPartEvent> {
  // the bytes not yet handed out, and where they start in the part
  let buffer = new Uint8Array(0);
  let base = 0;
  let header: Array<[string, number, number]> | undefined;
  let dataStart = 0;
  let next = 0;
  for await (const piece of stream) {
    const grown = new Uint8Array(buffer.length + piece.length);
    grown.set(buffer);
    grown.set(piece, buffer.length);
    buffer = grown;
    if (!header) {
      if (buffer.length < 8) continue;
      if (MAGIC.some((b, i) => buffer[i] !== b)) {
        throw new UntainerError('ERR_CHUNK_HASH', 'not a boot bundle part');
      }
      const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(4, true);
      if (buffer.length < 8 + length) continue;
      header = (
        JSON.parse(new TextDecoder().decode(buffer.subarray(8, 8 + length))) as {
          chunks: Array<[string, number, number]>;
        }
      ).chunks;
      dataStart = 8 + length;
      yield { type: 'header', hashes: header.map(([hash]) => hash) };
    }
    let used = 0;
    while (next < header.length) {
      const [hash, offset, length] = header[next]!;
      const start = dataStart + offset - base;
      const end = start + length;
      if (buffer.length < end) break;
      yield { type: 'chunk', hash, data: buffer.slice(start, end) };
      used = end;
      next++;
    }
    // drop what was handed out, so each byte is copied a bounded number of times
    if (used > 0) {
      buffer = buffer.slice(used);
      base += used;
    }
  }
  if (!header || next < header.length) {
    throw new UntainerError('ERR_CHUNK_HASH', 'a boot bundle part ended early');
  }
}
