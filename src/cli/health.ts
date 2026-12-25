import type { HealthResponse, HealthSummary } from "../shared/api.ts";
import { api } from "../shared/client.ts";

const USAGE = `usage: hub health [--json] [--history <node:harness|node>]
       hub health run [<node>]
  Whether each target still works: every online node checks its harnesses (CLI found, version,
  logged in, a one-call "Reply with exactly: ok" canary) and itself (free disk, build vs the
  server's) when its agent starts and every health.interval_hours (default 6). Claude targets also
  show when their login ends. The server adds what it sees itself: uploads paused for want of disk,
  and the machines and backups hub.yaml asks it to watch (health.expect_online, health.backups).
  run: check now (each node picks it up on its next heartbeat, within ~15 s; results in a minute or two).
  Canaries are not runs: they never show in hub runs or hub report.`;

export function ago(ms: number, now: number): string {
  const sec = Math.max(0, Math.round((now - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

function short(text: string | null, max: number): string {
  if (!text) return "no reason given";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * `hub status`'s one health line, e.g. `health: 9 ok, 1 down (laptop:claude: OAuth expired, 3h ago)`.
 * The parenthesis names the worst problems (down first, then degraded; at most two, then "+N more").
 */
export function formatHealthLine(h: HealthSummary | undefined, now: number): string {
  if (!h) return "health: unknown (server predates hub health)";
  const total = h.ok + h.degraded + h.down;
  if (total === 0) return "health: no checks yet (hub health run)";
  const counts = [`${h.ok} ok`, h.degraded ? `${h.degraded} degraded` : null, h.down ? `${h.down} down` : null].filter(Boolean).join(", ");
  if (!h.problems.length) return `health: ${counts}`;
  const shown = h.problems.slice(0, 2).map((p) => `${p.target}: ${short(p.reason, 60)}, ${ago(p.since_at, now)}`);
  const more = h.problems.length > 2 ? `; +${h.problems.length - 2} more` : "";
  return `health: ${counts} (${shown.join("; ")}${more})`;
}

function table(rows: Record<string, string>[]): string[] {
  const headers = Object.keys(rows[0]!);
  const widths = headers.map((h) => Math.max(h.length, ...rows.map((r) => r[h]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(headers), ...rows.map((r) => line(headers.map((h) => r[h]!)))];
}

/** The detail table: one row per checked target, grouped by node. */
export function formatHealthTable(res: HealthResponse): string[] {
  const out = [`health checks ${res.enabled ? `every ${res.interval_hours}h and on agent start` : "off (hub health run still works)"}`];
  const offline = res.nodes.filter((n) => !n.online).map((n) => n.node);
  if (offline.length) out.push(`offline (their results are as of their last check): ${offline.join(", ")}`);
  if (!res.targets.length) return [...out, "no checks yet: hub health run"];
  out.push("");
  out.push(
    ...table(
      res.targets.map((t) => {
        const d = t.detail;
        const canary = d.canary && d.canary !== "skipped" ? `canary ${d.canary}${typeof d.canary_ms === "number" ? ` ${(d.canary_ms / 1000).toFixed(1)}s` : ""}` : "no canary";
        const ends = typeof d.expires_at === "number" ? new Date(d.expires_at).toISOString().slice(0, 10) : "?";
        const info = t.kind === "login" ? `login ends ${typeof d.ends_from === "number" ? `between ${new Date(d.ends_from).toISOString().slice(0, 10)} and ${ends}` : `around ${ends}`}${d.method === "hub_token" ? " (hub claude-token)" : ""}` : t.kind === "watch" ? "seen by the server" : t.kind === "node" ? [`disk ${d.disk_free_gib ?? "?"} GiB free`, d.agent_version ?? "?", d.note ? `(${d.note})` : null].filter(Boolean).join(" · ") : [d.version, canary].filter(Boolean).join(" · ");
        const n = t.notice;
        const notice = !n ? "-" : n.state === "retrying" ? `unsent, ${n.failures} failed${n.error ? `: ${n.error}` : ""}` : n.state;
        return {
          TARGET: t.target,
          STATE: t.state,
          SINCE: ago(t.since_at, res.now),
          CHECKED: ago(t.checked_at, res.now),
          DETAIL: String(info),
          NOTICE: notice,
          REASON: t.reason ?? "-",
        };
      }),
    ),
  );
  if (res.history) {
    out.push("", "HISTORY");
    if (!res.history.length) out.push("(none in the last 30 days)");
    for (const h of res.history) out.push(`${ago(h.checked_at, res.now).padEnd(9)} ${h.state.padEnd(8)} ${h.trigger.padEnd(8)} ${h.reason ?? ""}`.trimEnd());
  }
  return out;
}

/** `hub health [--json] [--history <target>]`, `hub health run [<node>]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (args[0] === "run") {
      const rest = args.slice(1);
      if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) {
        console.error(USAGE);
        return 2;
      }
      const res = await api<{ requested: string[] }>("POST", "/v1/health/run", rest[0] ? { node: rest[0] } : {});
      console.log(`asked ${res.requested.join(", ")} to check now (on the next heartbeat). See the results in a minute or two: hub health`);
      return 0;
    }
    let json = false;
    let history: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--json") json = true;
      else if (a === "--history" && args[i + 1]) history = args[++i];
      else {
        console.error(USAGE);
        return 2;
      }
    }
    const res = await api<HealthResponse>("GET", `/v1/health${history ? `?target=${encodeURIComponent(history)}` : ""}`);
    if (json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    for (const line of formatHealthTable(res)) console.log(line);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
