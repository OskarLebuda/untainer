import { styleText } from 'node:util';
import type { ArgDef, CommandDef, CommandMeta } from 'citty';
import type { CommandExamples } from '../types/cli.ts';

const BAR = '│';

/**
 * Render a command's help in the style of the rest of the CLI's output: a guide down the left
 * side (as @clack/prompts draws it), sections for usage, arguments, options, commands and
 * examples, and the flags in one left-aligned column.
 *
 * @param cmd - The command.
 * @param parent - The command it belongs to, for the full name.
 * @param examples - Examples by full command name, such as `untainer run`.
 * @returns The help text, with colour codes (`styleText` drops them where colour is off).
 */
export async function renderUsage(
  cmd: CommandDef<any>,
  parent: CommandDef<any> | undefined,
  examples: CommandExamples,
): Promise<string> {
  const meta = await resolve<CommandMeta>(cmd.meta);
  const parentMeta = parent ? await resolve<CommandMeta>(parent.meta) : undefined;
  const name = [parentMeta?.name, meta?.name].filter(Boolean).join(' ');
  const args = (await resolve<Record<string, ArgDef>>(cmd.args)) ?? {};
  const subCommands = (await resolve<Record<string, unknown>>(cmd.subCommands)) ?? {};
  const positionals = Object.entries(args).filter(([, a]) => a.type === 'positional');
  const options = Object.entries(args).filter(([, a]) => a.type !== 'positional');

  const lines: string[] = [];
  lines.push(
    `${gray('┌')}  ${styleText('bold', name)}${meta?.version ? gray(` v${meta.version}`) : ''}`,
  );
  if (meta?.description) lines.push(`${gray(BAR)}  ${meta.description}`);

  const usage = [name];
  if (Object.keys(subCommands).length > 0) usage.push('<command>');
  if (options.length > 0) usage.push('[options]');
  for (const [key, a] of positionals) usage.push(a.required ? `<${key}>` : `[${key}]`);
  section(lines, 'Usage', [styleText('cyan', usage.join(' '))]);

  if (positionals.length > 0) {
    section(lines, 'Arguments', table(positionals.map(([key, a]) => [key, describe(a)])));
  }
  if (Object.keys(subCommands).length > 0) {
    const rows: Array<[string, string]> = [];
    for (const [key, sub] of Object.entries(subCommands)) {
      const subMeta = await resolve<CommandMeta>((sub as CommandDef<any>).meta);
      rows.push([key, subMeta?.description ?? '']);
    }
    section(lines, 'Commands', table(rows, 'cyan'));
  }
  if (options.length > 0) {
    section(lines, 'Options', table(options.map(([key, a]) => [flag(key, a), describe(a)])));
  }
  const own = examples[name] ?? [];
  if (own.length > 0)
    section(
      lines,
      'Examples',
      own.map((e) => styleText('cyan', e)),
    );

  lines.push(gray(BAR));
  const footer =
    Object.keys(subCommands).length > 0
      ? `Run ${styleText('cyan', `${name} <command> --help`)} for a command's options.`
      : `Docs: ${styleText('underline', 'https://untainer.dev')}`;
  lines.push(`${gray('└')}  ${footer}`);
  return lines.join('\n');
}

/**
 * Add a section: an empty guide line, a diamond with the title, then the body on the guide.
 *
 * @param lines - The help so far; changed in place.
 * @param title - Section title.
 * @param body - Its lines.
 * @returns Nothing.
 */
function section(lines: string[], title: string, body: string[]): void {
  lines.push(gray(BAR));
  lines.push(`${styleText('green', '◇')}  ${styleText('bold', title)}`);
  for (const line of body) lines.push(`${gray(BAR)}  ${line}`);
}

/**
 * Lay out two columns: the first left-aligned and padded to its widest entry.
 *
 * @param rows - Left and right column of each row.
 * @param color - A colour for the left column.
 * @returns One line per row.
 */
function table(rows: Array<[string, string]>, color?: 'cyan'): string[] {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => {
    const padded = left.padEnd(width + 4);
    return `${color ? styleText(color, padded) : padded}${right}`;
  });
}

/**
 * How a flag is written: `-e, --env <KEY=VALUE>`, with room for a short alias kept even when
 * there is none, so that long names line up.
 *
 * @param key - The option's name.
 * @param a - Its definition.
 * @returns The flag as shown in the left column.
 */
function flag(key: string, a: ArgDef): string {
  const alias = 'alias' in a ? a.alias : undefined;
  const aliases = (Array.isArray(alias) ? alias : alias ? [alias] : []).filter(
    (x) => x.length === 1,
  );
  const short = aliases.length > 0 ? `-${aliases[0]}, ` : '    ';
  const negated = a.type === 'boolean' && a.default === true;
  const long = negated ? `--no-${key}` : `--${key}`;
  const value = a.type === 'string' || a.type === 'enum' ? ` <${a.valueHint ?? key}>` : '';
  return `${short}${long}${value}`;
}

/**
 * The right column of an argument or option: its description, then its default or `required`.
 *
 * @param a - The definition.
 * @returns The text.
 */
function describe(a: ArgDef): string {
  const negated = a.type === 'boolean' && a.default === true;
  const text =
    (negated && 'negativeDescription' in a ? a.negativeDescription : a.description) ?? '';
  const notes: string[] = [];
  if (a.required) notes.push('required');
  if (a.default !== undefined && !negated) notes.push(`default: ${String(a.default)}`);
  if (a.type === 'enum' && a.options) notes.push(a.options.join(' | '));
  return notes.length > 0 ? `${text} ${gray(`(${notes.join(', ')})`)}` : text;
}

/**
 * Colour text grey, for the guide and for notes.
 *
 * @param text - Any text.
 * @returns The text in grey.
 */
function gray(text: string): string {
  return styleText('gray', text);
}

/**
 * Resolve a citty "resolvable": a value, a promise, or a function returning either.
 *
 * @param value - The resolvable.
 * @returns The value.
 */
async function resolve<T>(value: unknown): Promise<T | undefined> {
  const v = typeof value === 'function' ? (value as () => unknown)() : value;
  return (await v) as T | undefined;
}
