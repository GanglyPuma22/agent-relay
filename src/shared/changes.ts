import type { RunChanges } from "./api.ts";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "2 commits on hub/r1a2b3c (not pushed) · 3 changes not committed · started from feat/old a1b2c3d4e5, 12 commits behind origin/main as last fetched" */
export function changesText(c: RunChanges): string {
  const parts: string[] = [];
  if (c.commits === null) parts.push("couldn't count its commits");
  else if (c.commits > 0) {
    parts.push(`${plural(c.commits, "commit")}${c.branch ? ` on ${c.branch}` : ""}${c.pushed === null ? "" : c.pushed ? " (pushed)" : " (not pushed)"}`);
  } else parts.push("no commits");
  if (c.uncommitted === null) parts.push("couldn't check for uncommitted changes");
  else {
    const before = c.uncommitted_before ? ` (${c.uncommitted_before} there before it started)` : "";
    parts.push(c.uncommitted || before ? `${plural(c.uncommitted, "change")} NOT committed${before}` : "nothing left uncommitted");
  }
  if (c.from) {
    const behind = c.from.behind ? `, ${plural(c.from.behind, "commit")} behind ${c.from.behind_ref} as last fetched` : "";
    parts.push(`started from ${c.from.ref} ${c.from.commit.slice(0, 10)}${behind}`);
  }
  return parts.join(" · ");
}
