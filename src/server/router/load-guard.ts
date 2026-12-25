import type { Database } from "bun:sqlite";
import type { HubConfig } from "../../config/schema.ts";
import type { MachineStatus } from "../machine-status.ts";
import { hostCapacityError, hostSlots } from "../runs.ts";

const GiB = 1024 ** 3;
const MAX_CPU_PERCENT = 85;
const MIN_FREE_MEMORY = 2 * GiB;
const MIN_FREE_DISK = 10 * GiB;

export function loadHoldReason(
  db: Database,
  config: HubConfig,
  status: MachineStatus | undefined,
  target: string,
): string | undefined {
  const node = target.split(":")[0]!;
  const settings = config.nodes[node];
  if (!settings) return `${node} is missing from the configured fleet`;
  const host = settings.physical_host ?? node;
  if (!Object.hasOwn(config.rules?.host_run_capacity ?? {}, host)) {
    return `${host} has no configured Hub run capacity`;
  }
  const full = hostCapacityError(db, config, node);
  if (full) return full.message;

  // Windows samples cover the physical machine when the selected target is WSL.
  // Check the guest as well because its environment can have a tighter limit.
  // The samples are never added together.
  const windows = Object.entries(config.nodes).filter(([name, cfg]) =>
    (cfg.physical_host ?? name) === host && cfg.os === "windows",
  );
  if (settings.os !== "windows" && windows.length > 1) {
    return `${host} has multiple Windows environments and no unambiguous physical sample`;
  }
  const physical = windows[0]?.[0] ?? node;
  const sources = settings.os === "windows" || physical === node ? [node] : [physical, node];

  for (const source of sources) {
    const reading = status?.routingSample(source);
    const sample = reading?.snapshot;
    if (!sample) return `${source} machine telemetry is ${reading?.telemetry ?? "missing"}`;
    if (source === node && !reading.online) return `${source} target heartbeat is offline or missing`;
    const os = config.nodes[source]!.os;
    const diskName = os === "windows" ? "C:" : "/";
    const disk = sample.disks.find((entry) => entry.name === diskName || (os === "linux" && entry.name === "/ (WSL)"));
    if (sample.os !== os || !disk) return `${source} machine telemetry is incomplete (OS or ${diskName} storage)`;
    if (sample.cpu >= MAX_CPU_PERCENT) return `${source} CPU is busy (${sample.cpu}%)`;
    if (sample.mem_total - sample.mem_used < MIN_FREE_MEMORY) return `${source} has under 2 GiB of free memory`;
    if (disk.free < MIN_FREE_DISK) return `${source} has under 10 GiB free on ${diskName}`;
  }
  const { slots, others, unknown } = sessionsOn(db, config, status, node);
  if (unknown.some((name) => sources.includes(name))) return `${unknown.find((name) => sources.includes(name))} live session signals are incomplete`;
  if (slots.count + others >= slots.limit) return `${host} has ${slots.count + others} active sessions, Hub's jobs included (limit ${slots.limit})`;
  return undefined;
}

/** Work on `node`'s computer, each session once: Hub's jobs from its own records, plus the sessions that aren't Hub's. */
function sessionsOn(db: Database, config: HubConfig, status: MachineStatus | undefined, node: string) {
  const slots = hostSlots(db, config, node)!;
  let others = 0;
  const unknown: string[] = [];
  for (const [name, cfg] of Object.entries(config.nodes)) {
    if ((cfg.physical_host ?? name) !== slots.host) continue;
    const sessions = status?.routingSample(name).sessions;
    if (sessions) others += sessions.other_working;
    else unknown.push(name);
  }
  return { slots, others, unknown };
}

/** Lower is better. Require fresh signals for every sibling for cross-host balancing. */
export function pressure(db: Database, config: HubConfig, status: MachineStatus | undefined, target: string) {
  const node = target.split(":")[0]!;
  if (!hostSlots(db, config, node) || loadHoldReason(db, config, status, target)) return undefined;
  const { slots, others, unknown } = sessionsOn(db, config, status, node);
  if (unknown.length) return undefined;
  let cpu = 0, ram = 0;
  for (const [name, cfg] of Object.entries(config.nodes)) {
    if ((cfg.physical_host ?? name) !== slots.host) continue;
    const sample = status!.routingSample(name).snapshot!;
    cpu = Math.max(cpu, sample.cpu / 100);
    ram = Math.max(ram, 1 - (sample.mem_total - sample.mem_used) / (8 * GiB));
  }
  return 0.6 * (slots.count + others) / slots.limit + 0.25 * cpu + 0.15 * ram;
}
