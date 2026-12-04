import type { Builder } from '../../src/build/builder.ts';
import type { FlatTree, TreeEntry } from './types.ts';

const KINDS: Record<string, TreeEntry['type']> = {
  directory: 'dir',
  'regular file': 'file',
  'regular empty file': 'file',
  'symbolic link': 'symlink',
  'character special file': 'char',
  'block special file': 'block',
  fifo: 'fifo',
};

const TOOL =
  '/run/unc/toolbox/lib/ld-musl-aarch64.so.1 --library-path /run/unc/toolbox/lib:/run/unc/toolbox/usr/lib';

/**
 * Mount an erofs image file from the host in the builder VM and describe every entry in it, in
 * the same shape as `flattenLayers()`: type, mode, owner, mtime, size and md5, symlink target,
 * device numbers, all xattrs, and hard-link groups by inode.
 *
 * With a base, the image is laid over it with overlayfs, as the runtime does, and the merged tree
 * is described.
 *
 * @param builder - A running builder VM (it has `getfattr` in its toolbox).
 * @param image - Path of the image on the host.
 * @param base - Path of a base image the image goes over.
 * @returns The tree the image holds, and every `trusted.overlay.*` attribute found in it.
 * @throws {Error} When the image cannot be mounted or listed.
 */
export async function inspectImage(
  builder: Builder,
  image: string,
  base?: string,
): Promise<FlatTree & { overlayXattrs: string[] }> {
  const unmount = await builder.mountHostFile('/run/unc/inspect', 'image.erofs', image);
  const unmountBase = base
    ? await builder.mountHostFile('/run/unc/inspect-base', 'image.erofs', base)
    : undefined;
  try {
    await builder.sh(
      base
        ? `/bin/mkdir -p /r /ri /rb && /bin/mount -t erofs -o ro,loop /run/unc/inspect/image.erofs /ri && /bin/mount -t erofs -o ro,loop /run/unc/inspect-base/image.erofs /rb && /bin/mount -t overlay overlay -o lowerdir=/ri:/rb /r`
        : '/bin/mkdir -p /r && /bin/mount -t erofs -o ro,loop /run/unc/inspect/image.erofs /r',
    );
    const listing = await builder.sh(`cd /r && /bin/find . | while IFS= read -r f; do
  t=$(/bin/stat -c %F "$f"); s=$(/bin/stat -c '%a %u %g %Y %s %i %h %t %T' "$f")
  case "$t" in
    "regular file"|"regular empty file") x=$(/bin/md5sum < "$f" | /bin/cut -c1-32) ;;
    "symbolic link") x=$(/bin/readlink "$f") ;;
    *) x=- ;;
  esac
  printf '%s\\t%s\\t%s\\t%s\\n' "$f" "$t" "$s" "$x"
done`);
    const dump = await builder.sh(
      `${TOOL} /run/unc/toolbox/usr/bin/getfattr -R -h -d -m - -e hex --absolute-names /r 2> /dev/null || true`,
    );
    await builder.sh(base ? '/bin/umount /r /ri /rb' : '/bin/umount /r');
    return parse(listing, dump);
  } finally {
    await unmount();
    await unmountBase?.();
  }
}

/**
 * Turn the guest's listing and getfattr dump into a tree.
 *
 * @param listing - One line per entry: path, type, stat fields, md5 or link target.
 * @param dump - `getfattr -d -e hex` output for the whole tree.
 * @returns The tree, its hard-link groups and any `trusted.overlay.*` attributes.
 */
function parse(listing: string, dump: string): FlatTree & { overlayXattrs: string[] } {
  const xattrs = new Map<string, Record<string, string>>();
  let current = '';
  for (const line of dump.split('\n')) {
    if (line.startsWith('# file: ')) current = line.slice(8).replace(/^\/r/, '') || '/';
    else if (line.includes('=') && current) {
      const at = line.indexOf('=');
      xattrs.set(current, { ...xattrs.get(current), [line.slice(0, at)]: line.slice(at + 3) });
    }
  }
  const tree = new Map<string, TreeEntry>();
  const inodes = new Map<string, string[]>();
  for (const line of listing.trim().split('\n')) {
    const [rel = '', typeName = '', stat = '', extra = ''] = line.split('\t');
    const [mode, uid, gid, mtime, size, ino, nlink, major, minor] = stat.split(' ');
    const path = rel === '.' ? '/' : rel.slice(1);
    const type = KINDS[typeName] ?? (typeName as TreeEntry['type']);
    tree.set(path, {
      type,
      mode: Number.parseInt(mode!, 8),
      uid: Number(uid),
      gid: Number(gid),
      mtime: Number(mtime),
      size: type === 'file' ? Number(size) : null,
      md5: type === 'file' ? extra : null,
      link: type === 'symlink' ? extra : null,
      dev:
        type === 'char' || type === 'block'
          ? `${Number.parseInt(major!, 16)}:${Number.parseInt(minor!, 16)}`
          : null,
      xattrs: xattrs.get(path) ?? {},
    });
    if (type === 'file' && Number(nlink) > 1) inodes.set(ino!, [...(inodes.get(ino!) ?? []), path]);
  }
  const overlayXattrs = [...xattrs].flatMap(([p, x]) =>
    Object.keys(x)
      .filter((k) => k.startsWith('trusted.overlay.'))
      .map((k) => `${p} ${k}`),
  );
  const hardlinkGroups = [...inodes.values()]
    .map((g) => g.sort())
    .sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  return {
    tree: new Map([...tree].sort(([a], [b]) => (a < b ? -1 : 1))),
    hardlinkGroups,
    overlayXattrs,
  };
}
