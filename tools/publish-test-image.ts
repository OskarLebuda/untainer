// Put the test image `hello` into a separate repository of test images, so that tests can run an
// image straight from GitHub (`gh:owner/repo/hello#<tag>`). Images never go into this repository:
// binary chunks would stay in its history for good.
//
//   node tools/publish-test-image.ts <git remote> [path]          dry run: commit in a clone, show it
//   node tools/publish-test-image.ts <git remote> [path] --push   also push the commit and its tag
//
// The commit is tagged `hello-<first 12 of the layer digest>`, so the reference can be pinned.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { helloImageDir } from '../packages/untainer/test/support/images.ts';

const [remote, path = 'hello'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const push = process.argv.includes('--push');
if (!remote) {
  console.error('usage: node tools/publish-test-image.ts <git remote> [path] [--push]');
  process.exit(1);
}

/**
 * Run git in the clone.
 *
 * @param args - git's arguments.
 * @returns Its standard output, trimmed.
 * @throws {Error} When git fails.
 */
function git(...args: string[]): string {
  return execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' }).trim();
}

const image = await helloImageDir();
const manifest = JSON.parse(readFileSync(join(image, 'manifest.json'), 'utf8')) as {
  layers: { digest: string }[];
};
const tag = `hello-${manifest.layers[0]!.digest.slice(7, 19)}`;
const clone = mkdtempSync(join(tmpdir(), 'untainer-images-'));
try {
  execFileSync('git', ['clone', '--quiet', '--depth', '1', remote, clone]);
  rmSync(join(clone, path), { recursive: true, force: true });
  cpSync(image, join(clone, path), { recursive: true });
  writeFileSync(
    join(clone, path, 'README.md'),
    `# hello\n\nThe test image of untainer: static BusyBox serving a page on port 8080.\nLayer ${manifest.layers[0]!.digest}.\n`,
  );
  git('add', '--all', path);
  if (git('status', '--porcelain') === '') {
    console.log(`${path} is already up to date in ${remote}`);
  } else {
    git('commit', '--quiet', '-m', `add the hello test image (${tag})`);
    git('tag', tag);
    console.log(git('show', '--stat', '--oneline', 'HEAD'));
    if (push) {
      git('push', '--quiet', 'origin', 'HEAD');
      git('push', '--quiet', 'origin', tag);
      console.log(`pushed; reference: gh:<owner>/<repo>/${path}#${tag}`);
    } else {
      console.log(`dry run: nothing pushed (add --push); the tag would be ${tag}`);
    }
  }
} finally {
  rmSync(clone, { recursive: true, force: true });
}
