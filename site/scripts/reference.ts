// Write the site's reference pages from the code: the CLI's help (src/cli/usage.ts) and the SDK's
// JSDoc (the exported functions, classes and option types). The pages are not edited by hand.
//   node site/scripts/reference.ts           write site/4.reference/2.cli.md, 3.sdk.md, 4.format.md
//   node site/scripts/reference.ts --check   fail when they differ from what the code says
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import * as usage from '../../packages/untainer/src/cli/usage.ts';
import type { Help } from '../../packages/untainer/src/types/cli.ts';

const root = join(import.meta.dirname, '../..');
const src = join(root, 'packages/untainer/src');
const out = join(root, 'site/4.reference');

/** The SDK's pages: what each entry exports that a user calls or passes, in reading order. */
const SDK: Array<{
  title: string;
  intro: string;
  items: Array<[kind: string, file: string, name: string]>;
}> = [
  {
    title: 'Runtime',
    intro: "`import { createRuntime } from 'untainer'` (Node and browsers).",
    items: [
      ['function', 'node.ts', 'createRuntime'],
      ['interface', 'types/runtime.ts', 'RuntimeOptions'],
      ['class', 'runtime/runtime.ts', 'Runtime'],
      ['interface', 'types/runtime.ts', 'RunOptions'],
      ['interface', 'types/runtime.ts', 'ServiceOptions'],
    ],
  },
  {
    title: 'Containers',
    intro: '`rt.run()` returns a `Container`.',
    items: [
      ['class', 'runtime/container.ts', 'Container'],
      ['interface', 'types/container.ts', 'ExitStatus'],
      ['interface', 'types/container.ts', 'ExecOptions'],
      ['interface', 'types/container.ts', 'GuestCallOptions'],
      ['interface', 'types/container.ts', 'Process'],
      ['function', 'node.ts', 'publishPort'],
      ['interface', 'types/container.ts', 'PublishOptions'],
      ['interface', 'types/container.ts', 'PublishedPort'],
    ],
  },
  {
    title: 'Volumes',
    intro: 'For `RunOptions.volumes`.',
    items: [
      ['function', 'runtime/volumes.ts', 'tmpfsVolume'],
      ['function', 'runtime/volumes.ts', 'memoryVolume'],
      ['function', 'runtime/volumes.ts', 'diskVolume'],
      ['function', 'node.ts', 'hostVolume'],
    ],
  },
  {
    title: 'Network',
    intro: 'For `RuntimeOptions.net` (Node). Without it the guest has no network.',
    items: [
      ['function', 'node.ts', 'directBackend'],
      ['function', 'node.ts', 'policyBackend'],
      ['interface', 'types/net.ts', 'NetPolicyOptions'],
      ['interface', 'types/net.ts', 'BlockedConnection'],
    ],
  },
  {
    title: 'Images',
    intro: 'Loading images, where their chunks are kept, and references.',
    items: [
      ['function', 'node.ts', 'loadImage'],
      ['interface', 'types/chunks.ts', 'LoadImageOptions'],
      ['interface', 'types/chunks.ts', 'ChunkStore'],
      ['function', 'runtime/stores.ts', 'memoryStore'],
      ['function', 'node.ts', 'dirStore'],
      ['function', 'web/stores.ts', 'browserStore'],
      ['interface', 'types/resolver.ts', 'ImageResolver'],
      ['interface', 'types/resolver.ts', 'ResolvedReference'],
    ],
  },
  {
    title: 'Building images',
    intro: "`import { build } from 'untainer/build'` (Node).",
    items: [
      ['function', 'build/build.ts', 'build'],
      ['interface', 'types/build.ts', 'BuildOptions'],
      ['interface', 'types/build.ts', 'BuildResult'],
    ],
  },
  {
    title: 'Plugins',
    intro: "`import { definePlugin } from 'untainer/kit'`.",
    items: [
      ['function', 'kit.ts', 'definePlugin'],
      ['interface', 'types/plugin.ts', 'UntainerPlugin'],
      ['interface', 'types/plugin.ts', 'BuildHooks'],
      ['interface', 'types/plugin.ts', 'RuntimeHooks'],
    ],
  },
  {
    title: 'Errors',
    intro: 'Every error untainer throws on purpose is an `UntainerError` with a `code`.',
    items: [['type', 'types/errors.ts', 'UntainerErrorCode']],
  },
];

/** A JSDoc comment, split into its parts. */
interface Doc {
  text: string;
  params: Array<[string, string]>;
  returns: string;
  throws: string[];
  examples: string[];
}

/**
 * Split a JSDoc comment (`/** ... *\/`) into its description and tags.
 *
 * @param comment - The comment, with its delimiters.
 * @returns Its parts, the lines joined back into paragraphs.
 */
function parseDoc(comment: string): Doc {
  const lines = comment
    .replace(/^\/\*\*\s?/, '')
    .replace(/\s*\*\/$/, '')
    .split('\n')
    .map((l) => l.replace(/^\s*\* ?/, ''));
  const doc: Doc = { text: '', params: [], returns: '', throws: [], examples: [] };
  let current: { tag: string; lines: string[] } = { tag: 'text', lines: [] };
  const parts: Array<{ tag: string; lines: string[] }> = [current];
  for (const line of lines) {
    const m = /^@(\w+)\s?(.*)$/.exec(line);
    if (m) {
      current = { tag: m[1]!, lines: [m[2]!] };
      parts.push(current);
    } else current.lines.push(line);
  }
  for (const part of parts) {
    const body = part.tag === 'example' ? part.lines.join('\n').trim() : join_(part.lines);
    if (part.tag === 'text') doc.text = body;
    else if (part.tag === 'param') {
      const m = /^(\S+)\s+-\s+([\s\S]*)$/.exec(body);
      if (m) doc.params.push([m[1]!, m[2]!]);
    } else if (part.tag === 'returns') doc.returns = body;
    else if (part.tag === 'throws') doc.throws.push(body.replace(/^\{[^}]*\}\s*/, ''));
    else if (part.tag === 'example') doc.examples.push(body);
  }
  return doc;
}

/**
 * Join comment lines into paragraphs: lines of one paragraph with spaces, paragraphs with a blank
 * line; list items stay on lines of their own.
 *
 * @param lines - The lines.
 * @returns The text.
 */
function join_(lines: string[]): string {
  const out: string[] = [];
  for (const line of lines.map((l) => l.trim())) {
    const last = out.length - 1;
    if (!line) out.push('');
    else if (last >= 0 && out[last] !== '' && !/^[-*] /.test(line)) out[last] += ` ${line}`;
    else out.push(line);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The declaration that follows a comment, up to its body: from `export`, `async` or the name on,
 * to the `{` (or `;`) that ends the signature at depth 0.
 *
 * @param text - The source after the comment.
 * @returns The signature, on one line.
 */
function signature(text: string): string {
  let depth = 0;
  let i = 0;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(' || c === '<' || c === '[') depth++;
    else if (c === ')' || c === ']' || (c === '>' && text[i - 1] !== '=')) depth--;
    else if (depth === 0 && (c === '{' || c === ';')) {
      // `{` of an object type in a return type is at depth 0 too: a body starts on a line end
      if (c === ';' || /\{\s*$/.test(text.slice(i, text.indexOf('\n', i) + 1))) break;
    }
  }
  return text
    .slice(0, i)
    .replace(/\s+/g, ' ')
    .replace(/^export (default )?(declare )?/, '')
    .replace(/\(\s/g, '(')
    .replace(/,\s\)/g, ')')
    .trim();
}

/**
 * Find a declaration and the comment right before it.
 *
 * @param code - The source file.
 * @param pattern - What the declaration starts with.
 * @returns The comment and the source from the declaration on.
 * @throws {Error} When the declaration or its comment is missing.
 */
function find(code: string, pattern: RegExp): { doc: string; rest: string } {
  const m = pattern.exec(code);
  if (!m) throw new Error(`reference: ${pattern} not found`);
  const before = code.slice(0, m.index).trimEnd();
  if (!before.endsWith('*/')) throw new Error(`reference: ${pattern} has no comment`);
  return { doc: before.slice(before.lastIndexOf('/**')), rest: code.slice(m.index) };
}

/**
 * The markdown of a documented function or method.
 *
 * @param heading - Its heading.
 * @param doc - Its comment.
 * @param sig - Its signature.
 * @returns The section.
 */
function functionSection(heading: string, doc: Doc, sig: string): string {
  const lines = [heading, '', '```ts', sig, '```', '', doc.text];
  if (doc.params.length) {
    lines.push('', '| Parameter | |', '| --- | --- |');
    for (const [name, text] of doc.params) lines.push(`| \`${name}\` | ${cell(text)} |`);
  }
  if (doc.returns) lines.push('', `**Returns** ${doc.returns}`);
  for (const t of doc.throws) lines.push('', `**Throws** ${t}`);
  for (const e of doc.examples) lines.push('', '```ts', e, '```');
  return lines.join('\n');
}

/**
 * Text for a table cell: one line, pipes escaped.
 *
 * @param text - The text.
 * @returns It, fit for a cell.
 */
function cell(text: string): string {
  return text.replace(/\n+/g, ' ').replace(/\|/g, '\\|');
}

/**
 * The markdown of an interface: its comment, then a table of its fields.
 *
 * @param code - The source file.
 * @param name - The interface.
 * @returns The section.
 */
function interfaceSection(code: string, name: string): string {
  const { doc, rest } = find(code, new RegExp(`^export interface ${name}\\b[^{]*\\{`, 'm'));
  const body = rest.slice(rest.indexOf('{') + 1, rest.search(/\n\}/));
  const fields: Array<[string, string, string]> = [];
  const re = /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*)?^ {2}(readonly )?(\w+)(\??)(\(|: )([^\n]*)/gm;
  for (const m of body.matchAll(re)) {
    const type = m[5] === '(' ? `(${m[6]!.replace(/[;{]\s*$/, '')}` : m[6]!.replace(/;$/, '');
    fields.push([`${m[3]}${m[4]}`, type.trim(), m[1] ? parseDoc(m[1].trim()).text : '']);
  }
  const lines = [`### ${name}`, '', parseDoc(doc).text];
  if (fields.length) {
    lines.push('', '| Field | Type | |', '| --- | --- | --- |');
    for (const [field, type, text] of fields) {
      lines.push(`| \`${field}\` | \`${cell(type)}\` | ${cell(text)} |`);
    }
  }
  return lines.join('\n');
}

/**
 * The markdown of a class: its comment, then each public member with a comment.
 *
 * @param code - The source file.
 * @param name - The class.
 * @returns The section.
 */
function classSection(code: string, name: string): string {
  const { doc, rest } = find(code, new RegExp(`^export class ${name}\\b`, 'm'));
  const body = rest.slice(rest.indexOf('{') + 1, rest.search(/\n\}/));
  const lines = [`### ${name}`, '', parseDoc(doc).text];
  // public methods and getters, and readonly fields: never a #private member or a static one
  const re =
    /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/)\s*\n {2}(?:readonly (\w+)\s*[:;]|(?:async )?(?:get )?(\w+)\s*[(<])/g;
  for (const m of body.matchAll(re)) {
    const memberName = m[2] ?? m[3]!;
    if (memberName === 'constructor' || memberName === 'static') continue;
    const memberDoc = parseDoc(m[1]!);
    if (/^Internal\b|Internal:/.test(memberDoc.text)) continue;
    const from = (m.index ?? 0) + m[0].lastIndexOf('\n') + 3;
    const sig = signature(body.slice(from));
    lines.push('', functionSection(`#### ${name.toLowerCase()}.${memberName}`, memberDoc, sig));
  }
  return lines.join('\n');
}

/**
 * The SDK page.
 *
 * @returns Its markdown.
 */
function sdkPage(): string {
  const parts = [
    '---',
    'description: "The untainer SDK: createRuntime, containers, volumes, images, building, plugins and errors, from the code\'s documentation."',
    '---',
    '',
    '# SDK',
    '',
    '::note',
    "Written by `node site/scripts/reference.ts` from the code's documentation; do not edit it by",
    'hand.',
    '::',
  ];
  for (const section of SDK) {
    parts.push('', `## ${section.title}`, '', section.intro);
    for (const [kind, file, name] of section.items) {
      const code = readFileSync(join(src, file), 'utf8');
      if (kind === 'function') {
        const { doc, rest } = find(code, new RegExp(`^export (async )?function ${name}\\b`, 'm'));
        parts.push('', functionSection(`### ${name}`, parseDoc(doc), signature(rest)));
      } else if (kind === 'interface') parts.push('', interfaceSection(code, name));
      else if (kind === 'class') parts.push('', classSection(code, name));
      else {
        const { doc, rest } = find(code, new RegExp(`^export type ${name}\\b`, 'm'));
        const codes = [...rest.slice(0, rest.indexOf(';')).matchAll(/'(\w+)'/g)].map((m) => m[1]);
        const meaning = new Map(
          [...parseDoc(doc).text.matchAll(/^- `(\w+)`: (.*)$/gm)].map((m) => [m[1]!, m[2]!]),
        );
        parts.push('', `### ${name}`, '', '| Code | Meaning |', '| --- | --- |');
        for (const c of codes) parts.push(`| \`${c}\` | ${cell(meaning.get(c!) ?? '')} |`);
      }
    }
  }
  return `${parts.join('\n')}\n`;
}

/**
 * Text without the colours the CLI's help may carry.
 *
 * @param s - The text.
 * @returns It, plain.
 */
function plain(s: string): string {
  return stripVTControlCharacters(s);
}

/**
 * One command's help as markdown.
 *
 * @param name - The command, empty for `untainer` itself.
 * @param help - Its help.
 * @returns The section.
 */
function commandSection(name: string, help: Help): string {
  const lines = [
    `## ${name ? `untainer ${name}` : 'untainer'}`,
    '',
    plain(help.title),
    '',
    '```sh',
    plain(help.usage),
    '```',
  ];
  if (help.description?.length) lines.push('', join_(help.description.map(plain)));
  for (const [heading, rows] of [
    ['Arguments', help.arguments],
    ['Commands', help.commands],
    ['Options', help.options],
  ] as const) {
    if (!rows?.length) continue;
    lines.push('', `| ${heading.slice(0, -1)} | |`, '| --- | --- |');
    for (const [a, b] of rows) lines.push(`| \`${cell(plain(a))}\` | ${cell(plain(b))} |`);
  }
  if (help.examples?.length) lines.push('', '```sh', ...help.examples.map(plain), '```');
  if (help.notes?.length) lines.push('', ...help.notes.map(plain));
  return lines.join('\n');
}

/**
 * The CLI page: `untainer --help`, then each command's help in the order it lists them.
 *
 * @returns Its markdown.
 */
function cliPage(): string {
  const helps = usage as unknown as Record<string, Help>;
  const parts = [
    '---',
    'description: "Every untainer command and option, written from the CLI\'s own help."',
    '---',
    '',
    '# CLI',
    '',
    '::note',
    "Written by `node site/scripts/reference.ts` from the CLI's own help (`untainer <command>",
    '--help`); do not edit it by hand.',
    '::',
    '',
    commandSection('', usage.HELP),
  ];
  for (const [command] of usage.HELP.commands ?? []) {
    const help = helps[`${command.toUpperCase()}_HELP`];
    if (help) parts.push('', commandSection(command, help));
  }
  return `${parts.join('\n')}\n`;
}

/**
 * The image format page: docs/format.md as it is, under a note.
 *
 * @returns Its markdown.
 */
function formatPage(): string {
  const text = readFileSync(join(root, 'docs/format.md'), 'utf8');
  const [title, ...rest] = text.split('\n');
  return [
    '---',
    'description: "The micro-image format: manifest.json, layer indexes, chunks, boot bundles, profile.json and packages.json."',
    '---',
    '',
    title,
    '',
    '::note',
    'Copied by `node site/scripts/reference.ts` from `docs/format.md`; do not edit it here.',
    '::',
    ...rest,
  ].join('\n');
}

const pages: Array<[string, string]> = [
  [join(out, '2.cli.md'), cliPage()],
  [join(out, '3.sdk.md'), sdkPage()],
  [join(out, '4.format.md'), formatPage()],
];
if (process.argv.includes('--check')) {
  const stale = pages.filter(([path, text]) => {
    try {
      return readFileSync(path, 'utf8') !== text;
    } catch {
      return true;
    }
  });
  if (stale.length) {
    console.error(`stale: ${stale.map(([p]) => p).join(', ')}; run node site/scripts/reference.ts`);
    process.exit(1);
  }
} else {
  for (const [path, text] of pages) writeFileSync(path, text);
}
