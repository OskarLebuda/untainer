/**
 * Quote one word for POSIX sh. Whatever the input holds (spaces, quotes, `$`, newlines), the
 * shell reads the result back as exactly that one word.
 *
 * @param word - Any string.
 * @returns The word wrapped in single quotes, with each `'` written as `'\''`.
 */
export function quote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Quote every word and join them with spaces, for a command line.
 *
 * @param words - The words, in order.
 * @returns The quoted words separated by single spaces.
 */
export function quoteAll(words: readonly string[]): string {
  return words.map(quote).join(' ');
}
