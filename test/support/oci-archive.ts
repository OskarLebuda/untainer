// OCI layout archives for the tests, laid out as `docker save` of Docker 29 lays them out: a
// nested index with the image's name, then the platforms.
import type { TarEntryInput } from '../../src/types/tar.ts';
import type { FakeImage } from './types.ts';

/**
 * A string as bytes.
 *
 * @param s - The string.
 * @returns Its UTF-8 bytes.
 */
function text(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/**
 * The entries of an OCI layout archive for images.
 *
 * @param images - Each image, with the name its index entry carries; `flat` lists its
 *   manifests in index.json themselves, without platforms, as a single image saved by buildx.
 * @param damage - A blob to flip a byte of, by digest.
 * @returns The archive's entries.
 */
export function layout(
  images: Array<{ image: FakeImage; name?: string; flat?: boolean }>,
  damage?: string,
): TarEntryInput[] {
  const entries: TarEntryInput[] = [
    { name: 'oci-layout', data: text('{"imageLayoutVersion":"1.0.0"}') },
  ];
  const manifests: unknown[] = [];
  for (const { image, name, flat } of images) {
    const index = image.blobs.get(image.indexDigest)!;
    if (flat) {
      const inner = JSON.parse(new TextDecoder().decode(index.bytes)) as {
        manifests: Array<{ mediaType: string; digest: string; size: number }>;
      };
      manifests.push(
        ...inner.manifests.map(({ mediaType, digest, size }) => ({ mediaType, digest, size })),
      );
    } else {
      manifests.push({
        mediaType: index.type,
        digest: image.indexDigest,
        size: index.bytes.length,
        ...(name ? { annotations: { 'io.containerd.image.name': name } } : {}),
      });
    }
    for (const [digest, blob] of image.blobs) {
      const data = Uint8Array.from(blob.bytes);
      if (digest === damage) data[data.length - 1]! ^= 1;
      entries.push({ name: `blobs/sha256/${digest.slice(7)}`, data });
    }
  }
  entries.push({
    name: 'index.json',
    data: text(JSON.stringify({ schemaVersion: 2, manifests })),
  });
  return entries;
}
