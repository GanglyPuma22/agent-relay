/**
 * The one model-family resolver: Codex dispatch (`sol` -> newest `gpt-N.M-sol`) and
 * `hub models check` (is there a newer id than the configured one?) both use it.
 *
 * A family is a template with one `{v}` where the version goes, e.g. `gpt-{v}-sol`,
 * `deepseek-v{v}-flash`, `gemini-embedding-{v}`. A version is dot-separated numbers
 * ("6", "6.10", "4.1") compared number by number, so 6.10 > 6.9. Ids with anything else
 * where the version goes (previews, dated snapshots) are not members of the family.
 */

/** A bare lowercase word: a Codex family alias ("sol") or a Claude CLI alias ("opus"). */
export function isFamilyWord(s: string | null | undefined): s is string {
  return typeof s === "string" && /^[a-z]+$/.test(s);
}

const VERSION = "(\\d+(?:\\.\\d+)*)";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** The regex for a family template, or undefined when it has no single `{v}`. */
export function familyPattern(template: string): RegExp | undefined {
  const parts = template.split("{v}");
  if (parts.length !== 2) return undefined;
  return new RegExp(`^${escapeRegex(parts[0]!)}${VERSION}${escapeRegex(parts[1]!)}$`);
}

/** The version numbers of `id` in `template`'s family, or undefined when it isn't a member. */
export function familyVersion(template: string, id: string): number[] | undefined {
  const m = familyPattern(template)?.exec(id);
  return m ? m[1]!.split(".").map(Number) : undefined;
}

/** Whether `id` is of `template`'s family, with or without something after it (a preview, a dated snapshot, an effort). */
export function ofFamily(template: string, id: string): boolean {
  const pattern = familyPattern(template);
  return pattern !== undefined && new RegExp(`${pattern.source.slice(0, -1)}(?![\\w.])`).test(id);
}

/** The template an id itself follows: `glm-5.2` -> `glm-{v}`, `kimi-k3` -> `kimi-k{v}`, `gpt-6-sol` -> `gpt-{v}-sol`, without a build's date; undefined without a version. */
export function templateOf(id: string): string | undefined {
  const m = /^(.*?-[a-z]?)\d+(?:\.\d+)*(-.*)?$/.exec(id.replace(/-(?:\d{4}|\d{8})$/, ""));
  return m ? `${m[1]}{v}${m[2] ?? ""}` : undefined;
}

/** -1, 0 or 1, comparing version numbers part by part (a missing part counts as 0). */
export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The newest id of `template`'s family among `ids`, or undefined when none is a member. */
export function newestOf(ids: Iterable<string>, template: string): string | undefined {
  const pattern = familyPattern(template);
  if (!pattern) return undefined;
  let best: { id: string; v: number[] } | undefined;
  for (const id of ids) {
    const m = pattern.exec(id);
    if (!m) continue;
    const v = m[1]!.split(".").map(Number);
    if (!best || compareVersions(v, best.v) > 0) best = { id, v };
  }
  return best?.id;
}

/** A Codex family word as a template: `sol` -> `gpt-{v}-sol`. */
export function codexFamilyTemplate(family: string): string | undefined {
  return isFamilyWord(family) ? `gpt-{v}-${family}` : undefined;
}
