import { parseArgs } from "node:util";
import type { Note, UsageReport } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { formatCheck, readLatestCheck } from "./models.ts";
import { formatLocalTime } from "./search.ts";

const USAGE = `usage: hub report [--since 7d] [--include-tests] [--json]
  How the hub was used: runs by target and outcome, errors, runs that need a look, routing
  (followed, overridden, dropped), the model gate, searches and asks that found nothing, and notes.
  --since <7d|date>  the window (default: the last 7 days)
  --include-tests    count runs tagged "test" or "review" too (left out by default)`;

/** "45s" / "12m" / "1.5h": a compact duration. */
export function dur(seconds: number | null): string {
  if (seconds === null) return "-";
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

function ms(v: number | null): string {
  if (v === null) return "-";
  return v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(1)}s`;
}

function pct(v: number | null): string {
  return v === null ? "?" : `${Math.round(v * 100)}%`;
}

export function formatNote(n: Note): string {
  return `${formatLocalTime(n.created_at)} ${n.node} (${n.id}${n.run_id ? `, run ${n.run_id}` : ""}): ${n.text}`;
}

/** The report as plain text: `hub report`, and the top of the weekly review's bundle. */
export function formatReport(r: UsageReport): string[] {
  const lines: string[] = [];
  const left = r.runs.left_out ? ` · ${r.runs.left_out} test/review run(s) left out` : "";
  lines.push(`hub usage ${formatLocalTime(r.since)} → ${formatLocalTime(r.until)}${left}`);
  lines.push("");

  const states = Object.entries(r.runs.by_state)
    .sort((a, b) => b[1] - a[1])
    .map(([s, n]) => `${s} ${n}`)
    .join(" · ");
  lines.push(`runs: ${r.runs.total}${states ? ` · ${states}` : ""}`);
  if (r.runs.by_target.length) {
    lines.push(`  ${"target".padEnd(22)} ${"runs".padStart(4)} ${"ok".padStart(4)} ${"fail".padStart(4)}  ${"wait".padStart(5)} ${"p50".padStart(5)} ${"p90".padStart(5)}`);
    for (const t of r.runs.by_target) {
      lines.push(
        `  ${t.target.padEnd(22)} ${String(t.runs).padStart(4)} ${String(t.succeeded).padStart(4)} ${String(t.failed).padStart(4)}  ${dur(t.wait_median_s).padStart(5)} ${dur(t.run_median_s).padStart(5)} ${dur(t.run_p90_s).padStart(5)}`,
      );
    }
    const from = Object.entries(r.runs.by_requester).map(([n, c]) => `${n} ${c}`).join(" · ");
    lines.push(`  sent from: ${from}`);
    lines.push(
      `  replies: ${r.runs.replies} in ${r.runs.threads_replied} thread(s) · re-queued: ${r.runs.reroutes.length} · wake-ups: ${r.runs.notify.sent} sent, ${r.runs.notify.failed} failed`,
    );
  }
  for (const x of r.runs.reroutes.slice(0, 5)) lines.push(`  re-queued: ${x.run_id} from ${x.from}${x.note ? ` · ${x.note}` : ""}`);
  if (r.runs.errors.length) {
    lines.push("errors:");
    for (const e of r.runs.errors) {
      lines.push(`  ${e.kind} ×${e.count}`);
      for (const x of e.examples) lines.push(`    ${x.run_id}: ${x.error}`);
    }
  }
  const q = r.runs.questions;
  if (q && (q.needs_input || q.blocked)) {
    lines.push(`questions: needs_input ${q.needs_input} · blocked ${q.blocked} · open ${q.open} · resolved ${q.resolved} · expired ${q.expired}`);
  }
  const hollow = r.runs.hollow_successes;
  if (hollow?.count) {
    lines.push(`succeeded but reads blocked: ${hollow.count} (short final message with blocker wording; state unchanged)`);
    for (const x of hollow.examples.slice(-5)) lines.push(`  ${x.run_id}: ${x.text}`);
  }
  if (r.runs.problems.length) {
    lines.push("worth a look (worst first):");
    for (const p of r.runs.problems) {
      lines.push(`  ${p.id} ${p.why.padEnd(13)} ${p.target.padEnd(18)} "${p.title}"${p.detail ? ` · ${p.detail}` : ""}`);
    }
    const more = Object.entries(r.runs.problems_left_out ?? {});
    if (more.length) lines.push(`  and ${more.reduce((n, [, c]) => n + c, 0)} more not shown: ${more.map(([why, n]) => `${why} ${n}`).join(" · ")} (open questions and blocked runs: hub unfinished)`);
  }
  lines.push("");

  const g = r.routing;
  lines.push(
    `routing: ${g.decisions} decision(s)${g.dry_runs ? ` (+${g.dry_runs} dry run${g.dry_runs > 1 ? "s" : ""})` : ""} · followed ${g.followed} · overridden ${g.overridden} · dropped ${g.dropped} · ${g.errors.length} error(s) · p50 ${ms(g.latency_median_ms)} · $${g.cost}`,
  );
  for (const e of g.errors.slice(0, 5)) lines.push(`  error ${e.decision_id}: ${e.error}`);
  if (g.cases.length) {
    lines.push("  router test-set candidates (overrides, and followed picks whose run failed):");
    for (const c of g.cases) {
      const outcome = c.run_id ? ` → ${c.run_id} ${c.run_state ?? "?"}` : "";
      lines.push(`    ${c.decision_id} picked ${c.picked ?? "none"} ${pct(c.confidence)} (${c.action}), went to ${c.chosen ?? "-"}${outcome}: "${c.task}"`);
    }
  }
  const m = r.model_gate;
  lines.push(
    `model gate: ${m.decisions} decision(s) · top ${m.top} · worker ${m.worker} · ${m.errors} error(s)${m.worker_failed.length ? ` · worker runs that failed: ${m.worker_failed.join(", ")}` : ""}`,
  );
  for (const [kind, l] of [["search", r.lookups.search], ["ask", r.lookups.ask]] as const) {
    const uncited = kind === "ask" ? ` · ${l.uncited} uncited` : "";
    lines.push(`${kind}: ${l.count} · ${l.empty} found nothing · ${l.failed} failed${uncited} · p50 ${ms(l.median_ms)} · p90 ${ms(l.p90_ms)}`);
  }
  if (r.lookups.empty_queries.length) {
    lines.push("  found nothing (newest first):");
    for (const q of r.lookups.empty_queries) lines.push(`    ${formatLocalTime(q.ts)} ${q.kind} from ${q.node}: "${q.query}"`);
  }
  lines.push("");
  lines.push(`notes: ${r.notes.length}`);
  for (const n of r.notes) lines.push(`  ${formatNote(n)}`);
  return lines;
}

/** GET /v1/report for a window like "7d". */
export function fetchReport(since: string, includeTests: boolean): Promise<UsageReport> {
  const qs = new URLSearchParams({ since });
  if (includeTests) qs.set("include_tests", "1");
  return api<UsageReport>("GET", `/v1/report?${qs}`);
}

/** `hub report [--since 7d] [--include-tests] [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        since: { type: "string", default: "7d" },
        "include-tests": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  try {
    const report = await fetchReport(values.since!, values["include-tests"]!);
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else {
      for (const line of formatReport(report)) console.log(line);
      // The server's weekly model check, when this machine has a recent one.
      const check = readLatestCheck();
      if (check) for (const line of ["", ...formatCheck(check)]) console.log(line);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
