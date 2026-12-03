/** What a boot bundle part's reader yields: first the list of its chunks, then each chunk. */
export type BootPartEvent =
  | { type: 'header'; hashes: string[] }
  | { type: 'chunk'; hash: string; data: Uint8Array };

/** One chunk to pack into a boot bundle part. */
export interface BootPartEntry {
  /** SHA-256 of the chunk's uncompressed content, hex. */
  hash: string;
  /** The compressed chunk, as in `chunks/`. */
  data: Uint8Array;
}
