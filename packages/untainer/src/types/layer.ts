/** Read access to one layer's file system image, wherever its bytes come from. */
export interface LayerSource {
  /** Size of the image in bytes. */
  readonly size: number;
  /** Read `length` bytes at `offset` (fewer only at the end of the image). */
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Chunks that could not be fetched (after their tries), in the order they failed. */
  fetchFailures?(): readonly FetchFailure[];
  /** The chunks `--slim` removed that reads asked for so far, by index, in the order first asked. */
  removedReads?(): readonly number[];
  /** Release whatever the source holds open. */
  close?(): Promise<void>;
}

/** A chunk of a layer that could not be fetched. */
export interface FetchFailure {
  /** Its byte range in the layer, `[start, end)`. */
  range: [number, number];
  /** What was asked for, when the source said. */
  url?: string;
  /** The host's answer, when there was one. */
  status?: number;
  /** Why, as `ERR_FETCH` said it. */
  message: string;
}
