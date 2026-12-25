import { TEXT_MAX_CHARS } from "../shared/limits.ts";

/** `hub ask` or `hub search` where a command starts: in a shell call's command, or the call that is nothing else. Not a file or a commit message about them. */
const HUB_LOOKUP = [
  /^\s*(timeout \S+ )?([\w~./-]*\/)?hub (ask|search)\s/,
  /"(command|cmd)":\s*(\["[^\]]*-l?c",\s*)?"((?!git commit|cat >|tee )(\\.|[^"\\])*(&&|\||;|\\n|\bdo)\s*)?(\w+=\S+ )*(timeout \S+ )?([\w~./-]*\/)?hub (ask|search)\s/,
];
/** What they print: an arrow and how to open a hit, a list of sources, or the hits as JSON. A note that lists such lines isn't one. */
const HUB_LINES = [/->\s*hub show [\w.-]+:\w+:[\w-]+/, /(Sources|Raw search hits):?(\n|\\n)[\s\S]*hub show [\w.-]+:\w+:/];
const HUB_JSON = [/\\?"session_id\\?":\s*\\?"[\w.-]+:\w+:/, /\\?"(snippet|excerpt)\\?":/];

/**
 * An agent looking something up in Hub, or what Hub answered. It holds the words looked for, and pieces of
 * the conversations they stand in, so it crowds out those conversations the next time someone looks.
 */
export function isHubLookup(role: string, text: string): boolean {
  return (role === "tool_call" && HUB_LOOKUP.some((r) => r.test(text))) || (role === "tool_result" && (HUB_LINES.some((r) => r.test(text)) || HUB_JSON.every((r) => r.test(text))));
}

/**
 * Text that Codex, not the owner, puts into a transcript as a "user" message, over and over: the
 * conversation it hands its approval reviewer, and AGENTS.md at the start of a session. That
 * can be most of the stored user text. Search and embeddings leave it out so it can't
 * take the places of the conversations it was copied from. Nothing is deleted: the rows, and the vectors
 * made before this, stay in the database. What the reviewer itself wrote (its decision and reasons) is
 * not a copy and stays searchable.
 */

/** True for an events row (`alias`) that is such a copy. An AGENTS.md message with a request after it isn't one: it doesn't end in a tag (one cut at the size limit has lost its end). */
export const isCopySql = (alias: string): string =>
  `(${alias}.role = 'user' AND (substr(${alias}.text, 1, 40) = 'The following is the Codex agent history'
    OR (substr(${alias}.text, 1, 24) = '# AGENTS.md instructions' AND (${alias}.orig_len > ${TEXT_MAX_CHARS} OR substr(rtrim(${alias}.text, ' ' || char(9, 10, 13)), -1) = '>'))))`;

/** For a query that has events as `e` and sessions as `s`. A conversation of the owner's is never a reviewer's copy, whatever it quotes. */
export const NOT_A_COPY = `(NOT (${isCopySql("e")} AND NOT (s.kind = 'main' AND substr(e.text, 1, 1) = 'T')))`;
