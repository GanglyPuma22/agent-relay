import { parseArgs } from "node:util";
import type { ModelCalls, StatusResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { formatHealthLine } from "./health.ts";

const USAGE = "usage: hub status [--json]";

function relativeTime(ms: number | null, now: number): string {
  if (ms === null) return "never";
  const deltaSec = Math.max(0, Math.round((now - ms) / 1000));
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const min = Math.round(deltaSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  return `${day}d ago`;
}

/** One line per job: its providers in order, and what came of the calls since the server started. */
export function formatModelCalls(calls: ModelCalls, now: number): string[] {
  return calls.map(({ job, providers }) => {
    const each = providers.map((p) => {
      if (!p.answered && !p.failed) return `${p.name} (no calls yet)`;
      const failed = p.failed ? `, ${p.failed} failed, last ${relativeTime(p.last_error_at, now)}: ${p.last_error}` : "";
      return `${p.name} (${p.failing_since === null ? "" : `FAILING since ${relativeTime(p.failing_since, now)}, `}${p.answered} answered${failed})`;
    });
    return `${job}: ${each.join(", then ")}`;
  });
}

function printTable(rows: Record<string, string>[], emptyMessage: string): void {
  if (rows.length === 0) {
    console.log(emptyMessage);
    return;
  }
  const headers = Object.keys(rows[0]!);
  const widths = headers.map((h) => Math.max(h.length, ...rows.map((r) => r[h]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  console.log(line(headers));
  for (const r of rows) console.log(line(headers.map((h) => r[h]!)));
}

/** `hub status [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean", default: false } },
    strict: true,
  });
  try {
    const status = await api<StatusResponse>("GET", "/v1/status");
    if (values.json) {
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }
    const rows = status.nodes.map((n) => ({
      NODE: n.name,
      OS: n.os,
      STATE: n.revoked ? "revoked" : n.online ? "online" : "offline",
      "LAST SEEN": relativeTime(n.last_seen_at, status.now),
      "AGENT VERSION": n.agent_version ?? "-",
    }));
    printTable(rows, "(no nodes enrolled)");

    console.log("");
    const sourceRows = status.sources.map((s) => ({
      NODE: s.node,
      HARNESS: s.harness,
      STATE: s.state,
      "LAST INGEST": relativeTime(s.last_ingest_at, status.now),
      EVENTS: String(s.events_count),
      "LAST ERROR": s.last_error ?? "-",
    }));
    console.log("SOURCES");
    printTable(sourceRows, "(no sources ingested yet)");

    console.log("");
    const e = status.embed;
    console.log(
      e
        ? `SEMANTIC  ${e.model}: ${e.done} embedded, ${e.pending} pending, ${e.failed} failed (${e.indexed} in memory; copies Codex makes stay out)`
        : "SEMANTIC  off (keyword search only)",
    );
    console.log(`ASK       ${status.ask ? "on" : "off"}`);
    if (status.router !== undefined) console.log(`ROUTER    ${status.router ?? "off (hub d needs --to)"}`);
    if (status.model_calls) formatModelCalls(status.model_calls, status.now).forEach((l, i) => console.log(`${i ? "         " : "MODELS   "} ${l}`));
    if (status.dropped_waiting) console.log(`DROPPED   ${status.dropped_waiting} job${status.dropped_waiting === 1 ? "" : "s"} waited too long and need${status.dropped_waiting === 1 ? "s" : ""} your decision: hub runs dropped`);
    console.log(formatHealthLine(status.health, status.now));
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
