// The release's text from CHANGELOG.md (tools/changelog.ts): what `pnpm release` stamps and what
// the Release workflow puts on GitHub.
import { expect, test } from 'vite-plus/test';
import { previous, releaseNotes, section, stamp, unwrap } from '../tools/changelog.ts';

const REPO = 'https://github.com/owner/repo';
const CHANGELOG = `# Changelog

## Unreleased

- **Build:** a thing that is new, described over
  two lines.

## 0.2.0 (2026-12-18)

A release in one sentence.

- **Browser:** \`publishUrl()\` gives a port
  a URL.

### Known issues

- One.

## 0.1.0 (2026-12-06)

- The first.
`;

test('a section is found by its version, without its title, up to the next one', () => {
  expect(section(CHANGELOG, '0.1.0')).toBe('- The first.');
  expect(section(CHANGELOG, '0.2.0')).toMatch(/^A release in one sentence\.[^]*- One\.$/);
  expect(section(CHANGELOG, 'Unreleased')).toContain('a thing that is new');
  // a version is not found by a longer one's start
  expect(section(CHANGELOG, '0.2')).toBeUndefined();
  expect(section(CHANGELOG, '0.3.0')).toBeUndefined();
});

test('the version before is the next section down', () => {
  expect(previous(CHANGELOG, '0.2.0')).toBe('0.1.0');
  expect(previous(CHANGELOG, '0.1.0')).toBeUndefined();
});

test('unwrap joins a wrapped paragraph and list item, and leaves code, tables and headings', () => {
  const text = [
    'A paragraph over',
    'two lines.',
    '',
    '- an item over',
    '  two lines',
    '- another',
    '',
    '### A heading',
    'text after it',
    '',
    '```sh',
    'one',
    'two',
    '```',
    '',
    '| a | b |',
    '| - | - |',
    '| 1 | 2 |',
  ].join('\n');
  expect(unwrap(text)).toBe(
    [
      'A paragraph over two lines.',
      '',
      '- an item over two lines',
      '- another',
      '',
      '### A heading',
      'text after it',
      '',
      '```sh',
      'one',
      'two',
      '```',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
    ].join('\n'),
  );
});

test('the notes are the section, unwrapped, with the install line and the commits since the last', () => {
  const notes = releaseNotes(CHANGELOG, '0.2.0', REPO);
  expect(notes).toContain('- **Browser:** `publishUrl()` gives a port a URL.\n');
  expect(notes).toContain('### Known issues\n\n- One.\n\n---\n\n`npm install untainer@0.2.0`');
  expect(notes).toContain(`[Commits since v0.1.0](${REPO}/compare/v0.1.0...v0.2.0)`);
  expect(notes).not.toContain('The first.');
  // the first release has nothing to compare with
  expect(releaseNotes(CHANGELOG, '0.1.0', REPO)).not.toContain('compare');
  expect(() => releaseNotes(CHANGELOG, '0.3.0', REPO)).toThrow('no text under "## 0.3.0"');
});

test('stamp gives the unreleased section its version and date, once', () => {
  const stamped = stamp(CHANGELOG, '0.3.0', '2027-01-02');
  expect(stamped).toContain('\n## 0.3.0 (2027-01-02)\n\n- **Build:** a thing that is new');
  expect(stamped).not.toContain('Unreleased');
  expect(previous(stamped, '0.3.0')).toBe('0.2.0');
  expect(() => stamp(stamped, '0.3.1', '2027-01-03')).toThrow('no text under "## Unreleased"');
  expect(() => stamp(CHANGELOG, '0.2.0', '2027-01-02')).toThrow('already has a section');
  // a title with nothing under it is not a release
  expect(() => stamp('# Changelog\n\n## Unreleased\n\n## 0.1.0\n\n- x\n', '0.2.0', 'd')).toThrow(
    'no text under',
  );
});
