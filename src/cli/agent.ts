import { existsSync, readFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runAgent as runAgentLoop } from "../agent/daemon.ts";
import { refreshManagedSkillsQuietly } from "../shared/managed-skills.ts";
import { harnessHomesFromConfig } from "../agent/ingest.ts";
import { installLinuxAgent, installWindowsAgent } from "../agent/install.ts";
import { DEFAULT_NEVER_SHIP_PATHS } from "../agent/redact.ts";
import { antigravityAdapter } from "../agent/sources/antigravity.ts";
import { claudeAdapter } from "../agent/sources/claude.ts";
import { markdownAdapter } from "../agent/sources/markdown.ts";
import { codexAdapter } from "../agent/sources/codex.ts";
import { openclawAdapter } from "../agent/sources/openclaw.ts";
import type { SourceAdapter } from "../agent/sources/types.ts";
import { scanHarness, type HarnessScanStats } from "../agent/scan.ts";
import { ConfigError, loadConfig } from "../config/load.ts";
import type { Harness } from "../agent/sources/types.ts";
import { DEFAULT_BACKFILL_DAYS } from "../shared/limits.ts";
import { resolveServerUrl } from "../shared/client.ts";
import { readNodeFile } from "../shared/nodefile.ts";
import { configDir, dataDir } from "../shared/paths.ts";

const USAGE = `usage: hub agent
       hub agent install [--now]
       hub agent scan [--node <name>] [--harness claude|codex|openclaw|antigravity|markdown] [--days N] [--config <path>] [--json]`;

const ADAPTERS: Record<Harness, SourceAdapter> = {
  antigravity: antigravityAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  openclaw: openclawAdapter,
  markdown: markdownAdapter,
};

function runInstall(args: string[]): number {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: hub agent install [--now]");
    return 0;
  }
  const now = args.includes("--now");
  const result = platform() === "win32" ? installWindowsAgent({ now }) : installLinuxAgent({ now });
  console.log(`wrote ${result.path}`);
  for (const cmd of result.commands) console.log(now ? `ran: ${cmd}` : cmd);
  return 0;
}

function printScanTable(stats: HarnessScanStats[]): void {
  for (const s of stats) {
    console.log(`\n${s.harness} (${s.home})`);
    console.log(`  units: ${s.units} (skipped by backfill window: ${s.skippedByBackfill})`);
    console.log(`  sessions by kind: ${JSON.stringify(s.sessionsByKind)}`);
    console.log(`  events by role: ${JSON.stringify(s.eventsByRole)}`);
    console.log(`  unknown types: ${JSON.stringify(s.unknownTypeCounts)}`);
    console.log(`  degraded units: ${s.degradedUnits.length}`);
    for (const d of s.degradedUnits) console.log(`    - ${d.path}: ${d.reason} (keys: ${d.sampleKeys.join(", ")})`);
    console.log(`  raw bytes read: ${s.rawBytesRead}`);
    console.log(`  normalized bytes (post-redaction): ${s.normalizedBytes}`);
    console.log(`  normalized bytes by kind: ${JSON.stringify(s.normalizedBytesByKind)}`);
    console.log(`  estimated index bytes: ${s.estimatedIndexBytes}`);
    console.log(`  wall time: ${s.wallTimeMs}ms`);
  }
}

type ScanConfig = Parameters<typeof harnessHomesFromConfig>[0];
type ScanSource =
  | {
      cfg: ScanConfig;
      ingest: { backfill_days?: number } | null | undefined;
      redact: { extra_patterns?: string[]; never_ship_paths?: string[] } | null | undefined;
    }
  | { exit: number };

/**
 * Where scan learns this node's harness homes: the server's hub.yaml when
 * it's here (or --config), else the slice the running agent cached from
 * the server (<dataDir>/config-cache.json) — enrolled nodes
 * have no hub.yaml of their own.
 */
function loadScanConfig(explicitPath: string | undefined, nodeOpt: string | undefined): ScanSource {
  const configPath = explicitPath ?? join(configDir(), "hub.yaml");
  const cachePath = join(dataDir(), "config-cache.json");
  if (explicitPath === undefined && !existsSync(configPath)) {
    if (!existsSync(cachePath)) {
      console.error(`no ${configPath} and no ${cachePath} - enroll and start the agent once, or pass --config`);
      return { exit: 1 };
    }
    let cfg: ScanConfig;
    try {
      cfg = JSON.parse(readFileSync(cachePath, "utf8")) as ScanConfig;
    } catch {
      console.error(`${cachePath} is unreadable`);
      return { exit: 1 };
    }
    if (!cfg.node) {
      console.error(`${cachePath} has no node section - is this node enrolled?`);
      return { exit: 1 };
    }
    return { cfg, ingest: cfg.ingest, redact: cfg.redact };
  }

  let hubConfig: ReturnType<typeof loadConfig>["config"];
  try {
    hubConfig = loadConfig(configPath).config;
  } catch (err) {
    if (err instanceof ConfigError) for (const issue of err.issues) console.error(issue);
    else console.error(err instanceof Error ? err.message : String(err));
    return { exit: 1 };
  }

  const nodeNames = Object.keys(hubConfig.nodes);
  const nodeName = nodeOpt ?? (nodeNames.length === 1 ? nodeNames[0] : undefined);
  if (!nodeName || !hubConfig.nodes[nodeName]) {
    console.error(
      nodeNames.length === 1
        ? `node "${nodeOpt}" not found in ${configPath}`
        : `multiple nodes in ${configPath} - pass --node <name> (one of: ${nodeNames.join(", ")})`,
    );
    return { exit: 2 };
  }
  const cfg = {
    config_version: "",
    services: null,
    node: { harnesses: hubConfig.nodes[nodeName]!.harnesses as never },
    ingest: hubConfig.ingest ?? null,
    redact: hubConfig.redact ?? null,
  } as ScanConfig;
  return { cfg, ingest: hubConfig.ingest, redact: hubConfig.redact };
}

/** `hub agent scan` — dry run, no network, prints structure/counts/sizes only. */
async function runScan(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      node: { type: "string" },
      harness: { type: "string" },
      days: { type: "string" },
      config: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }

  const source = loadScanConfig(values.config, values.node);
  if ("exit" in source) return source.exit;
  const { ingest, redact } = source;
  const homes = harnessHomesFromConfig(source.cfg);

  const harnessFilter = values.harness as Harness | undefined;
  if (harnessFilter && !(harnessFilter in ADAPTERS)) {
    console.error(`invalid --harness: "${harnessFilter}" (valid: claude, codex, openclaw, antigravity, markdown)`);
    return 2;
  }
  const backfillDays = values.days ? Number(values.days) : (ingest?.backfill_days ?? DEFAULT_BACKFILL_DAYS);
  if (!Number.isFinite(backfillDays) || backfillDays <= 0) {
    console.error(`invalid --days: "${values.days}"`);
    return 2;
  }

  const policy = {
    backfillDays,
    extraPatterns: redact?.extra_patterns ?? [],
    neverShipPaths: [...DEFAULT_NEVER_SHIP_PATHS, ...(redact?.never_ship_paths ?? [])],
  };

  const results: HarnessScanStats[] = [];
  for (const harness of Object.keys(homes) as Harness[]) {
    if (harnessFilter && harness !== harnessFilter) continue;
    const home = homes[harness]!;
    results.push(await scanHarness(harness, ADAPTERS[harness], home, policy, Date.now, { dataDir: dataDir() }));
  }

  if (values.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    printScanTable(results);
  }
  return 0;
}

/** `hub agent` — runs the heartbeat loop until SIGINT/SIGTERM, or 401s out with exit 77. */
export async function run(args: string[]): Promise<number> {
  if (args[0] === "install") return runInstall(args.slice(1));
  if (args[0] === "scan") return runScan(args.slice(1));
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }

  const nodeFile = readNodeFile();
  if (!nodeFile) {
    console.error("not enrolled - run `hub enroll --code <code> --server <url>` first");
    return 1;
  }
  let serverUrl: string;
  try {
    serverUrl = resolveServerUrl();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());

  // A self-update restarts the agent on the new build, so this is where an update rewrites this
  // machine's installed copies of the skills hub generates.
  refreshManagedSkillsQuietly((level, msg) => (level === "error" ? console.error(msg) : console.log(msg)), { examples: false });

  return runAgentLoop({
    signal: controller.signal,
    serverUrl,
    token: nodeFile.token,
    dataDir: dataDir(),
  });
}
