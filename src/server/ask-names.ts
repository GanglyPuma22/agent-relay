/**
 * What an answer of `hub ask` gets wrong most easily, found without a model: the state of a pull request or
 * branch, which changes long after the conversation about it, and which computer a fact is about.
 */
import type { Database } from "bun:sqlite";
import type { AskRequest, EventRole, Harness, SessionKind } from "../shared/api.ts";
import { filtersSql } from "./search.ts";
import { accessParams, READABLE, requireViewer, type Viewer } from "./team.ts";

/** A pull request or a branch. */
export interface Name {
  label: string;
  /** The FTS5 query that finds it; it may find a little more. */
  match: string;
  /** Where a text names it. */
  places: (text: string) => number[];
}

/** Words that say how far something is. */
export const STATE =
  /\b(merged?|merging|drafts?|ready for review|open|opened|closed|live|deployed|deploying|shipped|released|reverted|rolled back|superseded|replaced|dropped|abandoned|parked|on hold|blocked|in progress|unfinished|finished|done|wip|landed)\b/i;
/**
 * "PR 65", "PR65", "PR-65", "pull/65", and all of "PRs #61, #64 and 65". After a single one, "PR 65, 12 tests added" goes on about
 * something else, so there the next needs its own sign.
 */
const LINK = String.raw`(?:\s*[,&/+]\s*|\s*,?\s*(?:and|or)\s+)`;
const NUMBER = String.raw`\d{1,6}\b(?!\.\d)`;
const PULLS = new RegExp(
  String.raw`(?:\b(?:PRs|[MC]Rs|(?:pull|merge) requests):?[\s#]+(${NUMBER}(?:${LINK}(?:PR\s*)?#?${NUMBER})*)|(?:\bPR[\s#:-]*|\b(?:[MC]R|(?:pull|merge) request)[\s#:]+|\bpull\/)(${NUMBER}(?:${LINK}(?:PR\s*#?|#)${NUMBER})*))`,
  "gi",
);
/** "#65" alone may be an issue, a step or a place in a list: only as a commit names it, or after what is done to a pull request. */
const BARE = /(?:\(|\b(?:merg(?:ed?|ing)|clos(?:ed?|ing)|review(?:ed|ing)?|land(?:ed|ing)?|opened|reverted)\s+)#(\d{1,6})\b/gi;
const BRANCH = /(?<![\p{L}\p{N}/._-])(?:feat|feature|fix|bugfix|hotfix|chore|perf|refactor|claude|codex)\/[\p{L}\p{N}][\p{L}\p{N}._/-]*[\p{L}\p{N}]/gu;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every pull request a text names: its number, and where that stands. */
function pullsIn(text: string): { n: string; at: number }[] {
  const lists = [...text.matchAll(PULLS), ...text.matchAll(BARE)].sort((a, b) => a.index - b.index);
  return lists.flatMap((m) => {
    const numbers = m[1] ?? m[2]!;
    const from = m.index + m[0].length - numbers.length;
    return [...numbers.matchAll(/\d+/g)].map((d) => ({ n: String(Number(d[0])), at: from + d.index }));
  });
}

export function namesIn(text: string): Name[] {
  const out = new Map<string, Name>();
  for (const { n } of pullsIn(text)) {
    out.set(`PR ${n}`, {
      label: `PR ${n}`,
      // Plurals have the same stem. Near, for the later ones of a list.
      match: `${["pr", "mr", "cr", "request", "pull"].map((w) => `NEAR("${w}" "${n}", 8)`).join(" OR ")} OR ${["merged", "closed", "landed", "opened", "reviewed", "reverted"].map((w) => `"${w} ${n}"`).join(" OR ")} OR "pr${n}"`,
      places: (t) => pullsIn(t).filter((p) => p.n === n).map((p) => p.at),
    });
  }
  for (const [name] of text.matchAll(BRANCH)) {
    // A path like claude/settings.json is no branch.
    if (/\.[a-z]{1,5}$/i.test(name)) continue;
    const re = new RegExp(`${escape(name)}(?![\\p{L}\\p{N}_/-])`, "giu");
    out.set(name.toLowerCase(), { label: name, match: `"${name}"`, places: (t) => [...t.matchAll(re)].map((m) => m.index) });
  }
  return [...out.values()];
}

export interface Mention {
  session_id: string;
  node: string;
  harness: Harness;
  kind: SessionKind;
  title: string | null;
  repo: string | null;
  seq: number;
  ts: number;
  role: EventRole;
  /** The whole message, and its text from a little before the name on. */
  text: string;
  snippet: string;
}

/** Messages about each name looked at, newest first, among how many that hold its words;  and how near the name its state has to stand. */
const LOOKED_AT = 40;
const MATCHES = 400;
const NEAR_CHARS = 160;
const LEAD_CHARS = 300;

/** Whether the sentence around a place only asks: "is PR 12 merged?" doesn't say how far it is, "PR 12 is merged, shall I deploy it?" does. */
function asks(text: string, at: number): boolean {
  const rest = /^(?:[^.!?\n]|[.!?](?!\s|$))*\?(?=\s|$)/.exec(text.slice(at))?.[0];
  return rest !== undefined && !STATE.test(/^(.*?)(?:[,;:]\s|\s[-–—]\s)/.exec(rest)?.[1] ?? "");
}

/**
 * The newest messages about it, those that say how far it is before those that only name it. Of what people and agents
 * wrote, not of tool output, where it stands in lists. In one repository if that is known (every one has its PR 12), or in
 * a session that has none. `skip` leaves out what is no evidence.
 */
export function newestMentions(db: Database, name: Name, req: Partial<AskRequest> & { viewer?: Viewer }, repo: string | null | undefined, now: number, limit: number, skip?: (m: Mention) => boolean): Mention[] {
  requireViewer(db, req.viewer);
  const filters = filtersSql({ q: "", viewer: req.viewer, machine: req.machine, harness: req.harness, repo: req.repo, since: req.since }, now);
  if (repo && !req.repo) {
    // A folder without git goes by its own name: there the message has to say which repository it means.
    filters.where.push("(s.repo = ? OR s.repo IS NULL OR instr(lower(e.text), ?) > 0)");
    filters.params.push(repo, repo.replace(/\/+$/, "").split("/").at(-1)!.toLowerCase());
  }
  const rows = db
    .query(
      `WITH newest AS (
         SELECT e.id AS id FROM events_fts CROSS JOIN events e ON e.id = events_fts.rowid CROSS JOIN sessions s ON s.id = e.session_id
          WHERE events_fts MATCH ? AND e.role IN ('user', 'assistant') AND s.kind <> 'guardian'${filters.where.map((w) => ` AND ${w}`).join("")}
          ORDER BY e.ts DESC, e.seq DESC LIMIT ${MATCHES})
       SELECT s.id AS session_id, s.node, s.harness, s.kind, s.title, s.repo, e.seq, e.ts, e.role, e.text
         FROM newest CROSS JOIN events e ON e.id = newest.id CROSS JOIN sessions s ON s.id = e.session_id ORDER BY e.ts DESC, e.seq DESC`,
    )
    .iterate(name.match, ...filters.params) as Iterable<Omit<Mention, "snippet">>;
  const found: { mention: Mention; said: boolean }[] = [];
  for (const row of rows) {
    if (found.length >= LOOKED_AT) break;
    // Line ends stay: they end a sentence as well.
    const flat = row.text.replace(/[«»]/g, "").replace(/[^\S\n]+/g, " ").replace(/ ?\n\s*/g, "\n").trim();
    const places = name.places(flat);
    if (places.length === 0) continue;
    const said = places.find((at) => STATE.test(flat.slice(Math.max(0, at - NEAR_CHARS), at + NEAR_CHARS)) && !asks(flat, at));
    const mention: Mention = { ...row, snippet: flat.slice(Math.max(0, (said ?? places[0]!) - LEAD_CHARS)) };
    if (!skip?.(mention)) found.push({ mention, said: said !== undefined });
  }
  return [...found.filter((f) => f.said), ...found.filter((f) => !f.said)].slice(0, limit).map((f) => f.mention);
}

/** The names of the computers in Hub that a text holds. */
export function computersIn(text: string, computers: string[]): string[] {
  return computers.filter((c) => new RegExp(`(?<![\\p{L}\\p{N}_-])${escape(c)}(?![\\p{L}\\p{N}_-])`, "iu").test(text));
}

/** In team mode only those with a session the viewer may read: the others' names aren't theirs to know. */
export function computersOf(db: Database, viewer?: Viewer): string[] {
  requireViewer(db, viewer);
  const rows = viewer
    ? db.query(`SELECT DISTINCT s.node AS node FROM sessions s WHERE ${READABLE} ORDER BY node`).all(...accessParams(viewer))
    : db.query("SELECT DISTINCT node FROM sessions ORDER BY node").all();
  return (rows as { node: string }[]).map((r) => r.node);
}
