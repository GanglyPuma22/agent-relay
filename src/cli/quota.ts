import { parseArgs } from "node:util";
import type { QuotaPoolStatus, QuotaResponse, QuotaSetRequest } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { formatLocalTime } from "./search.ts";

const USAGE = `usage: hub quota [--json]
       hub quota set <pool> [--for <30m|2h|1d> | --until <time>] [--reason <text>]
       hub quota clear <pool>
  A pool is the account a target draws on ("codex", "claude", "openclaw:<provider>"; see hub targets).
  While a pool is limited, new runs go to their target's fallback instead.
  clear also forgets its readings; they come back with the pool's next use.`;

/** "30m" / "2h" / "1d" -> ms, or undefined. */
export function parseSpan(text: string): number | undefined {
  const m = /^([0-9]{1,4})([mhd])$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (n <= 0) return undefined;
  return n * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

export function formatPool(p: QuotaPoolStatus): string[] {
  const head =
    p.state === "limited"
      ? `limited${p.until ? ` until ${formatLocalTime(p.until)}` : ""}${p.reason ? ` (${p.reason})` : ""}`
      : p.state;
  const windows = p.windows
    .map((w) => `${Math.round(w.used_pct)}% of ${w.window}${w.resets_at ? ` (resets ${formatLocalTime(w.resets_at)})` : ""}`)
    .join(" · ");
  const lines = [`${p.pool.padEnd(22)} ${head}`];
  if (windows) lines.push(`  ${windows}`);
  if (p.targets.length) lines.push(`  targets: ${p.targets.join(", ")}`);
  return lines;
}

async function listCmd(json: boolean): Promise<number> {
  const res = await api<QuotaResponse>("GET", "/v1/quota");
  if (json) {
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }
  if (res.pools.length === 0) {
    console.log("no pools (no dispatch targets configured)");
    return 0;
  }
  for (const p of res.pools) for (const line of formatPool(p)) console.log(line);
  console.log(`(near = a window at ${res.near_pct}% or more; readings come from runs and, for Codex, from every session)`);
  return 0;
}

/** `hub quota [set|clear]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        for: { type: "string" },
        until: { type: "string" },
        reason: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [sub, pool, ...extra] = positionals;
  try {
    if (!sub || sub === "list") return await listCmd(values.json);
    if ((sub !== "set" && sub !== "clear") || !pool || extra.length) {
      console.error(USAGE);
      return 2;
    }
    let req: QuotaSetRequest;
    if (sub === "clear") {
      req = { state: "ok" };
    } else {
      if (values.for !== undefined && values.until !== undefined) {
        console.error("use --for or --until, not both");
        return 2;
      }
      let until: number | undefined;
      if (values.for !== undefined) {
        const span = parseSpan(values.for);
        if (span === undefined) {
          console.error(`invalid --for: "${values.for}" (e.g. 30m, 2h, 1d)`);
          return 2;
        }
        until = Date.now() + span;
      } else if (values.until !== undefined) {
        until = Date.parse(values.until);
        if (!Number.isFinite(until)) {
          console.error(`invalid --until: "${values.until}" (e.g. 2026-09-27T01:15)`);
          return 2;
        }
      }
      req = { state: "limited", until, reason: values.reason };
    }
    const status = await api<QuotaPoolStatus>("POST", `/v1/quota/${encodeURIComponent(pool)}`, req);
    if (values.json) console.log(JSON.stringify(status, null, 2));
    else for (const line of formatPool(status)) console.log(line);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
