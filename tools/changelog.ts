// A release's text is its section of CHANGELOG.md, written by hand under `## Unreleased` while
// the work is done. `pnpm release` (tools/release.sh) gives that section its version and date;
// the Release workflow makes the GitHub release from it.
//   node tools/changelog.ts notes [version]    the release's text (default: package.json's
//                                              version; `unreleased` for what is not released)
//   node tools/changelog.ts stamp              `## Unreleased` becomes `## <version> (<date>)`,
//                                              with package.json's version and today's date (UTC)
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The title of the section that collects what the next release will have. */
export const UNRELEASED = 'Unreleased';

/**
 * The lines of one `## ` section, without its title and without the blank lines around them.
 *
 * @param changelog - The whole CHANGELOG.md.
 * @param title - The section's title, or its first word: `0.2.0` finds `## 0.2.0 (2026-12-18)`.
 * @returns The section's text, or undefined when there is no such section.
 */
export function section(changelog: string, title: string): string | undefined {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => l === `## ${title}` || l.startsWith(`## ${title} `));
  if (start === -1) return undefined;
  const next = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return lines
    .slice(start + 1, next === -1 ? undefined : next)
    .join('\n')
    .trim();
}

/**
 * The version released before a given one: the title of the next section down.
 *
 * @param changelog - The whole CHANGELOG.md.
 * @param version - A version that has a section.
 * @returns The version before it, or undefined for the first release.
 */
export function previous(changelog: string, version: string): string | undefined {
  const titles = changelog
    .split('\n')
    .filter((l) => l.startsWith('## '))
    .map((l) => l.slice(3).split(' ')[0]!);
  const at = titles.indexOf(version);
  return at === -1 ? undefined : titles[at + 1];
}

/**
 * Markdown with each paragraph and list item on one line. GitHub shows a line's end in a
 * release's text as a line break, so text wrapped for the file would be ragged there. Code
 * blocks, tables and headings stay as they are.
 *
 * @param markdown - Text wrapped at a column.
 * @returns The same text, unwrapped.
 */
export function unwrap(markdown: string): string {
  const out: string[] = [];
  let fenced = false;
  let joinable = false;
  for (const line of markdown.split('\n')) {
    const text = line.trim();
    const fence = text.startsWith('```');
    // what starts a block of its own, and what never takes a continuation
    const alone = fence || fenced || text === '' || /^(#|\||>)/.test(text);
    const starts = alone || /^([-*+]|\d+\.) /.test(text);
    if (joinable && !starts) out[out.length - 1] += ` ${text}`;
    else out.push(line);
    if (fence) fenced = !fenced;
    joinable = !alone;
  }
  return out.join('\n');
}

/**
 * A GitHub release's text: the version's section, then how to install it and where to read on.
 *
 * @param changelog - The whole CHANGELOG.md.
 * @param version - The version, without the `v`.
 * @param repository - The repository's URL, for the link to the commits since the last release.
 * @returns The text, in Markdown.
 * @throws {Error} When the version has no section, or an empty one.
 */
export function releaseNotes(changelog: string, version: string, repository: string): string {
  const body = section(changelog, version);
  if (!body) throw new Error(`CHANGELOG.md has no text under "## ${version}"`);
  const links = [
    `\`npm install untainer@${version}\``,
    '[Documentation](https://untainer.dev)',
    '[Limits](https://untainer.dev/reference/limits)',
  ];
  const before = previous(changelog, version);
  if (before)
    links.push(`[Commits since v${before}](${repository}/compare/v${before}...v${version})`);
  return [
    unwrap(body),
    '---',
    links.join(' · '),
    'Published from CI by trusted publishing, with npm provenance.',
    '',
  ].join('\n\n');
}

/**
 * The changelog with the unreleased section turned into a release's.
 *
 * @param changelog - The whole CHANGELOG.md.
 * @param version - The version being released.
 * @param date - Its date, as `2026-12-18`.
 * @returns The new CHANGELOG.md.
 * @throws {Error} When there is nothing unreleased, or the version already has a section.
 */
export function stamp(changelog: string, version: string, date: string): string {
  if (!section(changelog, UNRELEASED)) {
    throw new Error(`CHANGELOG.md has no text under "## ${UNRELEASED}": write the release's first`);
  }
  if (section(changelog, version) !== undefined) {
    throw new Error(`CHANGELOG.md already has a section for ${version}`);
  }
  return changelog.replace(`\n## ${UNRELEASED}\n`, `\n## ${version} (${date})\n`);
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '..');
  const file = join(root, 'CHANGELOG.md');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    version: string;
    repository: { url: string };
  };
  const repository = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
  const [command, version = pkg.version] = process.argv.slice(2);
  const changelog = readFileSync(file, 'utf8');
  try {
    if (command === 'notes' && version === UNRELEASED.toLowerCase()) {
      const body = section(changelog, UNRELEASED);
      if (!body) throw new Error(`CHANGELOG.md has no text under "## ${UNRELEASED}"`);
      console.log(body);
    } else if (command === 'notes') {
      process.stdout.write(releaseNotes(changelog, version.replace(/^v/, ''), repository));
    } else if (command === 'stamp') {
      writeFileSync(file, stamp(changelog, pkg.version, new Date().toISOString().slice(0, 10)));
      console.log(`CHANGELOG.md: ## ${pkg.version}`);
    } else {
      throw new Error('usage: node tools/changelog.ts notes [version] | stamp');
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
