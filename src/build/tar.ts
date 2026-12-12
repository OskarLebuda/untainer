import type { TarEntry, TarEntryInput, TarEntryType } from '../types/tar.ts';

const BLOCK = 512;
const TYPES: Record<string, TarEntryType> = {
  '0': 'file',
  '\0': 'file',
  '7': 'file',
  '1': 'hardlink',
  '2': 'symlink',
  '3': 'char',
  '4': 'block',
  '5': 'dir',
  '6': 'fifo',
};
const FLAGS: Record<TarEntryType, string> = {
  file: '0',
  hardlink: '1',
  symlink: '2',
  char: '3',
  block: '4',
  dir: '5',
  fifo: '6',
};
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * Read a tar archive entry by entry while it streams in. Understands USTAR, PAX extended headers
 * (path, linkpath, size, uid, gid, mtime and `SCHILY.xattr.*`), GNU long names and base-256
 * numbers. Global PAX headers and unknown entry types are skipped.
 *
 * @param chunks - The archive's bytes, uncompressed, in order.
 * @param options - `concatenated`: keep reading past zero blocks, for archives glued together
 *   (Alpine packages are three tar segments in a row). `data: false`: skip file contents without
 *   reading them into memory (every entry's `data` is then empty), for a scan of the headers; a
 *   function reads the contents of the entries whose name it accepts only.
 * @returns An async iterator over the entries; it ends at the end-of-archive marker (or, with
 *   `concatenated`, at the input's end).
 * @yields Each entry, with the content of regular files.
 * @throws {Error} When a header checksum is wrong or the archive ends inside an entry.
 */
export async function* readTar(
  chunks: AsyncIterable<Uint8Array>,
  options: { concatenated?: boolean; data?: boolean | ((name: string) => boolean) } = {},
): AsyncGenerator<TarEntry> {
  const input = new ByteReader(chunks);
  let pax: Record<string, Uint8Array> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    const header = await input.read(BLOCK);
    if (!header) return;
    if (header.every((b) => b === 0)) {
      if (options.concatenated) continue;
      return;
    }
    verifyChecksum(header);
    const flag = String.fromCharCode(header[156]!);
    let size = number(header, 124, 12);
    if (pax.size) size = Number(text(pax.size));
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    const isMeta = flag === 'x' || flag === 'g' || flag === 'L' || flag === 'K';
    const prefix = cString(header.subarray(345, 500));
    const shortName = cString(header.subarray(0, 100));
    const name = pax.path
      ? text(pax.path)
      : (longName ?? (prefix ? `${prefix}/${shortName}` : shortName));
    const wanted = typeof options.data === 'function' ? options.data(name) : options.data !== false;
    const offset = input.position;
    let body: Uint8Array = new Uint8Array(0);
    if (isMeta || wanted) {
      const read = await input.read(size);
      if (!read) throw new Error('tar: archive ends inside an entry');
      body = read;
      if (!(await input.skip(padding))) throw new Error('tar: archive ends inside an entry');
    } else if (!(await input.skip(size + padding))) {
      throw new Error('tar: archive ends inside an entry');
    }
    if (flag === 'x') {
      pax = { ...pax, ...parsePax(body) };
      continue;
    }
    if (flag === 'g') continue;
    if (flag === 'L') {
      longName = cString(body);
      continue;
    }
    if (flag === 'K') {
      longLink = cString(body);
      continue;
    }
    const type = TYPES[flag];
    if (type) {
      const xattrs: Record<string, Uint8Array> = {};
      for (const [key, value] of Object.entries(pax)) {
        if (key.startsWith('SCHILY.xattr.')) xattrs[key.slice('SCHILY.xattr.'.length)] = value;
      }
      yield {
        name,
        type,
        mode: number(header, 100, 8) & 0o7777,
        uid: pax.uid ? Number(text(pax.uid)) : number(header, 108, 8),
        gid: pax.gid ? Number(text(pax.gid)) : number(header, 116, 8),
        mtime: pax.mtime ? Number(text(pax.mtime)) : number(header, 136, 12),
        linkname: pax.linkpath
          ? text(pax.linkpath)
          : (longLink ?? cString(header.subarray(157, 257))),
        devmajor: number(header, 329, 8),
        devminor: number(header, 337, 8),
        xattrs,
        size: type === 'file' ? size : 0,
        offset,
        data: type === 'file' ? body : new Uint8Array(0),
      };
    }
    pax = {};
    longName = undefined;
    longLink = undefined;
  }
}

/**
 * Write a tar archive in PAX format. Every entry gets a PAX header when it needs one: for
 * extended attributes, or for a name or link target longer than the USTAR fields allow.
 *
 * @param entries - The entries, in order; omitted fields default to a root-owned regular file
 *   with mode 0644 and mtime 0.
 * @returns The complete archive, including the end-of-archive marker.
 */
export function writeTar(entries: readonly TarEntryInput[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const input of entries) {
    const type = input.type ?? 'file';
    const data = type === 'file' ? (input.data ?? new Uint8Array(0)) : new Uint8Array(0);
    const linkname = input.linkname ?? '';
    const records: Array<[string, Uint8Array]> = [];
    if (encoder.encode(input.name).length > 100) records.push(['path', encoder.encode(input.name)]);
    if (encoder.encode(linkname).length > 100) records.push(['linkpath', encoder.encode(linkname)]);
    for (const [key, value] of Object.entries(input.xattrs ?? {})) {
      records.push([`SCHILY.xattr.${key}`, value]);
    }
    if (records.length > 0) {
      const body = paxBody(records);
      parts.push(header({ name: 'PaxHeader', flag: 'x', size: body.length }), pad(body));
    }
    parts.push(
      header({
        name: input.name,
        flag: FLAGS[type],
        size: data.length,
        mode: input.mode ?? (type === 'dir' ? 0o755 : 0o644),
        uid: input.uid ?? 0,
        gid: input.gid ?? 0,
        mtime: input.mtime ?? 0,
        linkname,
        devmajor: input.devmajor ?? 0,
        devminor: input.devminor ?? 0,
      }),
      pad(data),
    );
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return concat(parts);
}

/**
 * Pulls exact numbers of bytes out of a stream of chunks of any size. Chunks are kept in a list
 * and copied once, when a read needs them, so reading a large entry costs linear time.
 */
class ByteReader {
  readonly #source: AsyncIterator<Uint8Array>;
  readonly #chunks: Uint8Array[] = [];
  #available = 0;
  #done = false;
  /** Bytes read or skipped so far: where the next read starts in the stream. */
  position = 0;

  /**
   * Wrap a byte stream.
   *
   * @param chunks - The bytes, in order.
   * @returns The reader.
   */
  constructor(chunks: AsyncIterable<Uint8Array>) {
    this.#source = chunks[Symbol.asyncIterator]();
  }

  /**
   * Read exactly `length` bytes.
   *
   * @param length - How many bytes.
   * @returns The bytes, or undefined when the stream ended first.
   */
  async read(length: number): Promise<Uint8Array | undefined> {
    if (!(await this.#fill(length))) return undefined;
    const first = this.#chunks[0];
    if (first && first.length >= length) {
      this.#consume(length);
      return first.subarray(0, length);
    }
    const out = new Uint8Array(length);
    let at = 0;
    while (at < length) {
      const chunk = this.#chunks[0]!;
      const take = Math.min(chunk.length, length - at);
      out.set(chunk.subarray(0, take), at);
      at += take;
      this.#consume(take);
    }
    return out;
  }

  /**
   * Skip `length` bytes without keeping them.
   *
   * @param length - How many bytes.
   * @returns False when the stream ended first.
   */
  async skip(length: number): Promise<boolean> {
    let left = length;
    while (left > 0) {
      if (this.#available === 0 && !(await this.#fill(1))) return false;
      const take = Math.min(this.#chunks[0]!.length, left);
      this.#consume(take);
      left -= take;
    }
    return true;
  }

  /**
   * Pull chunks until at least `length` bytes are buffered.
   *
   * @param length - Bytes needed.
   * @returns False when the stream ended first.
   */
  async #fill(length: number): Promise<boolean> {
    while (this.#available < length && !this.#done) {
      const next = await this.#source.next();
      if (next.done) this.#done = true;
      else if (next.value.length > 0) {
        this.#chunks.push(next.value);
        this.#available += next.value.length;
      }
    }
    return this.#available >= length;
  }

  /**
   * Drop `length` bytes from the front of the first chunk.
   *
   * @param length - At most the first chunk's length.
   * @returns Nothing.
   */
  #consume(length: number): void {
    const first = this.#chunks[0]!;
    if (length === first.length) this.#chunks.shift();
    else this.#chunks[0] = first.subarray(length);
    this.#available -= length;
    this.position += length;
  }
}

/**
 * Check a header's checksum: the sum of its bytes with the checksum field read as spaces.
 *
 * @param header - A 512-byte header block.
 * @returns Nothing.
 * @throws {Error} When the stored checksum does not match.
 */
function verifyChecksum(header: Uint8Array): void {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  if (sum !== number(header, 148, 8)) throw new Error('tar: header checksum mismatch');
}

/**
 * Read a numeric header field: octal text, or base-256 when the first byte has its high bit set.
 *
 * @param header - The header block.
 * @param offset - Where the field starts.
 * @param length - The field's length.
 * @returns The number; 0 for an empty field.
 */
function number(header: Uint8Array, offset: number, length: number): number {
  const field = header.subarray(offset, offset + length);
  if (field[0]! & 0x80) {
    let value = field[0]! & 0x7f;
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!;
    return value;
  }
  const digits = cString(field).trim();
  return digits ? Number.parseInt(digits, 8) : 0;
}

/**
 * Decode a NUL-terminated header field.
 *
 * @param bytes - The field.
 * @returns The text up to the first NUL.
 */
function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/**
 * Decode a PAX value as UTF-8.
 *
 * @param bytes - The value.
 * @returns The text.
 */
function text(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/**
 * Parse the records of a PAX extended header: `<length> <key>=<value>\n`. Values stay bytes,
 * because xattr values are binary.
 *
 * @param body - The extended header's data.
 * @returns Keys to their raw values.
 * @throws {Error} When a record's length does not fit the data.
 */
function parsePax(body: Uint8Array): Record<string, Uint8Array> {
  const records: Record<string, Uint8Array> = {};
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number(decoder.decode(body.subarray(at, space)));
    if (!(length > 0) || at + length > body.length) throw new Error('tar: malformed PAX record');
    const record = body.subarray(space + 1, at + length - 1);
    const equals = record.indexOf(0x3d);
    records[decoder.decode(record.subarray(0, equals))] = record.slice(equals + 1);
    at += length;
  }
  return records;
}

/**
 * Encode PAX records. The length prefix counts itself, so it is found by trying.
 *
 * @param records - Keys and raw values.
 * @returns The extended header's data.
 */
function paxBody(records: ReadonlyArray<[string, Uint8Array]>): Uint8Array {
  const out: Uint8Array[] = [];
  for (const [key, value] of records) {
    const rest = 1 + encoder.encode(key).length + 1 + value.length + 1;
    let length = rest + 1;
    while (String(length).length + rest !== length) length = String(length).length + rest;
    out.push(encoder.encode(`${length} ${key}=`), value, encoder.encode('\n'));
  }
  return concat(out);
}

/**
 * Build a USTAR header block with its checksum.
 *
 * @param f - The header's fields; names longer than 100 bytes are cut (a PAX record carries them).
 * @returns The 512-byte block.
 */
function header(f: {
  name: string;
  flag: string;
  size: number;
  mode?: number;
  uid?: number;
  gid?: number;
  mtime?: number;
  linkname?: string;
  devmajor?: number;
  devminor?: number;
}): Uint8Array {
  const block = new Uint8Array(BLOCK);
  putText(block, 0, 100, f.name);
  putOctal(block, 100, 8, f.mode ?? 0o644);
  putOctal(block, 108, 8, f.uid ?? 0);
  putOctal(block, 116, 8, f.gid ?? 0);
  putOctal(block, 124, 12, f.size);
  putOctal(block, 136, 12, Math.floor(f.mtime ?? 0));
  putText(block, 148, 8, '        ');
  putText(block, 156, 1, f.flag);
  putText(block, 157, 100, f.linkname ?? '');
  putText(block, 257, 8, 'ustar\x0000');
  putOctal(block, 329, 8, f.devmajor ?? 0);
  putOctal(block, 337, 8, f.devminor ?? 0);
  let sum = 0;
  for (const b of block) sum += b;
  putText(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

/**
 * Write text into a header field, cut to the field's length.
 *
 * @param block - The header block.
 * @param offset - Where the field starts.
 * @param length - The field's length.
 * @param value - The text.
 * @returns Nothing.
 */
function putText(block: Uint8Array, offset: number, length: number, value: string): void {
  block.set(encoder.encode(value).subarray(0, length), offset);
}

/**
 * Write a number into a header field as zero-padded octal followed by a NUL.
 *
 * @param block - The header block.
 * @param offset - Where the field starts.
 * @param length - The field's length, NUL included.
 * @param value - The number.
 * @returns Nothing.
 */
function putOctal(block: Uint8Array, offset: number, length: number, value: number): void {
  putText(block, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

/**
 * Pad data to a whole number of 512-byte blocks.
 *
 * @param data - Any bytes.
 * @returns The data followed by zeros up to the next block boundary.
 */
function pad(data: Uint8Array): Uint8Array {
  const rest = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return rest === 0 ? data : concat([data, new Uint8Array(rest)]);
}

/**
 * Join byte arrays.
 *
 * @param parts - The arrays, in order.
 * @returns One array with all their bytes.
 */
function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
