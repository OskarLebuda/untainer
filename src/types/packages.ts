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

/**
 * What the image's own config says about its software, for what no package manager installed
 * (node in the node images, postgres in the postgres images): a version variable of its
 * environment or an OCI label, as written. Not a package: no name or license is made up for it.
 */
export interface ConfigEntry {
  /** Where it is: `env` for a variable ending in `_VERSION`, `label` for `org.opencontainers.image.*`. */
  source: 'env' | 'label';
  /** The variable (`NODE_VERSION`) or the label (`org.opencontainers.image.version`). */
  key: string;
  value: string;
}

/** `packages.json` next to an image's manifest: what is installed in it. */
export interface PackageList {
  schema: 1;
  /** The packages, by manager, then name. */
  packages: InstalledPackage[];
  /** From the image config, not a package manager: version variables and OCI labels, by key. */
  config: ConfigEntry[];
  /** How many packages state each license (an expression counts as written). */
  licenses: Record<string, number>;
}
