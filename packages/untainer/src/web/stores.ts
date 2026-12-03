import type { BrowserStore, ChunkStore } from '../types/chunks.ts';
import { memoryStore } from '../runtime/stores.ts';

/**
 * A chunk store in the origin private file system (OPFS): one file per key, in directories named
 * after the key's first two characters. Works on the page's thread (the asynchronous OPFS API).
 *
 * @param options - `dir`: the top directory in OPFS (default `untainer-chunks`).
 * @returns The store.
 * @throws {Error} From its methods when OPFS is not available (see `browserStore()`).
 * @example
 * const image = await loadImage('https://cdn.example/app/', { store: opfsStore() });
 */
export function opfsStore(options: { dir?: string } = {}): ChunkStore {
  const name = options.dir ?? 'untainer-chunks';
  let top: Promise<FileSystemDirectoryHandle> | undefined;
  /**
   * The directory a key lives in.
   *
   * @param key - The key.
   * @param create - Create the directories when missing.
   * @returns The directory.
   */
  async function dirOf(key: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    top ??= navigator.storage
      .getDirectory()
      .then((root) => root.getDirectoryHandle(name, { create: true }));
    return (await top).getDirectoryHandle(key.slice(0, 2), { create });
  }
  return {
    async get(key) {
      try {
        const file = await (await (await dirOf(key, false)).getFileHandle(key)).getFile();
        // a file being written exists, empty, before its data is there (Firefox): no value is
        // ever empty, so an empty file is a key not stored yet
        if (file.size === 0) return undefined;
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        return undefined;
      }
    },
    async put(key, data) {
      const handle = await (await dirOf(key, true)).getFileHandle(key, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data as Uint8Array<ArrayBuffer>);
      await writable.close();
    },
    async has(key) {
      try {
        const file = await (await (await dirOf(key, false)).getFileHandle(key)).getFile();
        return file.size > 0;
      } catch {
        return false;
      }
    },
  };
}

/**
 * A chunk store in IndexedDB: one object store, keys to bytes. For browsers without writable
 * OPFS files.
 *
 * @param options - `name`: the database (default `untainer-chunks`).
 * @returns The store.
 * @example
 * const image = await loadImage('https://cdn.example/app/', { store: indexedDbStore() });
 */
export function indexedDbStore(options: { name?: string } = {}): ChunkStore {
  let db: Promise<IDBDatabase> | undefined;
  /**
   * Open the database once.
   *
   * @returns The database.
   * @throws {DOMException} When IndexedDB refuses to open it.
   */
  function open(): Promise<IDBDatabase> {
    db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(options.name ?? 'untainer-chunks', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('chunks');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return db;
  }
  /**
   * Run one request in a transaction on the object store.
   *
   * @param mode - Read only or read and write.
   * @param run - Makes the request.
   * @returns The request's result.
   * @throws {DOMException} When the request fails.
   */
  async function request<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const store = (await open()).transaction('chunks', mode).objectStore('chunks');
    return new Promise((resolve, reject) => {
      const r = run(store);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return {
    async get(key) {
      const value = await request(
        'readonly',
        (s) => s.get(key) as IDBRequest<Uint8Array | undefined>,
      );
      return value ? new Uint8Array(value) : undefined;
    },
    async put(key, data) {
      await request('readwrite', (s) => s.put(data.slice(), key));
    },
    async has(key) {
      return (await request('readonly', (s) => s.count(key))) > 0;
    },
  };
}

/**
 * The browser's persistent store: OPFS where a test write there works (some browsers have the
 * API but refuse writes, for example in a private window), else IndexedDB, else memory. The
 * backend is chosen on first use.
 *
 * @returns The store.
 */
export function browserStore(): BrowserStore {
  let chosen: Promise<{ kind: 'opfs' | 'indexeddb' | 'memory'; store: ChunkStore }> | undefined;
  /**
   * Pick the backend once.
   *
   * @returns The backend and its store.
   */
  function choose(): Promise<{ kind: 'opfs' | 'indexeddb' | 'memory'; store: ChunkStore }> {
    chosen ??= (async () => {
      const probe = new Uint8Array([1]);
      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.storage?.getDirectory === 'function'
      ) {
        const store = opfsStore();
        try {
          await store.put('probe-write', probe);
          return { kind: 'opfs' as const, store };
        } catch {
          // OPFS is there but refuses writes: try IndexedDB
        }
      }
      if (typeof indexedDB !== 'undefined') {
        const store = indexedDbStore();
        try {
          await store.put('probe-write', probe);
          return { kind: 'indexeddb' as const, store };
        } catch {
          // no IndexedDB either: memory
        }
      }
      return { kind: 'memory' as const, store: memoryStore() };
    })();
    return chosen;
  }
  return {
    get: async (key) => (await choose()).store.get(key),
    put: async (key, data) => (await choose()).store.put(key, data),
    has: async (key) => (await choose()).store.has(key),
    backend: async () => (await choose()).kind,
  };
}
