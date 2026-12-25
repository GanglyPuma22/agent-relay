import { parseArgs } from "node:util";
import { isRunProfile, type RouteDecision, type RunProfile } from "../shared/api.ts";
import { api } from "../shared/client.ts";

const USAGE = `usage: hub route "<task>" [--repo <name>] [--profile read|research|edit] [--json]
  Where the router would send the task and which model tier the model gate would pick, and why;
  nothing is run. (hub d without --to routes for real.)`;

const pct = (p: number | null): string => (p === null ? "—" : `${Math.round(p * 100)}%`);

/** The decision for people: the reason, the ranked options (`top` = how many), and with `full`, the rest. */
export function formatDecision(d: RouteDecision, opts: { top?: number; full?: boolean } = {}): string[] {
  const lines = [`router: ${d.reason}`];
  const shown = opts.top !== undefined && !opts.full ? d.ranked.slice(0, opts.top) : d.ranked;
  shown.forEach((o, i) => {
    const flags = [o.node_online ? undefined : "offline", o.pool_state === "near" ? "quota near its limit" : undefined].filter(Boolean);
    lines.push(`  ${i + 1}) ${o.target.padEnd(19)} ${pct(o.p).padStart(4)}${flags.length ? `  (${flags.join(", ")})` : ""}`);
  });
  if (d.p_owner !== null && (opts.full || d.p_owner >= 0.05)) lines.push(`     needs the owner ${pct(d.p_owner).padStart(4)}`);
  if (opts.full) {
    if (d.confirm_rule) lines.push(`  always-ask rule: ${d.confirm_rule}`);
    for (const x of d.excluded) lines.push(`  not offered: ${x.target} (${x.reason})`);
    const cost = d.cost === null ? "" : ` · $${d.cost.toFixed(6)}`;
    lines.push(
      `  ${d.classifier} · confidence ${pct(d.confidence)} (runs on its own at ${pct(d.auto_run_at)})` +
        `${d.latency_ms === null ? "" : ` · ${d.latency_ms} ms`}${cost} · decision ${d.id}`,
    );
  }
  return lines;
}

/** `hub route "<task>" [--repo] [--profile] [--json]` */
export async function run(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { repo: { type: "string" }, profile: { type: "string" }, json: { type: "boolean", default: false } },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    console.error(USAGE);
    return 2;
  }
  if (values.profile !== undefined && !isRunProfile(values.profile)) {
    console.error(`invalid --profile: "${values.profile}" (must be read, research or edit)`);
    return 2;
  }
  try {
    const decision = await api<RouteDecision>("POST", "/v1/route", {
      prompt,
      repo: values.repo,
      profile: values.profile as RunProfile | undefined,
      explain: true,
    });
    if (values.json) console.log(JSON.stringify(decision, null, 2));
    else {
      console.log(decision.action === "run" ? `would run on ${decision.target}` : "would ask");
      for (const line of formatDecision(decision, { full: true })) console.log(line);
      const g = decision.model_gate;
      if (g) {
        console.log(`model gate: ${g.tier} tier · ${g.reason}`);
        console.log(`  ${g.classifier} · p(worker) ${pct(g.p_worker)}${g.latency_ms === null ? "" : ` · ${g.latency_ms} ms`} · decision ${g.id}`);
      }
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
