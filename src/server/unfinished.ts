/**
 * Unfinished work (`hub unfinished`, and the end of the weekly review's Telegram message): questions and
 * blocked runs nobody resolved, run folders with edits nobody committed, and cloud agents' open pull requests.
 *
 * A list and nothing else: hub shows it to the owner and never starts, resumes, retries, closes or sends work
 * because of it. The message goes into the note only, never into what an agent is woken with.
 */
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import type { UnfinishedItem, UnfinishedKind, UnfinishedResponse } from "../shared/api.ts";
import { repoNameOf } from "../shared/worktree.ts";
import { countDropped } from "./dropped.ts";
import { lastCheck } from "./pull-requests.ts";
import { LEFT_OUT_TAGS } from "./report.ts";
import { cleanTitle, expireQuestions, questionFor } from "./runs.ts";
import { COMMON_DIR, HAS_WORKTREE } from "./work-folders.ts";

const DAY_MS = 86_400_000;
/** The tag of the run whose message ends with the list (`hub review` gives it, beside "review"). */
export const WEEKLY_TAG = "weekly";

/** The weekly review's own runs (as `runs`): not a reply to one. */
const WEEKLY = `parent_id IS NULL AND ',' || tags || ',' LIKE '%,review,%' AND ',' || tags || ',' LIKE '%,${WEEKLY_TAG},%'`;

export function isWeekly(r: { tags: string | null; parent_id: string | null }): boolean {
  const tags = (r.tags ?? "").split(",");
  return r.parent_id === null && tags.includes("review") && tags.includes(WEEKLY_TAG);
}

interface RunItemRow {
  id: string;
  folder: string;
  state: string;
  title: string;
  target_node: string;
  harness: string;
  repo: string | null;
  common_dir: string | null;
  question: string | null;
  by_person: number;
  notify: string | null;
  tags: string | null;
  since: number;
  uncommitted: number | null;
  checked_at: number | null;
  /** When the edits were first heard of. */
  found_at: number | null;
  error: string | null;
  /** How the reply to it ended, when that was no answer. */
  reply_state: string | null;
}

const RUN_COLUMNS = `COALESCE(r.workdir_id, r.id) AS folder, r.state, r.title, r.target_node, r.harness, r.repo, ${COMMON_DIR} AS common_dir, r.by_person, r.notify, r.tags`;
const NO_FOLDER = "NULL AS uncommitted, NULL AS checked_at, NULL AS found_at, NULL AS error";

const REPLY_ENDED: Record<string, string> = { failed: "failed", crashed: "crashed", timed_out: "ran out of time", cancelled: "was cancelled" };

const changesLeft = (n: number) => `${n} change${n === 1 ? "" : "s"} not committed`;

/** Everything still open, most urgent kind first, newest first within each. */
export function listUnfinished(db: Database, config: HubConfig, now: number): UnfinishedResponse {
  // So a question that ran out of time isn't listed as open.
  expireQuestions(db, config, now);
  const told = db.query(`SELECT MAX(finished_at) AS at FROM runs WHERE ${WEEKLY} AND notify_state = 'done'`).get() as { at: number | null };
  const newSince = told.at ?? now - 7 * DAY_MS;
  const counts = (r: { tags: string | null }) => !(r.tags ?? "").split(",").some((t) => LEFT_OUT_TAGS.includes(t));

  const asked = (
    db
      .query(
        `SELECT r.id, ${RUN_COLUMNS}, r.question, COALESCE(r.finished_at, r.created_at) AS since, ${NO_FOLDER}, NULL AS reply_state
         FROM runs r WHERE r.state IN ('needs_input', 'blocked') AND r.resolved_at IS NULL`,
      )
      .all() as RunItemRow[]
  ).filter(counts);
  // A reply takes its question over. One that crashed or failed answered nothing, so the question is open still,
  // for as long as any other would be, unless a later run in the thread did better. `a`: the thread's last try.
  const unanswered = (
    db
      .query(
        `SELECT r.id, ${RUN_COLUMNS}, r.question, COALESCE(a.finished_at, a.created_at) AS since, ${NO_FOLDER}, a.state AS reply_state
         FROM runs r JOIN runs first ON first.id = r.resolved_by
           JOIN runs a ON a.id = (SELECT x.id FROM runs x WHERE x.workdir_id = COALESCE(r.workdir_id, r.id) ORDER BY x.created_at DESC, x.id DESC LIMIT 1)
         WHERE r.state IN ('needs_input', 'blocked') AND r.resolution = 'replied' AND a.rerouted_to IS NULL
           AND NOT EXISTS (SELECT 1 FROM runs x WHERE x.workdir_id = COALESCE(r.workdir_id, r.id) AND x.created_at >= first.created_at
             AND x.state NOT IN ('failed', 'crashed', 'timed_out', 'cancelled'))`,
      )
      .all() as RunItemRow[]
  ).filter(counts);
  const expiry = (config.rules?.question_expiry_days ?? 14) * DAY_MS;
  asked.push(...unanswered.filter((r) => now - r.since <= expiry));
  const folders = (
    db
      .query(
        `SELECT r.id, ${RUN_COLUMNS}, NULL AS question,
           (SELECT MAX(COALESCE(x.finished_at, x.created_at)) FROM runs x WHERE x.id = r.id OR x.workdir_id = r.id) AS since, f.uncommitted, f.checked_at, f.found_at, f.error, NULL AS reply_state
         FROM runs r LEFT JOIN work_folders f ON r.id = f.run_id WHERE (f.uncommitted > 0 OR f.uncommitted IS NULL) AND ${HAS_WORKTREE}`,
      )
      .all() as RunItemRow[]
  ).filter(counts);
  // Something older that hub only heard of after the last message hasn't been told yet: it is new too. Before
  // any message, it goes by its own age (or the first one would call everything new).
  const isNew = (since: number, heardAt: number | null) => since > newSince || (told.at !== null && heardAt !== null && heardAt > newSince);

  const item = (r: RunItemRow, kind: UnfinishedKind, detail: string | null): UnfinishedItem => ({
    kind,
    id: r.id,
    title: cleanTitle(config, r.title).replace(/\s+/g, " ").trim(),
    target: `${r.target_node}:${r.harness}`,
    repo: (r.common_dir ? repoNameOf(r.common_dir) : undefined) ?? r.repo,
    for_owner: kind !== "uncommitted" && questionFor({ state: r.state as "blocked", by_person: r.by_person, notify: r.notify }) === "owner",
    since: r.since,
    is_new: isNew(r.since, r.found_at),
    detail: detail?.replace(/\s+/g, " ").trim() || null,
  });

  const left = new Map(folders.filter((f) => f.uncommitted !== null).map((f) => [f.folder, f]));
  const items: UnfinishedItem[] = asked.map((r) => {
    // One piece of work, one line: a stopped run's own leftovers are said beside what it asks.
    const f = left.get(r.folder);
    left.delete(r.folder);
    return { ...item(r, r.state === "blocked" ? "blocked" : "question", [r.question, r.reply_state && `(the reply to it ${REPLY_ENDED[r.reply_state]})`, f && `(${changesLeft(f.uncommitted!)})`].filter(Boolean).join(" ")), ...(f ? { checked_at: f.checked_at } : {}) };
  });
  for (const f of left.values()) items.push({ ...item(f, "uncommitted", changesLeft(f.uncommitted!)), checked_at: f.checked_at });

  const github = config.github !== undefined;
  const prs = github
    ? (db.query("SELECT repo, number, title, url, draft, cloud, created_at, first_seen_at FROM pull_requests").all() as { repo: string; number: number; title: string; url: string; draft: number; cloud: number; created_at: number; first_seen_at: number }[])
    : [];
  for (const p of prs) {
    if (!p.cloud) continue;
    items.push({
      kind: "pull_request",
      id: `${p.repo}#${p.number}`,
      title: p.title.replace(/\s+/g, " ").trim(),
      target: null,
      repo: p.repo.split("/")[1] ?? p.repo,
      for_owner: false,
      since: p.created_at,
      is_new: isNew(p.created_at, p.first_seen_at),
      detail: null,
      url: p.url,
      draft: p.draft === 1,
    });
  }
  items.sort((a, b) => urgency(a) - urgency(b) || b.since - a.since || a.id.localeCompare(b.id));

  const check = github ? lastCheck(db) : null;
  const ranOut = unanswered.filter((r) => now - r.since > expiry && r.since + expiry > newSince).length;
  const expired = ranOut + (
    db.query("SELECT tags FROM runs WHERE resolution = 'expired' AND resolved_at > ?").all(newSince) as { tags: string | null }[]
  ).filter(counts).length;
  const list = {
    now,
    new_since: newSince,
    items,
    expired,
    dropped: countDropped(db),
    // A machine taken out of hub.yaml won't look again: saying so every week helps nobody.
    unchecked_folders: folders.filter((f) => f.uncommitted === null && Object.hasOwn(config.nodes, f.target_node)).map((f) => ({ id: f.id, node: f.target_node, error: f.error })),
    pull_requests: { configured: github, checked_at: check?.checked_at ?? null, error: check?.error ?? null, others: prs.filter((p) => !p.cloud).length },
  };
  return { ...list, message: unfinishedMessage(list) };
}

/** The owner's own questions, then stopped work, then work that is only left lying. */
function urgency(i: UnfinishedItem): number {
  if (i.kind === "question") return i.for_owner ? 0 : 3;
  if (i.kind === "blocked") return i.for_owner ? 1 : 2;
  return i.kind === "uncommitted" ? 4 : 5;
}

/** New items named in the message (pull requests take one line together), and older questions for the owner. */
const NAMED_NEW = 6;
const NAMED_OLD = 3;

/** At most `max` long as Telegram counts (an emoji is two), and never half an emoji. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const c of text) {
    if (out.length + c.length > max - 1) break;
    out += c;
  }
  return `${out.trimEnd()}…`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function day(at: number): string {
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const LABEL: Record<UnfinishedKind, string> = { question: "Question", blocked: "Blocked", uncommitted: "Not committed", pull_request: "Pull request" };

function named(i: UnfinishedItem): string {
  const label = i.kind === "question" && i.for_owner ? "Question for you" : LABEL[i.kind];
  return `• ${label}: ${clip(i.title, 60)}${i.detail ? `. ${clip(i.detail, 110)}` : ""} (${[i.repo, i.target?.split(":")[0]].filter(Boolean).join(", ")})`;
}

/** "7 blocked, 3 not committed" */
function counted(items: UnfinishedItem[]): string {
  const n = (kind: UnfinishedKind) => items.filter((i) => i.kind === kind).length;
  return [
    n("question") ? plural(n("question"), "question") : "",
    n("blocked") ? `${n("blocked")} blocked` : "",
    n("uncommitted") ? `${n("uncommitted")} not committed` : "",
    n("pull_request") ? plural(n("pull_request"), "pull request") : "",
  ].filter(Boolean).join(", ");
}

/**
 * The end of the weekly message, for a phone: what is new by name (a few), everything older as counts, and a
 * count for whatever isn't named, so nothing is left out without a word.
 */
export function unfinishedMessage(l: Omit<UnfinishedResponse, "message">): string {
  const fresh = l.items.filter((i) => i.is_new);
  const old = l.items.filter((i) => !i.is_new);
  const lines: string[] = [];
  if (!l.items.length) lines.push("Unfinished work: nothing on the list.");
  else lines.push(`Unfinished work: ${l.items.length} open, ${fresh.length ? `${fresh.length} new` : "none new"} since ${day(l.new_since)}.`);

  const work = fresh.filter((i) => i.kind !== "pull_request");
  const prs = fresh.filter((i) => i.kind === "pull_request");
  if (fresh.length) {
    lines.push("", "New");
    for (const i of work.slice(0, NAMED_NEW)) lines.push(named(i));
    const more = work.slice(NAMED_NEW);
    if (more.length) lines.push(`• and ${more.length} more: ${counted(more)}`);
    if (prs.length) {
      const byRepo = new Map<string, number>();
      for (const p of prs) byRepo.set(p.repo!, (byRepo.get(p.repo!) ?? 0) + 1);
      const repos = [...byRepo].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const rest = repos.slice(4).reduce((n, r) => n + r[1], 0);
      lines.push(`• ${plural(prs.length, "pull request")} from cloud agents: ${repos.slice(0, 4).map(([r, n]) => `${r} ${n}`).join(", ")}${rest ? `, elsewhere ${rest}` : ""}`);
    }
  }
  if (old.length) {
    lines.push("", "Still open from before");
    const mine = old.filter((i) => i.for_owner).slice(0, NAMED_OLD);
    for (const i of mine) lines.push(`${named(i)}, since ${day(i.since)}`);
    const rest = old.filter((i) => !mine.includes(i));
    if (rest.length) lines.push(`• ${mine.length ? "and " : ""}${counted(rest)}`);
  }
  const notes = [
    l.expired ? `${plural(l.expired, "question")} ran out of time unanswered and left the list.` : "",
    l.dropped ? `${plural(l.dropped, "dropped job")} ${l.dropped === 1 ? "waits" : "wait"} for you: hub runs dropped.` : "",
    l.unchecked_folders.length
      ? `${plural(l.unchecked_folders.length, "run folder")} not checked for uncommitted edits (${[...new Set(l.unchecked_folders.map((f) => f.node))].sort().join(", ")}).`
      : "",
    l.pull_requests.error ? `Pull requests couldn't be checked${l.pull_requests.checked_at ? ` since ${day(l.pull_requests.checked_at)}` : ""}: ${clip(l.pull_requests.error, 80)}.` : "",
  ].filter(Boolean);
  if (notes.length) lines.push("", ...notes);
  lines.push("", "All of it: hub unfinished");
  return lines.join("\n").toWellFormed();
}
