/** Quote one word for POSIX sh: the result is always a single word, whatever the input holds. */
export function quote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Quote every word and join them with spaces. */
export function quoteAll(words: readonly string[]): string {
  return words.map(quote).join(' ');
}
