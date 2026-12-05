import { createReadStream } from 'node:fs';
import type { ConfigEntry, InstalledPackage, PackageList } from '../types/packages.ts';
import type { OciImageConfig } from '../types/registry.ts';
import { readTar } from './tar.ts';

const APK_DB = 'lib/apk/db/installed';
const DPKG_STATUS = 'var/lib/dpkg/status';
const DPKG_COPYRIGHT = /^usr\/share\/doc\/([^/]+)\/copyright$/;
const NPM_PACKAGE = /^usr\/local\/lib\/node_modules\/((?:@[^/]+\/)?[^/@][^/]*)\/package\.json$/;
const decoder = new TextDecoder();

/**
 * One field of a package record: `Key:value` (apk) or `Key: value` (dpkg), on a line of its own.
 *
 * @param record - The record.
 * @param key - The field's name.
 * @returns Its value, trimmed; empty when the record lacks it.
 */
function field(record: string, key: string): string {
  return new RegExp(`^${key}: *(.*)$`, 'm').exec(record)?.[1]?.trim() ?? '';
}

/**
 * A path as a layer tar names it, without `./` or a leading slash.
 *
 * @param name - The entry's name.
 * @returns The path.
 */
function clean(name: string): string {
  return name.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '');
}

/**
 * Whether a path is one of the files that list packages.
 *
 * @param path - A cleaned path.
 * @returns True for the apk and dpkg databases, dpkg's copyright files and global npm packages.
 */
function wanted(path: string): boolean {
  return (
    path === APK_DB || path === DPKG_STATUS || DPKG_COPYRIGHT.test(path) || NPM_PACKAGE.test(path)
  );
}

/**
 * What is installed in an image, from the files its package managers keep: Alpine's apk database
 * (`/lib/apk/db/installed`), Debian's dpkg status with the `License:` fields of each package's
 * copyright file, and the global npm packages (`/usr/local/lib/node_modules`). The layers are
 * read in order, so a later layer's file (or its whiteout) wins. Software installed another way
 * (a binary copied in, such as node itself in the node images) is not a package: what the image
 * config says of it (`NODE_VERSION`, OCI labels) is listed apart, in `config`.
 *
 * @param tars - The image's layer tars, bottom first.
 * @param oci - The OCI image config's `config`, if the image has one.
 * @returns The list.
 */
export async function listPackages(
  tars: readonly string[],
  oci?: OciImageConfig['config'],
): Promise<PackageList> {
  const files = new Map<string, Uint8Array>();
  for (const tar of tars) {
    // what this layer adds and hides, applied to the lower layers once it is read
    const added = new Map<string, Uint8Array>();
    const hidden: string[] = [];
    for await (const entry of readTar(createReadStream(tar), {
      data: (name) => wanted(clean(name)),
    })) {
      const path = clean(entry.name);
      const slash = path.lastIndexOf('/');
      const base = path.slice(slash + 1);
      const dir = slash < 0 ? '' : path.slice(0, slash);
      if (base === '.wh..wh..opq') hidden.push(`${dir}/`);
      else if (base.startsWith('.wh.')) hidden.push(`${dir ? `${dir}/` : ''}${base.slice(4)}`);
      else if (entry.type === 'file' && wanted(path)) added.set(path, entry.data);
    }
    for (const key of files.keys()) {
      const gone = hidden.some((h) =>
        h.endsWith('/') ? key.startsWith(h) : key === h || key.startsWith(`${h}/`),
      );
      if (gone) files.delete(key);
    }
    for (const [key, data] of added) files.set(key, data);
  }
  const packages = [
    ...apkPackages(files.get(APK_DB)),
    ...dpkgPackages(files.get(DPKG_STATUS), files),
    ...npmPackages(files),
  ].sort((a, b) => a.manager.localeCompare(b.manager) || a.name.localeCompare(b.name));
  const licenses: Record<string, number> = {};
  for (const p of packages) {
    const license = p.license || '(none stated)';
    licenses[license] = (licenses[license] ?? 0) + 1;
  }
  return { schema: 1, packages, config: configEntries(oci), licenses };
}

/**
 * Order config entries by key.
 *
 * @param a - One.
 * @param b - The other.
 * @returns As `localeCompare()`.
 */
function byKey(a: ConfigEntry, b: ConfigEntry): number {
  return a.key.localeCompare(b.key);
}

/**
 * The version variables (`*_VERSION`) of an image's environment and its OCI labels
 * (`org.opencontainers.image.*`), as written, variables first, each by key.
 *
 * @param oci - The OCI image config's `config`, if the image has one.
 * @returns The entries.
 */
function configEntries(oci: OciImageConfig['config']): ConfigEntry[] {
  const env: ConfigEntry[] = (oci?.Env ?? []).flatMap((entry) => {
    const at = entry.indexOf('=');
    const key = entry.slice(0, at);
    return at > 0 && key.endsWith('_VERSION')
      ? [{ source: 'env' as const, key, value: entry.slice(at + 1) }]
      : [];
  });
  const labels: ConfigEntry[] = Object.entries(oci?.Labels ?? {})
    .filter(([key]) => key.startsWith('org.opencontainers.image.'))
    .map(([key, value]) => ({ source: 'label' as const, key, value }));
  return [...env.sort(byKey), ...labels.sort(byKey)];
}

/**
 * The packages in Alpine's apk database: one record per package, `X:value` lines, records
 * apart by a blank line.
 *
 * @param data - The database, if the image has one.
 * @returns The packages.
 */
function apkPackages(data: Uint8Array | undefined): InstalledPackage[] {
  if (!data) return [];
  return decoder
    .decode(data)
    .split(/\n\n+/)
    .map((record) => ({
      manager: 'apk' as const,
      name: field(record, 'P'),
      version: field(record, 'V'),
      license: field(record, 'L'),
    }))
    .filter((p) => p.name);
}

/**
 * The installed packages in dpkg's status file, with the licenses their copyright files name.
 *
 * @param data - The status file, if the image has one.
 * @param files - The copyright files, by path.
 * @returns The packages.
 */
function dpkgPackages(
  data: Uint8Array | undefined,
  files: ReadonlyMap<string, Uint8Array>,
): InstalledPackage[] {
  if (!data) return [];
  return decoder
    .decode(data)
    .split(/\n\n+/)
    .filter((record) => /\binstalled$/.test(field(record, 'Status')))
    .map((record) => {
      const name = field(record, 'Package');
      const copyright = files.get(`usr/share/doc/${name}/copyright`);
      const stated = copyright
        ? [...decoder.decode(copyright).matchAll(/^License: *(\S.*)$/gm)].map((m) => m[1]!.trim())
        : [];
      return {
        manager: 'dpkg' as const,
        name,
        version: field(record, 'Version'),
        license: [...new Set(stated)].join(' AND '),
      };
    })
    .filter((p) => p.name);
}

/**
 * The global npm packages: each `package.json` right under `/usr/local/lib/node_modules`.
 *
 * @param files - The files read, by path.
 * @returns The packages.
 */
function npmPackages(files: ReadonlyMap<string, Uint8Array>): InstalledPackage[] {
  const out: InstalledPackage[] = [];
  for (const [path, data] of files) {
    if (!NPM_PACKAGE.test(path)) continue;
    try {
      const pkg = JSON.parse(decoder.decode(data)) as {
        name?: string;
        version?: string;
        license?: string | { type?: string };
      };
      const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? '');
      out.push({ manager: 'npm', name: pkg.name ?? '', version: pkg.version ?? '', license });
    } catch {
      // not JSON: not a package we can read
    }
  }
  return out;
}
