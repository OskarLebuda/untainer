// Functional checks for 16-9p-rootfs.ts, run in the guest against the root of the container
// "pin" (an overlay over the layer, as every container sees it). Print the same lines in both
// variants, so that the outputs can be compared with diff.

/**
 * Run the checks.
 *
 * @param sh - Runs a sh script in the guest as root and returns its output.
 * @param which - The image.
 * @returns The report, one line per check.
 */
export async function checks(
  sh: (script: string) => Promise<string>,
  which: 'node' | 'postgres',
): Promise<string> {
  const root = (
    await sh(
      `for d in /run/unc/c/*; do [ "$(cat $d/start.sh 2>/dev/null | grep -c sleep)" -gt 0 ] && echo $d/root; done; true`,
    )
  ).split('\n')[0];
  const R = root || '/nonexistent';
  const paths =
    which === 'postgres'
      ? '/var/lib/postgresql /var/run/postgresql /usr/local/bin/gosu /bin/bbsuid /etc/shadow /usr/local/bin/postgres'
      : '/home/node /bin/bbsuid /etc/shadow /usr/local/bin/node /usr/local/bin/npm';
  return [
    `root: ${R}`,
    `owners and modes:\n${await sh(`cd ${R} && for p in ${paths}; do stat -c '%n %u:%g %a %F %h' .$p; done`)}`,
    `hard links (nlink > 1, by inode):\n${await sh(`cd ${R} && find . -xdev -type f -links +1 -exec stat -c '%i %h %n' {} + | sort | head -20`)}`,
    `files: ${await sh(`cd ${R} && find . -xdev | wc -l`)}`,
    `tree digest (path mode uid gid size nlink mtime type): ${await sh(
      `cd ${R} && find . -xdev ! -path ./etc/hosts ! -path ./etc/resolv.conf -exec stat -c '%n %a %u %g %s %h %Y %F' {} + | sort | md5sum`,
    )}`,
    `listing:\n${await sh(`cd ${R} && find . -xdev ! -path ./etc/hosts ! -path ./etc/resolv.conf -exec stat -c '%n %a %u %g %s %h %Y %F' {} + | sort`)}\nend of listing`,
    `xattrs on the 9p mounts: ${await sh(`grep -c 'noxattr' /proc/mounts`)} mounts with noxattr`,
    `exec and mmap: ${await sh(
      `for p in $(cat /sys/fs/cgroup/unc/*/cgroup.procs); do grep -m1 -E '\\.so|/node$|/postgres$' /proc/$p/maps 2>/dev/null; done | awk '{print $6}' | sort -u | head -5`,
    )}`,
  ].join('\n');
}
