/**
 * The agent's dispatch side: long-poll the hub for jobs addressed to this
 * node, hand each to its own detached supervisor (`hub _supervise <id>`),
 * and reconcile what supervisors leave behind.
 *
 * The agent never runs a harness itself, so restarting or upgrading it
 * doesn't touch runs in flight.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ClaimResponse, FetchSpec, JobSpec, NotifySpec, RunNotifiedRequest } from "../shared/api.ts";
import { api, HubClientError } from "../shared/client.ts";
import { isHubProcess, isSameHarnessProcess, killTree, launchDetached, selfCommand } from "./exec/procs.ts";
import { ALIVE_STALE_MS, listSpools, Spool, type ExitRecord, type SpoolSpec } from "./exec/spool.ts";
import { reportFinish, type RunReporter } from "./exec/supervisor.ts";
import { deliverNotify } from "./notify.ts";
import { readRawTranscript } from "./rawfetch.ts";
import { loadSkillWorkerConfig, serveSkillOperation, type SkillWorkerConfig } from "./skill-ops.ts";

export const MAX_CONCURRENT_RUNS = 3;
/** Per-agent capacity; a small runner can queue work without starting three harnesses. */
export function concurrentRunLimit(value = process.env.HUB_MAX_CONCURRENT_RUNS): number {
  if (value === undefined) return MAX_CONCURRENT_RUNS;
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 200) {
    throw new Error("HUB_MAX_CONCURRENT_RUNS must be an integer from 1 to 200");
  }
  return Number(value);
}

const CLAIM_WAIT_S = 25;
/** A spool with no supervisor pid yet is still being launched for this long. */
const LAUNCH_GRACE_MS = 60_000;
const KEEP_REPORTED_MS = 14 * 86_400_000;

export type JobLog = (level: "info" | "error", msg: string) => void;

/** Runs this node still owes the hub an outcome for; heartbeats keep their leases alive. */
export function activeRunIds(dataDir: string): string[] {
  return listSpools(dataDir)
    .filter((s) => !s.has("reported"))
    .map((s) => s.id);
}

function runningCount(dataDir: string): number {
  return listSpools(dataDir).filter((s) => !s.has("reported") && !s.has("exit.json")).length;
}

/** The hub asked to stop these runs; their supervisors watch for the `cancel` file. */
export function requestCancels(dataDir: string, ids: string[], log: JobLog): void {
  for (const id of ids) {
    let spool: Spool;
    try {
      spool = new Spool(dataDir, id);
    } catch {
      continue;
    }
    if (!existsSync(spool.dir) || spool.has("reported") || spool.has("cancel")) continue;
    spool.writeAtomic("cancel", String(Date.now()));
    log("info", `run ${id}: cancel requested`);
  }
}

interface CachedNodeConfig {
  node?: { harnesses?: Record<string, Record<string, unknown>>; run_path?: string[] } | null;
  redact?: { extra_patterns?: string[]; never_ship_paths?: string[] } | null;
}

function readCachedConfig(dataDir: string): CachedNodeConfig | undefined {
  try {
    return JSON.parse(readFileSync(join(dataDir, "config-cache.json"), "utf8")) as CachedNodeConfig;
  } catch {
    return undefined;
  }
}

export interface JobDeps {
  dataDir: string;
  reporter: RunReporter;
  log: JobLog;
  now: () => number;
  /** Starts `hub _supervise <id>`; tests replace it. */
  launch: (id: string) => void;
}

export function defaultLaunch(dataDir: string, log: JobLog): (id: string) => void {
  return (id) =>
    launchDetached([...selfCommand(), "_supervise", id, "--data-dir", dataDir], {
      unit: `hub-run-${id}`,
      log: (msg) => log("error", `run ${id}: ${msg}`),
    });
}

/**
 * Whether a run's supervisor is still at work: its pid runs a hub process
 * and it has rewritten supervisor.alive lately. The pid alone isn't enough
 * (after a reboot it may be some other hub process, even this agent).
 * `trustStale` accepts a stale file for a live pid: right after this machine
 * slept, supervisors haven't caught up yet. No file at all is never trusted.
 * A live pid that said it is busy setting the run up (a checkout blocks it) is
 * believed until the time it gave.
 */
function supervisorAlive(spool: Spool, now: number, trustStale: boolean): boolean {
  const sup = spool.readPid("supervisor.pid");
  if (sup === undefined || !isHubProcess(sup)) return false;
  // Read before the clock: the supervisor writes the clock, then clears this.
  const busy = spool.busyUntil() ?? 0;
  // One retry: a read racing the supervisor's rename can come up empty on Windows.
  const at = spool.aliveAt() ?? (Bun.sleepSync(100), spool.aliveAt());
  return at !== undefined && (now - at < ALIVE_STALE_MS || trustStale || now < busy);
}

/** Writes the job's spool and starts its supervisor. */
export function acceptJob(deps: JobDeps, job: JobSpec, trustStale = false): void {
  const spool = new Spool(deps.dataDir, job.id);
  if (spool.has("exit.json") || spool.has("reported")) {
    deps.log("info", `run ${job.id}: already ran here; the reconciler reports it`);
    return;
  }
  if (supervisorAlive(spool, deps.now(), trustStale)) return; // a re-queued claim of a run already underway here
  const cached = readCachedConfig(deps.dataDir);
  const spec: SpoolSpec = {
    job,
    claimed_at: deps.now(),
    harness_config: cached?.node?.harnesses?.[job.harness],
    redact_patterns: cached?.redact?.extra_patterns ?? [],
    run_path: cached?.node?.run_path ?? [],
  };
  spool.writeAtomic("spec.json", JSON.stringify(spec, null, 2));
  deps.log("info", `run ${job.id}: ${job.harness} ${job.profile} from ${job.requester} "${job.title}"`);
  deps.launch(job.id);
}

/**
 * Settles every spool: re-sends outcomes the hub hasn't acknowledged, turns
 * runs whose supervisor died without an outcome into `crashed`, and prunes
 * old finished spools.
 */
export async function reconcile(deps: JobDeps, trustStale = false): Promise<void> {
  const now = deps.now();
  for (const spool of listSpools(deps.dataDir)) {
    if (spool.has("reported")) {
      if (spool.ageMs(now) > KEEP_REPORTED_MS) spool.remove();
      continue;
    }
    const sup = spool.readPid("supervisor.pid");
    const supAlive = supervisorAlive(spool, now, trustStale);
    let exit = spool.exit();
    if (!exit) {
      if (supAlive) continue;
      if (sup === undefined && spool.ageMs(now) < LAUNCH_GRACE_MS) continue;
      const child = spool.readPid("child.pid");
      if (child && isSameHarnessProcess(child, spool.text("child.start"))) await killTree(child);
      const tail = spool
        .tail("supervisor.log", 1500)
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-2)
        .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ""))
        .join(" / ");
      exit = {
        state: "crashed",
        error: sup === undefined ? "the run's supervisor never started" : `the run's supervisor died${tail ? `: ${tail}` : ""}`.slice(0, 1000),
        finished_at: now,
      } satisfies ExitRecord;
      spool.writeAtomic("exit.json", JSON.stringify(exit, null, 2));
      deps.log("error", `run ${spool.id}: ${exit.error}`);
    } else if (supAlive) {
      continue; // it's still reporting
    }
    const log = (msg: string) => deps.log("info", `run ${spool.id}: ${msg}`);
    await reportFinish(spool, exit, deps.reporter, log, 0, deps.now);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

export interface JobLoopOptions extends JobDeps {
  signal: AbortSignal;
  serverUrl: string;
  token: string;
  reconcileEveryMs?: number;
  claimWaitS?: number;
  /** Local-only readiness configuration; absent env config disables skill claims. */
  skillConfig?: SkillWorkerConfig;
}

/** Claims and launches jobs until `signal` aborts. Throws only on a revoked token. */
export async function runJobLoop(o: JobLoopOptions): Promise<void> {
  let skillConfig: SkillWorkerConfig | undefined;
  try { skillConfig = o.skillConfig ?? loadSkillWorkerConfig(); }
  catch { o.log("error", "skill operations disabled: invalid local worker/root configuration"); }
  const maxConcurrentRuns = concurrentRunLimit();
  const every = o.reconcileEveryMs ?? 15_000;
  let lastReconcile = 0;
  let trustStaleUntil = 0;
  let backoff = 5_000;
  let noScopeLogged = false;
  while (!o.signal.aborted) {
    if (o.now() - lastReconcile >= every) {
      // A long gap means the machine slept; give supervisors time to rewrite supervisor.alive.
      if (lastReconcile > 0 && o.now() - lastReconcile > every + 60_000) trustStaleUntil = o.now() + ALIVE_STALE_MS;
      lastReconcile = o.now();
      await reconcile(o, o.now() < trustStaleUntil).catch((err) => o.log("error", `reconcile: ${(err as Error).message}`));
    }
    if (!existsSync(join(o.dataDir, "config-cache.json"))) {
      await sleep(5_000, o.signal);
      continue;
    }
    // At the run limit, keep answering raw fetches but take no new runs (shorter polls so a freed slot is used soon).
    const full = runningCount(o.dataDir) >= maxConcurrentRuns;
    const wait = full ? Math.min(o.claimWaitS ?? CLAIM_WAIT_S, 10) : (o.claimWaitS ?? CLAIM_WAIT_S);
    let res: ClaimResponse;
    try {
      res = await api<ClaimResponse>("GET", `/v1/jobs/claim?wait=${wait}&research=1&base=1${skillConfig ? "&skills=1" : ""}${full ? "&only=fetch" : ""}`, undefined, {
        serverUrl: o.serverUrl,
        token: o.token,
        timeoutMs: (wait + 15) * 1000,
      });
      backoff = 5_000;
    } catch (err) {
      if (err instanceof HubClientError && err.status === 401) throw err;
      const noScope = err instanceof HubClientError && err.status === 403;
      if (!noScope) o.log("error", `claim failed: ${(err as Error).message}`);
      else if (!noScopeLogged) o.log("info", "this node's token has no claim scope; not taking dispatched runs");
      noScopeLogged ||= noScope;
      await sleep(noScope ? 300_000 : backoff, o.signal);
      backoff = Math.min(backoff * 2, 60_000);
      continue;
    }
    if (res.fetch) await serveFetch(o, res.fetch);
    if (res.notify) await serveNotify(o, res.notify);
    if (res.skill_operation && skillConfig) await serveSkillOperation({ ...o, config: skillConfig }, res.skill_operation);
    if (res.job) {
      try {
        acceptJob(o, res.job, o.now() < trustStaleUntil);
      } catch (err) {
        o.log("error", `run ${res.job.id}: could not start: ${(err as Error).message}`);
      }
    }
  }
}

/** Sends a finished run's wake-up and tells the hub how it went (a lost report is re-offered after its lease). */
async function serveNotify(o: JobLoopOptions, spec: NotifySpec): Promise<void> {
  // At most once per run: a re-offer after a lost report is only acknowledged.
  const marker = /^r[a-z0-9]{6}$/.test(spec.run_id) ? join(o.dataDir, "notified", spec.run_id) : undefined;
  let result: RunNotifiedRequest;
  if (!marker) result = { ok: false, error: "bad run id" };
  else if (existsSync(marker)) result = { ok: true };
  else {
    result = await deliverNotify(spec, readCachedConfig(o.dataDir)?.node?.harnesses?.openclaw).catch((err: Error) => ({
      ok: false,
      error: err.message,
    }));
    if (result.ok) {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, String(o.now()));
    }
    o.log(
      result.ok ? "info" : "error",
      `run ${spec.run_id}: wake-up to openclaw topic ${spec.topic}: ${result.ok ? "sent" : "failed"}${result.error ? ` (${result.error})` : ""}`,
    );
  }
  try {
    await api("POST", `/v1/runs/${spec.run_id}/notified`, result, { serverUrl: o.serverUrl, token: o.token, timeoutMs: 30_000 });
  } catch (err) {
    o.log("error", `run ${spec.run_id}: could not report the wake-up: ${(err as Error).message}`);
  }
}

/** Answers a raw transcript fetch; a failure to send is left to the hub's lease (it re-offers the fetch). */
async function serveFetch(o: JobLoopOptions, spec: FetchSpec): Promise<void> {
  const result = readRawTranscript(spec, readCachedConfig(o.dataDir), o.dataDir);
  try {
    await api("POST", `/v1/fetches/${spec.id}/finish`, result, { serverUrl: o.serverUrl, token: o.token, timeoutMs: 120_000 });
    o.log("info", `fetch ${spec.id} (${spec.session_id}): ${result.error ?? `sent ${result.content?.length ?? 0} chars${result.truncated ? " (tail)" : ""}`}`);
  } catch (err) {
    o.log("error", `fetch ${spec.id}: could not send: ${(err as Error).message}`);
  }
}
