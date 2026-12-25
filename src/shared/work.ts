/** What a run's tool calls came to, in words, and whether its "done" should be read before it is believed. */
import type { RunWork, TerminalRunState } from "./api.ts";

/** A succeeded run's final message at most this long is checked for blocker wording. */
export const HOLLOW_MAX_CHARS = 600;
const HOLLOW_WORDS = /\b(blocked|unable to|denied|nothing (was )?done|did nothing|(could not|couldn't) (proceed|continue|start))\b/i;

/** Something the job needed didn't happen, by the agent's own word: enough to say "read it", not to count it. */
const NOT_DONE = /\b(could not|couldn't|can't|cannot|unable to|(was not|wasn't) able to) (run|read|access|push|open|write|start|create)\b/i;

/** Agents write both kinds of apostrophe. */
export const plainApostrophes = (text: string): string => text.replaceAll("\u2019", "'");

/** A succeeded run whose short final message reads like a blocker: likely did nothing. A flag, not a state change. */
export function looksHollow(finalText: string | null | undefined): boolean {
  if (!finalText) return false;
  const t = finalText.trim();
  return t.length > 0 && t.length <= HOLLOW_MAX_CHARS && HOLLOW_WORDS.test(plainApostrophes(t));
}

const calls = (n: number) => `${n} tool call${n === 1 ? "" : "s"}`;

/** "12 tool calls ran, 2 refused, 1 couldn't run (spawn bash ENOENT)" */
export function workText(w: RunWork): string {
  const tried = w.ran + w.refused + w.failed;
  if (!tried && w.no_commands) return `it had no way to run commands${w.problem ? ` (${w.problem})` : ""}`;
  if (!tried) return "no tool calls seen";
  const parts = [w.ran ? `${calls(w.ran)} ran` : `none of its ${calls(tried)} ran`];
  if (w.refused) parts.push(`${w.refused} refused`);
  if (w.failed) parts.push(`${w.failed} couldn't run`);
  return `${parts.join(", ")}${w.problem ? ` (${w.problem})` : ""}`;
}

/** Why whoever sent a succeeded run should read its message before counting it as done, or null. */
export function cautionFor(state: TerminalRunState | string, work: RunWork | null, finalText: string | null): string | null {
  if (state !== "succeeded") return null;
  if (work && !work.ran && (work.refused || work.failed || work.no_commands)) return `the agent ended normally, but ${workText(work)}: read its message before counting this as done`;
  const text = finalText?.trim() ?? "";
  if (looksHollow(text) || (text.length <= HOLLOW_MAX_CHARS && NOT_DONE.test(plainApostrophes(text)))) return "the agent ended normally, but its message says that something was blocked or not done: read it before counting this as done";
  return null;
}
