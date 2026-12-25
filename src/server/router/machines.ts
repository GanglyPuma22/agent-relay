/**
 * How busy each machine is, and which target suits a job best right now. Plain rules, no model:
 * first what a target can't take (its own settings, login, usage, a free slot, memory, disk), then a
 * score. `hub targets` shows both, with the first one as its suggestion.
 */
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../../config/schema.ts";
import type { MachineLoad } from "../../shared/api.ts";
import { targetDown } from "../health.ts";
import type { MachineStatus } from "../machine-status.ts";
import { describePool, poolFor, poolStatus } from "../quota.ts";
import { defaultModelOf, hostJobs, mayDispatch, nodeOnline, refusal, scrub } from "../runs.ts";

const GiB = 1024 ** 3;
/** A reading may be this old here: samplers send one every few seconds, and one lost post says nothing. */
export const LOAD_MAX_AGE_MS = 15_000;
const MIN_FREE_MEMORY = 2 * GiB;
/** Slots assumed for a computer without a `rules.host_run_capacity` entry, only to compare it with others. */
const USUAL_SLOTS = 3;
/** A machine with less memory than this is `light` unless hub.yaml says otherwise. */
const LIGHT_UNDER_GIB = 8;

const hostOf = (config: HubConfig, node: string): string => config.nodes[node]?.physical_host ?? node;

/** The node whose reading covers the whole computer: Windows when its WSL guest is listed too. */
function hardwareNode(config: HubConfig, node: string): string {
  if (config.nodes[node]?.os === "windows") return node;
  const windows = Object.keys(config.nodes).filter((n) => config.nodes[n]!.os === "windows" && hostOf(config, n) === hostOf(config, node));
  return windows.length === 1 ? windows[0]! : node;
}

const systemDisk = (disks: { name: string; total: number; free: number }[]) =>
  disks.find((d) => d.name === "C:" || d.name === "/" || d.name === "/ (WSL)");

/** The computer `node` runs on: Hub's own jobs from its records, the rest from readings under 15 s old. */
export function machineLoad(db: Database, config: HubConfig, status: MachineStatus | undefined, node: string): MachineLoad {
  const jobs = hostJobs(db, config, node);
  const reading = status?.routingSample(hardwareNode(config, node), LOAD_MAX_AGE_MS);
  const s = reading?.snapshot;
  let others: number | null = null;
  for (const name of Object.keys(config.nodes)) {
    if (hostOf(config, name) !== jobs.host) continue;
    const n = status?.routingSample(name, LOAD_MAX_AGE_MS).sessions?.other_working;
    if (n !== undefined) others = (others ?? 0) + n;
  }
  const disk = s && systemDisk(s.disks);
  return {
    host: jobs.host,
    hub_jobs: jobs.count,
    slots: jobs.limit ?? null,
    other_sessions: others,
    cpu: s ? s.cpu : null,
    free_memory_gib: s ? Math.round(((s.mem_total - s.mem_used) / GiB) * 10) / 10 : null,
    free_disk_gib: disk ? Math.round(disk.free / GiB) : null,
    memory_gib: s ? Math.round(s.mem_total / GiB) : null,
    memory_use: s ? Math.round((s.mem_used / s.mem_total) * 100) : null,
    disk_low: disk ? disk.free < Math.min(10 * GiB, disk.total / 10) : null,
  };
}

const isLight = (config: HubConfig, node: string, l: MachineLoad): boolean =>
  config.nodes[node]?.light ?? (l.memory_gib !== null && l.memory_gib < LIGHT_UNDER_GIB);

/** Lower is better. What isn't known costs points and never rules a machine out. */
function score(config: HubConfig, node: string, l: MachineLoad, near: boolean): number {
  const busy = (l.hub_jobs + (l.other_sessions ?? 0)) / (l.slots ?? USUAL_SLOTS);
  return (
    0.6 * busy +
    0.25 * (l.cpu === null ? 0.7 : l.cpu / 100) +
    0.15 * (l.memory_use === null ? 0.7 : l.memory_use / 100) +
    (l.other_sessions === null ? 0.1 : 0) +
    (near ? 0.3 : 0) +
    (config.nodes[node]?.always_on ? 0 : 0.1) +
    (isLight(config, node, l) ? 10 : 0)
  );
}

export interface Ranked { target: string; load: MachineLoad; score: number }
export interface Ranking {
  /** Best first. */
  ranked: Ranked[];
  excluded: { target: string; reason: string; full?: true }[];
}

/**
 * The targets that could take `body` (a dispatch request without `to`) from `requester` now.
 * `harnesses`: the agents to choose among. `small`: a simple job that only reads, which a `light` machine takes too.
 */
export function rankTargets(
  db: Database,
  config: HubConfig,
  status: MachineStatus | undefined,
  requester: string,
  body: Record<string, unknown>,
  want: { harnesses: readonly string[]; small?: boolean },
  now: number,
): Ranking {
  const out: Ranking = { ranked: [], excluded: [] };
  for (const [to, t] of Object.entries(config.targets ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const [node, harness] = to.split(":") as [string, string];
    if (!want.harnesses.includes(harness)) continue;
    // Someone else's machine is never a candidate, nor named as one that was left out.
    if (config.team && !mayDispatch(config, requester, to)) continue;
    const skip = (reason: string, full?: true) => out.excluded.push({ target: to, reason, ...(full ? { full } : {}) });
    const refused = refusal(config, requester, to, body);
    // Naming a target by hand needs no description; being picked does, so a machine can be kept out by leaving it off.
    if (!t.description) { skip("no description in hub.yaml, so Hub never picks it"); continue; }
    if (refused) { skip(refused); continue; }
    if (!nodeOnline(db, config, node, now)) { skip("offline"); continue; }
    const down = targetDown(db, config, to, now);
    if (down) { skip(`down in hub health: ${scrub(config, down.reason)}`); continue; }
    const pool = poolStatus(db, config, poolFor(config, to, typeof body.model === "string" && body.model ? body.model : defaultModelOf(t)), now);
    if (pool.state === "limited") { skip(describePool(pool, now)); continue; }
    const load = machineLoad(db, config, status, node);
    if (load.slots !== null && load.hub_jobs >= load.slots) { skip(`${load.host} is full (${load.hub_jobs} of ${load.slots} slots busy)`, true); continue; }
    if (isLight(config, node, load)) {
      if (!want.small) { skip("a light machine: Hub gives it only simple jobs that read"); continue; }
      if (load.hub_jobs > 0) { skip("a light machine that has a job already", true); continue; }
    }
    if (load.free_memory_gib !== null && load.free_memory_gib * GiB < MIN_FREE_MEMORY) { skip(`${load.host} has under 2 GiB of free memory`, true); continue; }
    if (load.disk_low) { skip(`${load.host}'s system disk is nearly full (${load.free_disk_gib} GiB free)`); continue; }
    out.ranked.push({ target: to, load, score: score(config, node, load, pool.state === "near") });
  }
  out.ranked.sort((a, b) => a.score - b.score || a.target.localeCompare(b.target));
  return out;
}
