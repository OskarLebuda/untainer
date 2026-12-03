/** Which output of a container. */
export type LogStream = 'stdout' | 'stderr';

/** One line a container printed. */
export interface LogLine {
  stream: LogStream;
  text: string;
}
