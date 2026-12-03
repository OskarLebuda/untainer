import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vite-plus/test';
import { encodeBootPart, readBootPart } from '../src/core/boot.ts';
import type { BootPartEvent } from '../src/types/boot.ts';

/**
 * Some chunks of random bytes with their hashes.
 *
 * @param n - How many.
 * @returns The chunks.
 */
function chunks(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const data = new Uint8Array(randomBytes(1000 + i * 37));
    return { hash: createHash('sha256').update(data).digest('hex'), data };
  });
}

/**
 * Stream bytes in pieces of a given size.
 *
 * @param bytes - The bytes.
 * @param size - Bytes per piece.
 * @returns An async iterator over the pieces.
 * @yields Each piece.
 */
async function* pieces(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let o = 0; o < bytes.length; o += size) yield bytes.slice(o, o + size);
}

/**
 * Read a whole part.
 *
 * @param stream - Its bytes.
 * @returns Every event.
 */
async function readAll(stream: AsyncIterable<Uint8Array>): Promise<BootPartEvent[]> {
  const events: BootPartEvent[] = [];
  for await (const e of readBootPart(stream)) events.push(e);
  return events;
}

describe('boot bundle parts', () => {
  test.each([1, 7, 4096, 1 << 20])('round trip, read in pieces of %i bytes', async (size) => {
    const entries = chunks(12);
    const events = await readAll(pieces(encodeBootPart(entries), size));
    expect(events[0]).toEqual({ type: 'header', hashes: entries.map((e) => e.hash) });
    expect(events.slice(1)).toEqual(
      entries.map((e) => ({ type: 'chunk', hash: e.hash, data: e.data })),
    );
  });

  test('the header comes before the chunks arrive', async () => {
    const part = encodeBootPart(chunks(3));
    // the header and a few bytes of the first chunk
    const headerEnd = 8 + new DataView(part.buffer).getUint32(4, true);
    const reader = readBootPart(pieces(part.slice(0, headerEnd + 10), 64));
    expect((await reader.next()).value).toMatchObject({ type: 'header' });
  });

  test('a part that ends early, or is not a part, is an error', async () => {
    const part = encodeBootPart(chunks(3));
    await expect(readAll(pieces(part.slice(0, part.length - 10), 64))).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_CHUNK_HASH' }),
    );
    await expect(readAll(pieces(new Uint8Array(64), 64))).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_CHUNK_HASH' }),
    );
  });
});
