import type { LayerSource } from '../types/layer.ts';

/**
 * Serve a layer from bytes already in memory. Useful for tests and for images built on the fly.
 *
 * @param bytes - The whole erofs image of the layer.
 * @returns A layer source reading from `bytes` without copying.
 */
export function memoryLayer(bytes: Uint8Array): LayerSource {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, Math.min(offset + length, bytes.length)),
  };
}
