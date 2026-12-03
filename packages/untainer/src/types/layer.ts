/** Read access to one layer's file system image, wherever its bytes come from. */
export interface LayerSource {
  /** Size of the image in bytes. */
  readonly size: number;
  /** Read `length` bytes at `offset` (fewer only at the end of the image). */
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Release whatever the source holds open. */
  close?(): Promise<void>;
}
