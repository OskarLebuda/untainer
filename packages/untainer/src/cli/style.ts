import { styleText } from 'node:util';
import type { Help } from '../types/cli.ts';

/**
 * Colour text for the terminal. Colour is dropped when the output is not a terminal or
 * NO_COLOR is set, so pipes and logs get plain text.
 *
 * @param format - One `util.styleText` format or several.
 * @param text - The text.
 * @param stream - Where the text goes; decides whether colour is on.
 * @returns The styled text.
 */
export function paint(
  format: Parameters<typeof styleText>[0],
  text: string,
  stream: NodeJS.WriteStream = process.stdout,
): string {
  return styleText(format, text, { stream });
}

/**
 * Lay out a command's help: a coloured title, the usage line in bold, then sections with
 * coloured headings and two left-aligned columns.
 *
 * @param help - The command's help.
 * @returns The help text, ending without a newline.
 */
export function renderHelp(help: Help): string {
  const out: string[] = [paint(['bold', 'blueBright'], help.title), ''];
  out.push(paint('bold', `Usage: ${help.usage}`));
  if (help.description && help.description.length > 0) out.push('', ...help.description);
  const sections: Array<[string, Array<[string, string]> | undefined, boolean]> = [
    ['Arguments', help.arguments, false],
    ['Commands', help.commands, false],
    ['Options', help.options, true],
  ];
  for (const [title, rows, bold] of sections) {
    if (!rows || rows.length === 0) continue;
    const width = Math.max(...rows.map(([left]) => left.length));
    out.push('', heading(title));
    for (const [left, right] of rows) {
      const cell = left.padEnd(width + 2);
      out.push(`  ${bold ? paint('bold', cell) : cell}${right}`);
    }
  }
  if (help.examples && help.examples.length > 0) {
    out.push('', heading('Examples'));
    for (const example of help.examples) out.push(`  ${paint('dim', '$')} ${example}`);
  }
  for (const note of help.notes ?? []) out.push('', note);
  return out.join('\n');
}

/**
 * A section heading: bold blue with a colon, as in `Options:`.
 *
 * @param text - The heading.
 * @returns The styled heading.
 */
function heading(text: string): string {
  return paint(['bold', 'blue'], `${text}:`);
}
