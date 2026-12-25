import { parseArgs } from "node:util";
import type { UnfinishedItem, UnfinishedResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { formatAge } from "./runs.ts";
import { formatLocalTime } from "./search.ts";

const USAGE = `usage: hub unfinished [--new] [--message] [--json]
  Work that stopped before it was done: questions and blocked runs nobody resolved, edits no one
  committed in a run's folder, and open pull requests from cloud agents. Only a list: hub starts,
  answers and closes nothing because of it. The weekly review's Telegram message ends with a short version.
  --new      only what is new since that message (or in the last 7 days)
  --message  what that message would say now`;

const GROUPS: { title: string; has: (i: UnfinishedItem) => boolean }[] = [
  { title: "Questions for you", has: (i) => i.kind === "question" && i.for_owner },
  { title: "Blocked", has: (i) => i.kind === "blocked" },
  { title: "Questions for the agent that sent the job", has: (i) => i.kind === "question" && !i.for_owner },
  { title: "Edits not committed", has: (i) => i.kind === "uncommitted" },
  { title: "Open pull requests from cloud agents", has: (i) => i.kind === "pull_request" },
];

export function formatUnfinished(r: UnfinishedResponse, onlyNew = false): string[] {
  const items = onlyNew ? r.items.filter((i) => i.is_new) : r.items;
  const lines: string[] = [];
  for (const g of GROUPS) {
    const mine = items.filter(g.has);
    if (!mine.length) continue;
    if (lines.length) lines.push("");
    lines.push(`${g.title} (${mine.length})`);
    for (const i of mine) {
      const age = `${formatAge(i.since, r.now)}${i.is_new ? " new" : ""}`.padEnd(8);
      if (i.kind === "pull_request") lines.push(`  ${age} ${i.id}${i.draft ? " (draft)" : ""}  ${i.title}\n           ${i.url}`);
      else {
        const seen = i.checked_at ? ` [looked at ${formatAge(i.checked_at, r.now)} ago]` : "";
        lines.push(`  ${age} ${i.id}  ${i.target}${i.repo ? `  ${i.repo}` : ""}${i.kind === "blocked" && i.for_owner ? "  (for you)" : ""}  ${i.title}`);
        if (i.detail) lines.push(`           ${i.detail}${seen}`);
      }
    }
  }
  if (!items.length) lines.push(onlyNew && r.items.length ? `nothing new (${r.items.length} older: hub unfinished)` : "nothing unfinished on the list");
  const pr = r.pull_requests;
  const unread = r.unchecked_folders.filter((f) => f.error !== null);
  const unseen = r.unchecked_folders.filter((f) => f.error === null);
  const notes = [
    r.expired ? `${r.expired} question(s) ran out of time unanswered since ${formatLocalTime(r.new_since)} and left the list: hub runs --state needs_input, --state blocked` : "",
    r.dropped ? `${r.dropped} dropped job(s) wait for your decision: hub runs dropped` : "",
    unread.length ? `${unread.length} run folder(s) couldn't be read for uncommitted edits:\n${unread.slice(0, 20).map((f) => `  ${f.id}  ${f.node}  ${f.error}`).join("\n")}${unread.length > 20 ? `\n  and ${unread.length - 20} more (--json)` : ""}` : "",
    unseen.length ? `${unseen.length} run folder(s) not looked at yet for uncommitted edits (${[...new Set(unseen.map((f) => f.node))].sort().join(", ")}): each machine looks every 6 hours` : "",
    !pr.configured ? "pull requests aren't listed: hub.yaml has no github: block" : "",
    pr.error ? `pull requests couldn't be checked: ${pr.error}${pr.checked_at ? ` (shown as of ${formatLocalTime(pr.checked_at)})` : ""}` : "",
    pr.others ? `${pr.others} more open pull request(s) aren't from a cloud agent` : "",
  ].filter(Boolean);
  if (notes.length) lines.push("", ...notes);
  return lines;
}

/** `hub unfinished [--new] [--message] [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { new: { type: "boolean", default: false }, message: { type: "boolean", default: false }, json: { type: "boolean", default: false } },
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  try {
    const r = await api<UnfinishedResponse>("GET", "/v1/unfinished", undefined, { timeoutMs: 20_000 });
    if (values.json) console.log(JSON.stringify(r, null, 2));
    else if (values.message) console.log(r.message);
    else for (const line of formatUnfinished(r, values.new)) console.log(line);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
