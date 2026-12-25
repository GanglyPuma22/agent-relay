import type { Database } from "bun:sqlite";
import type { LookupStats, Note, ReportRun, UsageReport } from "../shared/api.ts";
import { redactText } from "../agent/redact.ts";
import { HOLLOW_MAX_CHARS, looksHollow } from "../shared/work.ts";

/** How much of a logged search or ask is kept: enough to see what was looked for. */
const QUERY_LOG_CHARS = 300;
const DETAIL_CHARS = 300;
const MAX_PROBLEMS = 40;
const MAX_CASES = 40;
const MAX_ERROR_EXAMPLES = 3;
const MAX_EMPTY_QUERIES = 15;

/** Records one search or ask for `hub report` (what was asked, how much came back, how long it took). */
export function logUsage(
  db: Database,
  entry: { node: string; kind: "search" | "ask"; query: string; results: number | null; ms: number; status: number; outcome?: string },
  now: number,
  extraPatterns: string[] = [],
): void {
  db.query("INSERT INTO usage_log (ts, node, kind, query, results, ms, status, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    now,
    entry.node,
    entry.kind,
    redactText(entry.query, extraPatterns).slice(0, QUERY_LOG_CHARS),
    entry.results,
    Math.round(entry.ms),
    entry.status,
    entry.outcome ?? null,
  );
}

export function addNote(db: Database, node: string, text: string, runId: string | null, now: number): Note {
  const id = `n${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  db.query("INSERT INTO notes (id, created_at, node, run_id, text) VALUES (?, ?, ?, ?, ?)").run(id, now, node, runId, text);
  return { id, created_at: now, node, run_id: runId, text };
}

export function listNotes(db: Database, since: number, until: number): Note[] {
  return db
    .query("SELECT id, created_at, node, run_id, text FROM notes WHERE created_at >= ? AND created_at < ? ORDER BY created_at")
    .all(since, until) as Note[];
}

interface ReportRow {
  id: string;
  requester: string;
  target_node: string;
  harness: string;
  state: string;
  title: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  lease_until: number | null;
  error: string | null;
  error_kind: string | null;
  question: string | null;
  notify: string | null;
  notify_state: string | null;
  notify_error: string | null;
  parent_id: string | null;
  workdir_id: string | null;
  rerouted_from: string | null;
  route_note: string | null;
  tags: string | null;
  resolved_at: number | null;
  resolution: string | null;
  /** The final text of a succeeded run when it is short enough to be a hollow success, else null. */
  short_final: string | null;
}

interface DecisionRow {
  id: string;
  mode: string;
  task: string;
  action: string;
  target: string | null;
  confidence: number | null;
  latency_ms: number | null;
  cost: number | null;
  error: string | null;
  outcome: string | null;
  chosen_target: string | null;
  run_id: string | null;
  tags: string | null;
}

interface GateRow {
  tier: string;
  error: string | null;
  run_id: string | null;
}

interface UsageRow {
  ts: number;
  node: string;
  kind: string;
  query: string | null;
  results: number | null;
  ms: number;
  status: number;
  outcome: string | null;
}

/** The value at fraction `q` of the sorted values (nearest rank), or null when there are none. */
export function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

function short(text: string | null, n = DETAIL_CHARS): string | null {
  if (text === null) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
}

function tagsOf(r: { tags: string | null }): string[] {
  return r.tags ? r.tags.split(",") : [];
}

const FAILED = new Set(["failed", "crashed", "timed_out"]);
/** Worst first: what a review should read before anything else. */
const PROBLEM_ORDER = ["crashed", "failed", "timed_out", "stale", "blocked", "needs_input", "notify failed", "cancelled"];

const MAX_HOLLOW_EXAMPLES = 10;

/** Tags whose runs aren't use of the hub: smoke tests and experiments, and the weekly review itself. */
export const LEFT_OUT_TAGS = ["test", "review"];

const REPORT_COLUMNS = `id, requester, target_node, harness, state, title, created_at, started_at, finished_at, lease_until,
  error, error_kind, question, notify, notify_state, notify_error, parent_id, workdir_id, rerouted_from, route_note, tags,
  resolved_at, resolution,
  CASE WHEN state = 'succeeded' AND length(final_text) <= ${HOLLOW_MAX_CHARS} THEN final_text END AS short_final`;

/**
 * How the hub was used between `since` and `until`: runs, routing, the model gate, searches and
 * asks, and notes. Runs tagged "test" or "review" (and their decisions) are left out unless `includeTests`.
 */
export function buildReport(db: Database, opts: { since: number; until: number; includeTests: boolean; now: number }): UsageReport {
  const { since, until, includeTests, now } = opts;
  const all = db
    .query(`SELECT ${REPORT_COLUMNS} FROM runs WHERE created_at >= ? AND created_at < ? ORDER BY created_at`)
    .all(since, until) as ReportRow[];
  const leftOut = (r: { tags: string | null }) => tagsOf(r).some((t) => LEFT_OUT_TAGS.includes(t));
  const testIds = new Set(all.filter(leftOut).map((r) => r.id));
  const runs = includeTests ? all : all.filter((r) => !testIds.has(r.id));
  const stateOf = new Map(all.map((r) => [r.id, r.state]));

  const byState: Record<string, number> = {};
  const byRequester: Record<string, number> = {};
  const targets = new Map<string, ReportRow[]>();
  for (const r of runs) {
    byState[r.state] = (byState[r.state] ?? 0) + 1;
    byRequester[r.requester] = (byRequester[r.requester] ?? 0) + 1;
    const t = `${r.target_node}:${r.harness}`;
    targets.set(t, [...(targets.get(t) ?? []), r]);
  }
  const byTarget = [...targets.entries()]
    .map(([target, rs]) => {
      const waits = rs.filter((r) => r.started_at !== null).map((r) => (r.started_at! - r.created_at) / 1000);
      const durations = rs.filter((r) => r.started_at !== null && r.finished_at !== null).map((r) => (r.finished_at! - r.started_at!) / 1000);
      const round = (v: number | null) => (v === null ? null : Math.round(v));
      return {
        target,
        runs: rs.length,
        succeeded: rs.filter((r) => r.state === "succeeded").length,
        failed: rs.filter((r) => FAILED.has(r.state)).length,
        wait_median_s: round(quantile(waits, 0.5)),
        run_median_s: round(quantile(durations, 0.5)),
        run_p90_s: round(quantile(durations, 0.9)),
      };
    })
    .sort((a, b) => b.runs - a.runs || a.target.localeCompare(b.target));

  const errorKinds = new Map<string, { count: number; examples: { run_id: string; error: string }[] }>();
  for (const r of runs) {
    if (!FAILED.has(r.state) && !r.error_kind) continue;
    const kind = r.error_kind ?? r.state;
    const e = errorKinds.get(kind) ?? { count: 0, examples: [] };
    e.count++;
    if (e.examples.length < MAX_ERROR_EXAMPLES && r.error) e.examples.push({ run_id: r.id, error: short(r.error)! });
    errorKinds.set(kind, e);
  }

  const problems: ReportRun[] = [];
  for (const r of runs) {
    const stale = (r.state === "claimed" || r.state === "running") && r.lease_until !== null && r.lease_until < now;
    const whys: [string, string | null][] = [];
    if (FAILED.has(r.state) || r.state === "cancelled") whys.push([r.state, r.error]);
    if (stale) whys.push(["stale", "its node stopped renewing the lease"]);
    // Answered, redispatched or expired questions are closed: not worth a look any more.
    if ((r.state === "needs_input" || r.state === "blocked") && r.resolved_at === null) whys.push([r.state, r.question]);
    if (r.notify_state === "failed") whys.push(["notify failed", r.notify_error]);
    for (const [why, detail] of whys) {
      problems.push({
        id: r.id,
        target: `${r.target_node}:${r.harness}`,
        requester: r.requester,
        state: r.state as ReportRun["state"],
        title: short(r.title, 120)!,
        created_at: r.created_at,
        why,
        error_kind: r.error_kind,
        detail: short(detail),
        tags: tagsOf(r),
      });
    }
  }
  problems.sort((a, b) => PROBLEM_ORDER.indexOf(a.why) - PROBLEM_ORDER.indexOf(b.why) || b.created_at - a.created_at);
  const hollow = runs.filter((r) => r.state === "succeeded" && looksHollow(r.short_final));

  const decisions = (
    db.query("SELECT * FROM route_decisions WHERE created_at >= ? AND created_at < ? ORDER BY created_at").all(since, until) as DecisionRow[]
  ).filter((d) => includeTests || (!leftOut(d) && (!d.run_id || !testIds.has(d.run_id))));
  const dispatched = decisions.filter((d) => d.mode === "dispatch");
  const overridden = dispatched.filter((d) => d.outcome === "chosen" && d.chosen_target !== d.target);
  const cases = dispatched
    .filter((d) => {
      const runState = d.run_id ? stateOf.get(d.run_id) : undefined;
      const followed = d.outcome === "auto" || (d.outcome === "chosen" && d.chosen_target === d.target);
      return (d.outcome === "chosen" && d.chosen_target !== d.target) || (followed && runState !== undefined && FAILED.has(runState));
    })
    .slice(-MAX_CASES)
    .map((d) => ({
      decision_id: d.id,
      task: short(d.task, 200)!,
      picked: d.target,
      confidence: d.confidence,
      action: d.action,
      chosen: d.chosen_target,
      run_id: d.run_id,
      run_state: d.run_id ? (stateOf.get(d.run_id) ?? null) : null,
    }));

  const gate = (
    db
      .query("SELECT tier, error, run_id FROM model_decisions WHERE mode = 'dispatch' AND created_at >= ? AND created_at < ?")
      .all(since, until) as GateRow[]
  ).filter((g) => includeTests || !g.run_id || !testIds.has(g.run_id));

  const usage = db.query("SELECT * FROM usage_log WHERE ts >= ? AND ts < ? ORDER BY ts DESC").all(since, until) as UsageRow[];
  // An ask that failed or cited nothing can still have found evidence: only "no_matches" is empty.
  const isEmpty = (u: UsageRow) => u.status < 400 && (u.kind === "ask" ? u.outcome === "no_matches" : u.results === 0);
  const lookup = (kind: string): LookupStats => {
    const rows = usage.filter((u) => u.kind === kind);
    const ms = rows.filter((u) => u.status < 400).map((u) => u.ms);
    return {
      count: rows.length,
      empty: rows.filter(isEmpty).length,
      failed: rows.filter((u) => u.status >= 400 || u.outcome === "synthesis_failed").length,
      uncited: rows.filter((u) => u.outcome === "uncited").length,
      median_ms: quantile(ms, 0.5),
      p90_ms: quantile(ms, 0.9),
    };
  };

  return {
    since,
    until,
    include_tests: includeTests,
    runs: {
      total: runs.length,
      left_out: includeTests ? 0 : testIds.size,
      by_state: byState,
      by_target: byTarget,
      by_requester: byRequester,
      replies: runs.filter((r) => r.parent_id).length,
      threads_replied: new Set(runs.filter((r) => r.parent_id).map((r) => r.workdir_id ?? r.parent_id)).size,
      errors: [...errorKinds.entries()].map(([kind, e]) => ({ kind, ...e })).sort((a, b) => b.count - a.count),
      // The replacement run holds why it was re-queued.
      reroutes: runs.filter((r) => r.rerouted_from).map((r) => ({ run_id: r.id, from: r.rerouted_from!, note: short(r.route_note) })),
      notify: {
        sent: runs.filter((r) => r.notify_state === "done").length,
        failed: runs.filter((r) => r.notify_state === "failed").length,
      },
      problems: problems.slice(0, MAX_PROBLEMS),
      problems_left_out: problems.slice(MAX_PROBLEMS).reduce<Record<string, number>>((n, p) => ({ ...n, [p.why]: (n[p.why] ?? 0) + 1 }), {}),
      questions: {
        needs_input: runs.filter((r) => r.state === "needs_input").length,
        blocked: runs.filter((r) => r.state === "blocked").length,
        open: runs.filter((r) => (r.state === "needs_input" || r.state === "blocked") && r.resolved_at === null).length,
        resolved: runs.filter((r) => r.resolution === "answered" || r.resolution === "replied" || r.resolution === "redispatched").length,
        expired: runs.filter((r) => r.resolution === "expired").length,
      },
      hollow_successes: {
        count: hollow.length,
        examples: hollow.slice(-MAX_HOLLOW_EXAMPLES).map((r) => ({ run_id: r.id, text: short(r.short_final, 160)! })),
      },
    },
    routing: {
      decisions: dispatched.length,
      dry_runs: decisions.length - dispatched.length,
      followed: dispatched.filter((d) => d.outcome === "auto" || (d.outcome === "chosen" && d.chosen_target === d.target)).length,
      overridden: overridden.length,
      dropped: dispatched.filter((d) => !d.outcome).length,
      errors: decisions.filter((d) => d.error).map((d) => ({ decision_id: d.id, error: short(d.error)! })),
      latency_median_ms: quantile(decisions.flatMap((d) => (d.latency_ms === null ? [] : [d.latency_ms])), 0.5),
      cost: Math.round(decisions.reduce((sum, d) => sum + (d.cost ?? 0), 0) * 10_000) / 10_000,
      cases,
    },
    model_gate: {
      decisions: gate.length,
      top: gate.filter((g) => g.tier === "top").length,
      worker: gate.filter((g) => g.tier === "worker").length,
      errors: gate.filter((g) => g.error).length,
      worker_failed: gate.filter((g) => g.tier === "worker" && g.run_id && FAILED.has(stateOf.get(g.run_id) ?? "")).map((g) => g.run_id!),
    },
    lookups: {
      search: lookup("search"),
      ask: lookup("ask"),
      empty_queries: usage
        .filter((u) => isEmpty(u) && u.query)
        .slice(0, MAX_EMPTY_QUERIES)
        .map((u) => ({ ts: u.ts, kind: u.kind, node: u.node, query: u.query! })),
    },
    notes: listNotes(db, since, until),
  };
}
