/** The first `n` lines of text in a review (a model may put a heading or a blank line first): its summary. */
export function summaryLines(text: string, n = 3): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .slice(0, n);
}
