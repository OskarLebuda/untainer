/** A package installed in an image, as its package manager records it. */
export interface InstalledPackage {
  /** Who installed it: Alpine's apk, Debian's dpkg, or npm (global packages). */
  manager: 'apk' | 'dpkg' | 'npm';
  name: string;
  version: string;
  /**
   * The license as the package states it: apk's `L:` field (an SPDX expression), npm's
   * `license`, or for dpkg the `License:` fields of its copyright file, joined with ` AND `.
   * Empty when it states none.
   */
  license: string;
}

/** `packages.json` next to an image's manifest: what is installed in it. */
export interface PackageList {
  schema: 1;
  /** The packages, by manager, then name. */
  packages: InstalledPackage[];
  /** How many packages state each license (an expression counts as written). */
  licenses: Record<string, number>;
}
