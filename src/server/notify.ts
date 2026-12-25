/**
 * Wake-ups (`--notify openclaw:<topic>`): when a run ends, the node
 * that runs the OpenClaw gateway posts a note into the Telegram topic that
 * asked for it and starts an agent turn there, so the agent that dispatched
 * the run carries on without polling. The server only queues the wake-up and
 * hands it out over the claim long-poll; the node composes and sends it.
 */
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import { TERMINAL_RUN_STATES, type NotifySpec, type RunChanges, type RunWork, type TerminalRunState } from "../shared/api.ts";
import { changesText } from "../shared/changes.ts";
import { cautionFor, workText } from "../shared/work.ts";
import { summaryLines } from "../shared/summary.ts";
import { RunError } from "./runs.ts";
import { isWeekly, listUnfinished } from "./unfinished.ts";

const NOTIFY_LEASE_MS = 120_000;
export const MAX_NOTIFY_ATTEMPTS = 5;
const EXCERPT_CHARS = 1500;
const TERMINAL_SQL = TERMINAL_RUN_STATES.map((s) => `'${s}'`).join(", ");

interface NotifyRow {
  id: string;
  notify: string;
  state: TerminalRunState;
  target_node: string;
  harness: string;
  title: string;
  requester: string;
  final_text: string | null;
  question: string | null;
  error: string | null;
  session_id: string | null;
  notify_attempts: number;
  rerouted_from: string | null;
  tags: string | null;
  parent_id: string | null;
  changes_json: string | null;
  work_json: string | null;
}

function fail(db: Database, id: string, why: string): void {
  db.query("UPDATE runs SET notify_state = 'failed', notify_lease_until = NULL, notify_error = ? WHERE id = ?").run(why, id);
}

/** The list for the weekly review's message. The message matters more than the list: a failure is said in its place. */
function unfinishedFor(db: Database, config: HubConfig | undefined, r: NotifyRow, now: number): string | null {
  // The list is of everyone's work, so there is none in team mode.
  if (!config || config.team || !isWeekly(r)) return null;
  try {
    return listUnfinished(db, config, now).message;
  } catch (err) {
    console.error(`the unfinished work couldn't be listed for ${r.id}: ${(err as Error).message}`);
    return "Unfinished work: hub couldn't list it this time (hub unfinished).";
  }
}

/** The next finished run whose wake-up `node` should send (a lapsed claim is offered again), or null. */
export function claimNotify(db: Database, node: string, now: number, config?: HubConfig): NotifySpec | null {
  for (;;) {
    const r = db
      .query(
        `UPDATE runs SET notify_state = 'claimed', notify_lease_until = ?, notify_attempts = notify_attempts + 1
         WHERE id = (SELECT id FROM runs WHERE notify_node = ? AND state IN (${TERMINAL_SQL})
                       AND (notify_state = 'pending' OR (notify_state = 'claimed' AND notify_lease_until < ?))
                     ORDER BY finished_at, id LIMIT 1)
         RETURNING id, notify, state, target_node, harness, title, requester, final_text, question, error, session_id, notify_attempts, rerouted_from, tags, parent_id, changes_json, work_json`,
      )
      .get(now + NOTIFY_LEASE_MS, node, now) as NotifyRow | null;
    if (!r) return null;
    if (r.notify_attempts > MAX_NOTIFY_ATTEMPTS) {
      fail(db, r.id, `not delivered after ${MAX_NOTIFY_ATTEMPTS} attempts`);
      continue;
    }
    const topic = r.notify === "telegram:dm" ? "dm" : /^openclaw:([0-9]{1,15})$/.exec(r.notify)?.[1];
    if (!topic) {
      fail(db, r.id, `unknown notify target ${r.notify}`);
      continue;
    }
    const text = r.final_text?.trim();
    const work = r.work_json ? (JSON.parse(r.work_json) as RunWork) : null;
    // A weekly review (`hub review --notify`) opens with a three-line summary: that is the message.
    const summary = text && (r.tags ?? "").split(",").includes("review") ? summaryLines(text).join("\n") : null;
    return {
      run_id: r.id,
      kind: "openclaw",
      topic,
      state: r.state,
      target: `${r.target_node}:${r.harness}`,
      title: r.title,
      requester: r.requester,
      excerpt: text ? (text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text) : null,
      question: r.question,
      error: r.error,
      session_id: r.session_id,
      rerouted_from: r.rerouted_from,
      summary,
      unfinished: unfinishedFor(db, config, r, now),
      changes: r.changes_json ? changesText(JSON.parse(r.changes_json) as RunChanges) : null,
      work: work && workText(work),
      caution: cautionFor(r.state, work, r.final_text),
    };
  }
}

/** The delivering node reports back; a failure is offered again until MAX_NOTIFY_ATTEMPTS. */
export function finishNotify(db: Database, node: string, id: string, body: unknown, now: number): { notify_state: string } {
  const r = db.query("SELECT notify_state, notify_attempts FROM runs WHERE id = ? AND notify_node = ?").get(id, node) as {
    notify_state: string | null;
    notify_attempts: number;
  } | null;
  if (!r || r.notify_state === null) throw new RunError(404, "run_not_found", `no wake-up for run ${id} on this node`);
  if (r.notify_state === "done" || r.notify_state === "failed") return { notify_state: r.notify_state };
  const b = (body && typeof body === "object" ? body : {}) as { ok?: unknown; error?: unknown };
  if (b.ok === true) {
    db.query("UPDATE runs SET notify_state = 'done', notify_lease_until = NULL, notify_error = NULL WHERE id = ?").run(id);
    return { notify_state: "done" };
  }
  const why = typeof b.error === "string" && b.error.trim() ? b.error.replace(/\s+/g, " ").trim().slice(0, 500) : "delivery failed";
  if (r.notify_attempts >= MAX_NOTIFY_ATTEMPTS) {
    fail(db, id, why);
    return { notify_state: "failed" };
  }
  // Offered again after a short pause (the lease), not at once.
  db.query("UPDATE runs SET notify_state = 'claimed', notify_lease_until = ?, notify_error = ? WHERE id = ?").run(now + 30_000, why, id);
  return { notify_state: "pending" };
}
