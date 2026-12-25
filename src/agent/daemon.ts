import {
  appendFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { arch as osArch, hostname as osHostname, platform } from "node:os";
import { join } from "node:path";
import type { ConfigResponse, HealthCheckRequest, HeartbeatResponse, Os } from "../shared/api.ts";
import { api, HubClientError } from "../shared/client.ts";
import { currentOs } from "../shared/os.ts";
import { privateDataDir } from "../shared/paths.ts";
import { BUILD } from "../version.ts";
import { createAutoUpdater, restartMode, type AutoUpdateOptions } from "./autoupdate.ts";
import { confirmUpdate, sha256File } from "./update.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import { activeRunIds, defaultLaunch, requestCancels, runJobLoop } from "./jobs.ts";
import { apiReporter } from "./exec/supervisor.ts";
import { inboxAutoReceiveEnabled, runInboxLoop } from "./inbox.ts";
import { runIngestLoop, type IngestLogger, type PostIngestFn } from "./ingest.ts";
import { runFoldersLoop } from "./folders.ts";
import { healthLogLine, runHealthCheck, type HealthDeps } from "./health.ts";

const HEARTBEAT_INTERVAL_MS = 15_000;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

export interface RunAgentOptions {
  signal: AbortSignal;
  serverUrl: string;
  token: string;
  dataDir: string;
  intervalMs?: number;
  os?: Os;
  hostname?: string;
  agentVersion?: string;
  /** Injectable clock for log timestamps. */
  now?: () => number;
  /** Overrides the ingest loop's poll interval; tests use a short one. */
  ingestIntervalMs?: number;
  /** Test-only hook to replace the real gzip POST with a stub. */
  ingestPost?: PostIngestFn;
  /** Claim and run dispatched jobs (default true). */
  jobs?: boolean;
  /** Test hooks for the job loop. */
  launchRun?: (id: string) => void;
  claimWaitS?: number;
  reconcileEveryMs?: number;
  /** Receive queued inbox files automatically (default: on unless HUB_INBOX_AUTO_RECEIVE=0). */
  inbox?: boolean;
  /** Test hook: the inbox loop's normal interval. */
  inboxIntervalMs?: number;
  /** How long shutdown waits for the ingest loop (default 10 s). */
  shutdownWaitMs?: number;
  /** Self-update (only acts on heartbeats that carry dist_sums); tests override the install and its effects. */
  autoUpdate?: Partial<Omit<AutoUpdateOptions, "serverUrl" | "dataDir" | "exit" | "log" | "now">>;
  /** Health checks the server asks for (default on); tests replace the commands and disk probe, or pass false. */
  health?: HealthDeps | false;
}

interface CachedHarnesses {
  node?: { harnesses?: Record<string, Record<string, unknown>>; run_path?: string[] } | null;
}

/**
 * Runs the health check the server asked for and reports it. Never throws: a failure is logged and
 * the server offers the check again later.
 */
async function healthCheck(
  req: HealthCheckRequest,
  options: RunAgentOptions,
  deps: HealthDeps,
  log: (level: "info" | "error", msg: string) => void,
): Promise<void> {
  try {
    let cached: CachedHarnesses = {};
    try {
      cached = JSON.parse(readFileSync(join(options.dataDir, "config-cache.json"), "utf8")) as CachedHarnesses;
    } catch {
      // no cache yet: every harness reports itself missing from hub.yaml
    }
    const report = await runHealthCheck(
      req,
      {
        dataDir: options.dataDir,
        agentVersion: options.agentVersion ?? BUILD,
        harnesses: cached.node?.harnesses ?? {},
        pathPrepend: cached.node?.run_path ?? [],
      },
      deps,
    );
    log("info", healthLogLine(report));
    await api("POST", "/v1/health", report, { serverUrl: options.serverUrl, token: options.token });
  } catch (err) {
    log("error", `health check failed: ${(err as Error).message}`);
  }
}

export { acquireLock, releaseLock } from "./lock.ts";

/** Appends one log line, rotating agent.log -> agent.log.1 past 5 MB. Used on windows (no console). */
export function writeAgentLogLine(dataDir: string, line: string): void {
  mkdirSync(dataDir, { recursive: true });
  const logPath = join(dataDir, "agent.log");
  if (existsSync(logPath) && statSync(logPath).size > LOG_ROTATE_BYTES) {
    const rotated = join(dataDir, "agent.log.1");
    if (existsSync(rotated)) rmSync(rotated);
    renameSync(logPath, rotated);
  }
  appendFileSync(logPath, line + "\n");
}

function log(dataDir: string, now: () => number, level: "info" | "error", msg: string): void {
  const line = `${new Date(now()).toISOString()} ${level} ${msg}`;
  console.log(line);
  if (platform() === "win32") writeAgentLogLine(dataDir, line);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
  });
}

/** Twice what the check's own time limits add up to. */
export function healthRunLimitMs(req: Pick<HealthCheckRequest, "harnesses" | "canary_timeout_seconds">): number {
  return 2 * (Math.max(1, req.harnesses.length) * (req.canary_timeout_seconds + 60) + 60) * 1000;
}

/** Waits for `p`, but no longer than `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/**
 * The agent's main loop: acquire the single-instance lock, then every
 * `intervalMs` (default 15s) send a heartbeat, refreshing the cached
 * config whenever config_version changes. Returns the process exit
 * code: 0 on a clean stop (signal aborted), 77 if the token was
 * revoked (401), 1 if another instance already holds the lock.
 */
export async function runAgent(options: RunAgentOptions): Promise<number> {
  const now = options.now ?? Date.now;
  privateDataDir(options.dataDir);
  const lockPath = join(options.dataDir, "agent.lock");

  if (!acquireLock(lockPath)) {
    log(options.dataDir, now, "error", "another hub agent instance is already running");
    return 1;
  }

  const ingestController = new AbortController();
  const onOuterAbort = () => ingestController.abort();
  options.signal.addEventListener("abort", onOuterAbort, { once: true });
  const ingestLog: IngestLogger = (level, msg) => log(options.dataDir, now, level, `ingest: ${msg}`);
  const ingestPromise = runIngestLoop({
    signal: ingestController.signal,
    serverUrl: options.serverUrl,
    token: options.token,
    dataDir: options.dataDir,
    intervalMs: options.ingestIntervalMs,
    now,
    log: ingestLog,
    post: options.ingestPost,
  }).catch((err) => {
    // The ingest loop already catches per-tick errors; this only fires on
    // a truly unexpected crash, and must never take down the heartbeat.
    log(options.dataDir, now, "error", `ingest loop crashed: ${(err as Error).message}`);
  });

  const jobLog = (level: "info" | "error", msg: string) => log(options.dataDir, now, level, `jobs: ${msg}`);
  const jobsPromise =
    options.jobs === false
      ? Promise.resolve()
      : runJobLoop({
          signal: ingestController.signal,
          serverUrl: options.serverUrl,
          token: options.token,
          dataDir: options.dataDir,
          reporter: apiReporter(options.serverUrl, options.token),
          log: jobLog,
          now,
          launch: options.launchRun ?? defaultLaunch(options.dataDir, jobLog),
          claimWaitS: options.claimWaitS,
          reconcileEveryMs: options.reconcileEveryMs,
        }).catch((err) => jobLog("error", `job loop stopped: ${(err as Error).message}`));

  const inboxLog = (level: "info" | "error", msg: string) => log(options.dataDir, now, level, msg);
  const inboxPromise =
    (options.inbox ?? inboxAutoReceiveEnabled())
      ? runInboxLoop({
          signal: ingestController.signal,
          serverUrl: options.serverUrl,
          token: options.token,
          dataDir: options.dataDir,
          log: inboxLog,
          now,
          intervalMs: options.inboxIntervalMs,
        }).catch((err) => inboxLog("error", `inbox loop stopped: ${(err as Error).message}`))
      : Promise.resolve();

  const foldersPromise =
    options.jobs === false
      ? Promise.resolve()
      : runFoldersLoop({
          signal: ingestController.signal,
          serverUrl: options.serverUrl,
          token: options.token,
          dataDir: options.dataDir,
          log: (level, msg) => log(options.dataDir, now, level, `folders: ${msg}`),
        }).catch((err) => log(options.dataDir, now, "error", `folders loop stopped: ${(err as Error).message}`));

  // Set when an update is in place and the agent should exit for the new build.
  let exitCode: number | null = null;
  const updateStop = new AbortController();
  const loopSignal = AbortSignal.any([options.signal, updateStop.signal]);
  const execPath = options.autoUpdate?.execPath ?? process.execPath;
  const os = options.autoUpdate?.os ?? process.platform;
  // What this process runs, hashed now: by the first heartbeat the file at execPath may be a newer
  // build (`hub update`). On Linux /proc/self/exe is the running image even after a swap.
  const imagePath = options.autoUpdate?.execPath === undefined && os === "linux" ? "/proc/self/exe" : execPath;
  const runningSha = sha256File(imagePath).catch(() => null);
  const updater = createAutoUpdater({
    serverUrl: options.serverUrl,
    dataDir: options.dataDir,
    execPath,
    os,
    arch: options.autoUpdate?.arch ?? osArch(),
    restart: options.autoUpdate && "restart" in options.autoUpdate ? (options.autoUpdate.restart ?? null) : restartMode(),
    launchHelper: options.autoUpdate?.launchHelper,
    fetchImpl: options.autoUpdate?.fetchImpl,
    smoke: options.autoUpdate?.smoke,
    exit: (code) => {
      exitCode = code;
      updateStop.abort();
    },
    log: (level, msg) => log(options.dataDir, now, level, msg),
    now,
  });

  let healthRun: Promise<void> | null = null;
  try {
    let lastConfigVersion: string | undefined;
    let confirmed = false;
    // Until the server has seen a heartbeat from this process, it's told the agent just started (a health check is due).
    let started = false;
    const interval = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;

    while (!loopSignal.aborted) {
      try {
        const hb = await api<HeartbeatResponse>(
          "POST",
          "/v1/heartbeat",
          {
            agent_version: options.agentVersion ?? BUILD,
            os: options.os ?? currentOs(),
            hostname: options.hostname ?? osHostname(),
            active_runs: activeRunIds(options.dataDir),
            ...(started ? {} : { health_start: true }),
          },
          { serverUrl: options.serverUrl, token: options.token },
        );
        started = true;
        if (hb.cancel?.length) requestCancels(options.dataDir, hb.cancel, jobLog);
        log(options.dataDir, now, "info", `heartbeat ok (config_version=${hb.config_version})`);
        if (!confirmed) {
          try {
            const id = await confirmUpdate(options.dataDir, execPath, os, await runningSha);
            confirmed = true;
            if (id) log(options.dataDir, now, "info", `update ${id}: confirmed, running the new build`);
          } catch (err) {
            // Tried again on the next heartbeat; the helper is waiting for it.
            log(options.dataDir, now, "error", `update: confirming failed: ${(err as Error).message}`);
          }
        }
        if (typeof hb.dist_sums === "string") updater.offer(hb.dist_sums);

        if (hb.config_version !== lastConfigVersion) {
          const cfg = await api<ConfigResponse>("GET", "/v1/config", undefined, {
            serverUrl: options.serverUrl,
            token: options.token,
          });
          writeFileSync(join(options.dataDir, "config-cache.json"), JSON.stringify(cfg, null, 2));
          lastConfigVersion = hb.config_version;
          log(options.dataDir, now, "info", "config cache updated");
        }
        // In the background, one at a time: a canary can take a minute and the heartbeat must go on.
        if (hb.health && options.health !== false && !healthRun) {
          // Given up on at some point whatever happens in it, or this node would never check again.
          healthRun = within(healthCheck(hb.health, options, options.health ?? {}, (level, msg) => log(options.dataDir, now, level, msg)), healthRunLimitMs(hb.health)).finally(() => {
            healthRun = null;
          });
        }
      } catch (err) {
        if (err instanceof HubClientError && err.message.includes("token rejected")) {
          log(options.dataDir, now, "error", "token revoked");
          return 77;
        }
        log(options.dataDir, now, "error", `heartbeat failed: ${(err as Error).message}`);
      }

      await sleep(interval, loopSignal);
    }
    return exitCode ?? 0;
  } finally {
    await updater.stop();
    if (healthRun) await within(healthRun, 2_000);
    ingestController.abort();
    // Capped: an ingest POST in flight isn't cancelled, and an agent exiting for an update must
    // actually exit (the cursor only advances on the hub's ack, so nothing is lost).
    await within(ingestPromise, options.shutdownWaitMs ?? 10_000);
    // Don't sit out a claim long-poll: a job handed out as we exit has no
    // spool, so its lease lapses and the hub queues it again.
    // A download in flight finishes in the background; its receipt is idempotent on the next start.
    await within(inboxPromise, 2_000);
    await within(foldersPromise, 2_000);
    await Promise.race([jobsPromise, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    options.signal.removeEventListener("abort", onOuterAbort);
    releaseLock(lockPath);
  }
}
