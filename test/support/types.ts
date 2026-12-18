import type { VmSocket } from '../../src/types/vm.ts';
import type { TarEntryType } from '../../src/types/tar.ts';

/** One path of a flattened image, as the layers describe it. */
export interface TreeEntry {
  type: Exclude<TarEntryType, 'hardlink'>;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  /** Size and md5 of a regular file's content; null otherwise. */
  size: number | null;
  md5: string | null;
  /** Target of a symlink; null otherwise. */
  link: string | null;
  /** `major:minor` of a device; null otherwise. */
  dev: string | null;
  /** Extended attributes, values as hex. */
  xattrs: Record<string, string>;
}

/** The image the layers describe, once applied in order. */
export interface FlatTree {
  /** Absolute paths (`/` for the root) to their entries. */
  tree: Map<string, TreeEntry>;
  /** Paths of regular files that share an inode, each group sorted, groups sorted. */
  hardlinkGroups: string[][];
}

/** How to build a fake image for the fake registry. */
export interface FakeImageOptions {
  layers: import('../../src/types/tar.ts').TarEntryInput[][];
  /** `none`: the layers as plain tars, as docker save writes them from its classic image store. */
  compression?: 'gzip' | 'zstd' | 'none';
  /** `os/architecture[/variant]` of each manifest in the index. Default linux/arm64 only. */
  platforms?: string[];
  /** The OCI config's `config` object. */
  config?: Record<string, unknown>;
  /** Write wrong `diff_ids` into the config. */
  badDiffId?: boolean;
}

/** A fake image: every blob by digest, plus what tests check against. */
export interface FakeImage {
  blobs: Map<string, { bytes: Uint8Array; type: string }>;
  indexDigest: string;
  layers: Array<{ mediaType: string; digest: string; size: number }>;
  diffIds: string[];
  /** The uncompressed layer tars. */
  tars: Uint8Array[];
}

/** What the fake registry saw, and switches that change how it answers. */
export interface FakeRegistryState {
  /** `127.0.0.1:<port>`. */
  host: string;
  /** Every request as `METHOD /path [range]`. */
  requests: string[];
  /** The Authorization header of each token request. */
  tokenAuthorizations: string[];
  /** Answer every registry request with 429. */
  rateLimited: boolean;
  /** Flip a bit in every blob served. */
  corruptBlobs: boolean;
}

/** The static server of the browser tests. */
export interface TestServer {
  /** Its origin, such as `http://127.0.0.1:1234`. */
  origin: string;
  /** Paths requested under `/image/` and `/warm/`, since the last `reset()`. */
  imageRequests: string[];
  /**
   * Forget the requests so far, and set which chunk to serve damaged.
   *
   * @param damaged - A chunk hash to serve with one byte changed (boot bundle parts then answer
   *   404, so the chunk comes from its own file), or undefined.
   * @returns Nothing.
   */
  reset(damaged?: string): void;
  /**
   * Stop the server.
   *
   * @returns A promise that settles once it stopped.
   */
  close(): Promise<void>;
}

/** What the browser page answers for a start of the hello image. */
export interface HelloResult {
  text?: string;
  error?: string;
  code?: string;
}

/** A fake connection (`fakeSocket()`), with what was written to it and whether it was closed. */
export interface FakeSocket {
  socket: VmSocket;
  state: { sent: string; closed: boolean };
}

/** The servers of `serveOutside()`: what a container in a browser reaches through wisp. */
export interface Outside {
  /** The wisp server's WebSocket URL. */
  wisp: string;
  /** The port of the HTTP server the wisp server knows as `outside.test`. */
  port: number;
  /**
   * Stop both servers.
   *
   * @returns A promise that settles once they are closed.
   */
  close(): Promise<void>;
}
