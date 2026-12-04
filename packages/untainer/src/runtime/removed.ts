import type { Image } from '../types/image.ts';
import type { LayerRef, Manifest } from '../types/manifest.ts';

/**
 * An image's `removedFiles()`: the files with content in chunks `--slim` removed, from each
 * layer's `slim/<hash>.json`, loaded once per layer and only when asked. A map that cannot be
 * loaded names no files.
 *
 * @param manifest - The image's manifest.
 * @param load - Reads `slim/<hash>.json` of a layer.
 * @returns The function.
 */
export function removedFilesOf(
  manifest: Manifest,
  load: (layer: LayerRef, hash: string) => Promise<Uint8Array>,
): NonNullable<Image['removedFiles']> {
  const maps = new Map<number, Promise<Record<string, string[]>>>();
  return async (i, chunks) => {
    const layer = manifest.layers[i];
    if (!layer?.removedFiles) return [];
    let map = maps.get(i);
    if (!map) {
      map = load(layer, layer.removedFiles)
        .then((bytes) => {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
            chunks?: Record<string, string[]>;
          };
          return parsed.chunks ?? {};
        })
        .catch(() => ({}));
      maps.set(i, map);
    }
    const files = await map;
    return [...new Set(chunks.flatMap((c) => files[String(c)] ?? []))].sort();
  };
}
