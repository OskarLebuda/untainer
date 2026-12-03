/** The help of one command, as `renderHelp()` lays it out. */
export interface Help {
  /** One line: what the command does. */
  title: string;
  /** The usage line, after `Usage: `. */
  usage: string;
  /** Lines of the paragraph under the usage line. */
  description?: string[];
  /** Name and description of each argument. */
  arguments?: Array<[string, string]>;
  /** Name and description of each subcommand. */
  commands?: Array<[string, string]>;
  /** Flag (with its value) and description of each option. */
  options?: Array<[string, string]>;
  examples?: string[];
  /** Lines at the very end, such as exit codes. */
  notes?: string[];
}
