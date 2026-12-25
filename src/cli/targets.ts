import type { TargetInfo, TargetsResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { describeLoad } from "../shared/load.ts";
import { formatLocalTime } from "./search.ts";

const USAGE = `usage: hub targets [--json]
  Where hub d can send work: each target's models, profile, time limit, quota pool, and fallbacks,
  how busy its machine is, and which one has the most room now; then the repos --repo takes and the machines that have them.
  Pick a model with --to node:harness:model (or --model), or a tier with --tier; otherwise the model gate picks the tier.`;

export function formatTarget(t: TargetInfo): string[] {
  const flags = [
    t.enabled ? undefined : "disabled",
    t.node_online ? "online" : "offline",
    t.allowed ? undefined : "not allowed from this node",
  ].filter(Boolean);
  const pool =
    t.pool_state === "ok"
      ? t.pool
      : `${t.pool} ${t.pool_state}${t.pool_state === "limited" && t.pool_until ? ` until ${formatLocalTime(t.pool_until)}` : ""}`;
  const lines = [`${t.target.padEnd(18)} ${flags.join(", ")}`];
  if (t.tiers) {
    lines.push(`  top:      ${t.tiers.top.join(" → ")}`);
    lines.push(`  worker:   ${(t.tiers.worker ?? t.tiers.top).join(" → ")}${t.models ? ` (allowed: ${t.models.join(", ")})` : ""}${t.tiers.worker_effort ? ` · effort ${t.tiers.worker_effort}` : ""}`);
  } else {
    lines.push(`  model:    ${t.default_model ?? "harness default"}${t.models ? ` (allowed: ${t.models.join(", ")})` : " (any)"}`);
  }
  if (t.default_effort) lines.push(`  effort:   ${t.default_effort} unless --effort says otherwise`);
  lines.push(`  profile:  up to ${t.max_profile} · ${t.timeout_minutes} min${t.max_timeout_minutes > t.timeout_minutes ? ` (--timeout up to ${t.max_timeout_minutes})` : ""} · pool ${pool}`);
  if (t.load) lines.push(`  now:      ${describeLoad(t.load)}`);
  if (t.fallback.length) lines.push(`  fallback: ${t.fallback.join(" → ")}`);
  if (t.note) lines.push(`  note:     ${t.note}`);
  return lines;
}

export function formatRepos(repos: NonNullable<TargetsResponse["repos"]>): string[] {
  if (!repos.length) return [];
  const wide = Math.max(...repos.map((r) => r.name.length));
  const means = { worktree: "read or edit, --base takes pr:N or a branch", readonly: "read only, as it is there", forbidden: "not for dispatch" };
  return ["repos (hub d --repo <name>)", ...repos.map((r) => `  ${r.name.padEnd(wide)}  ${r.nodes.join(", ") || "no machine"} · ${means[r.policy]}`)];
}

/** `hub targets [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const json = args.includes("--json");
  if (args.some((a) => a !== "--json")) {
    console.error(USAGE);
    return 2;
  }
  try {
    const res = await api<TargetsResponse>("GET", "/v1/targets");
    if (json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    for (const s of res.services ?? []) console.log(`${s.target.padEnd(18)} service · outbound poll/claim/respond (hub service --help)`);
    if (res.targets.length === 0 && !res.services?.length) {
      console.log("no dispatch targets configured (hub.yaml targets:)");
      return 0;
    }
    for (const t of res.targets) for (const line of formatTarget(t)) console.log(line);
    if (res.suggested) console.log(`most room now: ${res.suggested.target} (${res.suggested.reason})`);
    for (const line of formatRepos(res.repos ?? [])) console.log(line);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
