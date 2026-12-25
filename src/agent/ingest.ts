/**
 * The agent's ingestion loop: for each harness configured on this node,
 * discover units, read new lines/rows (bounded per tick), redact, and POST
 * to /v1/ingest. A unit's cursor advances in <dataDir>/cursors.json ONLY
 * after the server acknowledges with 200 — a failed POST leaves cursors
 * untouched so the identical batch is recomputed and resent next tick.
 *
 * Runs on its own timer, independent of the heartbeat loop (wired in
 * src/agent/daemon.ts): a failing ingest tick is caught and logged, never
 * thrown up into the heartbeat's loop.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ConfigResponse,
  IngestBatchRequest,
  IngestEventWire,
  IngestResponse,
  IngestSessionWire,
  QuotaObservationWire,
} from "../shared/api.ts";
import {
  DEFAULT_BACKFILL_DAYS,
  INGEST_BATCH_MAX_BYTES,
  INGEST_DISCOVER_INTERVAL_MS,
  INGEST_MAX_BATCHES_PER_TICK,
  INGEST_POLL_INTERVAL_MS,
  INGEST_STORAGE_RETRY_SECONDS,
} from "../shared/limits.ts";
import { cursorsStamp, loadCursors, removeStaleCursorTemps, saveCursors, type CursorFile } from "./cursors.ts";
import { discoveryTick, newDiscoveryState, type DiscoveryState } from "./inventory.ts";
import { DEFAULT_NEVER_SHIP_PATHS, redactText, scrubEvents } from "./redact.ts";
import { inferRepoInfo } from "./repo.ts";
import { antigravityAdapter, antigravityStamp } from "./sources/antigravity.ts";
import { claudeAdapter } from "./sources/claude.ts";
import { codexAdapter } from "./sources/codex.ts";
import { markdownAdapter, nameNotes } from "./sources/markdown.ts";
import { openclawAdapter, openclawInitialCursor } from "./sources/openclaw.ts";
import { computeFileId } from "./sources/jsonl-reader.ts";
import type { DiscoverReport, Harness, NormalizedEvent, NormalizedSession, SourceAdapter, SourceUnit } from "./sources/types.ts";

const ADAPTERS: Record<Harness, SourceAdapter> = {
  antigravity: antigravityAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  openclaw: openclawAdapter,
  markdown: markdownAdapter,
};

/** Expands "~"/"~/..." (POSIX) and "%USERPROFILE%" (Windows) using THIS node's environment. */
export function expandNodePath(value: string): string {
  let out = value;
  if (out === "~") out = homedir();
  else if (out.startsWith("~/")) out = homedir() + out.slice(1);
  if (out.includes("%USERPROFILE%")) {
    out = out.replaceAll("%USERPROFILE%", process.env.USERPROFILE ?? homedir());
  }
  return out;
}

interface CachedConfig extends ConfigResponse {
  node: { harnesses?: Record<string, Record<string, unknown>> } | null;
  ingest: { backfill_days?: number; enabled_harnesses?: string[] } | null;
  redact: { extra_patterns?: string[]; never_ship_paths?: string[] } | null;
}

/** Resolves each configured harness's home dir (claude/codex) or db path (openclaw) on this node. */
export function harnessHomesFromConfig(cfg: CachedConfig): Partial<Record<Harness, string>> {
  const homes: Partial<Record<Harness, string>> = {};
  const harnesses = cfg.node?.harnesses ?? {};
  const enabled = cfg.ingest?.enabled_harnesses;
  for (const h of Object.keys(ADAPTERS) as Harness[]) {
    if (enabled && !enabled.includes(h)) continue;
    const entry = harnesses[h];
    if (!entry) continue;
    const raw = h === "openclaw" ? entry.db : (entry.home ?? (h === "antigravity" ? "~/.gemini" : undefined));
    if (typeof raw === "string") homes[h] = expandNodePath(raw);
  }
  return homes;
}

/**
 * The cursor a never-before-seen unit starts from. JSONL units whose file
 * mtime is already older than the backfill window start pre-seeked to EOF
 * (read() will then see nothing new — no backlog is sent). The openclaw db
 * unit starts at rowid 0 with a created_at floor of `now - backfillDays`.
 */
function initialCursor(harness: Harness, unit: SourceUnit, backfillDays: number, now: number): unknown {
  const cutoff = now - backfillDays * 86_400_000;
  if (harness === "openclaw") return openclawInitialCursor(cutoff);
  if (harness === "markdown") return undefined; // curated digests: index them all, whatever their age
  try {
    const st = statSync(unit.path!);
    if (st.mtimeMs < cutoff) {
      return { path: unit.path, fileId: computeFileId(unit.path!), offset: st.size, ...(harness === "antigravity" ? { stamp: antigravityStamp(unit.path!) } : {}) };
    }
  } catch {
    // vanished between discover() and here; read() will just see it's gone.
  }
  return undefined; // read from the beginning
}

function toWireSession(s: NormalizedSession, extraPatterns: string[]): IngestSessionWire {
  const repoInfo = inferRepoInfo(s.cwd);
  const projects = [...new Set((s.cwds ?? []).map((cwd) => inferRepoInfo(cwd)?.repo ?? ""))];
  return {
    native_id: s.native_id,
    kind: s.kind,
    parent_id: s.parent_id,
    // Titles come from the user's first prompt or a rename, so they can hold secrets too.
    title: s.title === undefined ? undefined : redactText(s.title, extraPatterns),
    cwd: s.cwd,
    cwd_norm: repoInfo?.cwd_norm,
    repo: repoInfo?.repo,
    ...(projects.some((p) => p !== repoInfo?.repo) ? { projects } : {}),
    git_branch: s.git_branch,
    model: s.model,
    harness_version: s.harness_version,
    started_at: s.started_at,
    last_event_at: s.last_event_at,
    raw_ref: s.raw_ref,
    ...(s.replace_events ? { replace_events: true } : {}),
  };
}

function toWireEvent(e: NormalizedEvent): IngestEventWire {
  return {
    session_native_id: e.session_native_id,
    seq: e.seq,
    ts: e.ts,
    role: e.role,
    tool_name: e.tool_name,
    text: e.text,
    orig_len: e.orig_len,
    raw_pos: e.raw_pos,
  };
}

export interface IngestLogger {
  (level: "info" | "error", msg: string): void;
}

export interface IngestPolicy {
  backfillDays: number;
  extraPatterns: string[];
  neverShipPaths: string[];
  /** Tool calls that touched a never-ship path and whose result may come in a later batch (see scrubEvents). */
  sensitiveCalls?: Set<string>;
  /** Sessions started in this folder (the health checks' canaries) are never shipped. */
  skipCwd?: string;
}

function underDir(cwd: string | undefined, dir: string): boolean {
  if (!cwd) return false;
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const c = norm(cwd);
  const d = norm(dir);
  return c === d || c.startsWith(`${d}/`);
}

/** Drops the sessions (and their events) that ran in `dir`: a backstop for canaries a CLI saved anyway. */
export function dropSessionsIn<T extends { sessions: NormalizedSession[]; events: NormalizedEvent[] }>(result: T, dir: string | undefined): T {
  if (!dir) return result;
  const skip = new Set(result.sessions.filter((s) => underDir(s.cwd, dir)).map((s) => s.native_id));
  if (!skip.size) return result;
  return { ...result, sessions: result.sessions.filter((s) => !skip.has(s.native_id)), events: result.events.filter((e) => !skip.has(e.session_native_id)) };
}

export interface PostIngestFn {
  (serverUrl: string, token: string, body: IngestBatchRequest): Promise<IngestResponse>;
}

class IngestStorageError extends Error {}

/** Default POST implementation: gzip + Content-Encoding. */
export const postIngestBatch: PostIngestFn = async (serverUrl, token, body) => {
  const gz = Bun.gzipSync(Buffer.from(JSON.stringify(body)));
  const res = await fetch(new URL("/v1/ingest", serverUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "content-encoding": "gzip",
    },
    body: gz,
  });
  if (!res.ok) {
    if (res.status === 507 || res.status === 503) {
      const detail = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
      if (detail?.error === "insufficient_storage" || detail?.error === "storage_check_unavailable") {
        throw new IngestStorageError(detail.message ?? detail.error);
      }
    }
    throw new Error(`POST /v1/ingest failed: ${res.status}`);
  }
  return (await res.json()) as IngestResponse;
};

/**
 * A degraded unit stays frozen on the same line and is re-read every tick;
 * log its error once (and again only if it changes), not every 5 seconds.
 */
const unitErrors = new Map<string, string>();
function logUnitErrorOnce(log: IngestLogger, unitId: string, msg: string): void {
  if (unitErrors.get(unitId) === msg) return;
  unitErrors.set(unitId, msg);
  log("error", msg);
}

/**
 * Reads at most one POST-worth of data (bounded by INGEST_BATCH_MAX_BYTES)
 * across all of a harness's units, in unit order, then (only on a
 * successful POST) persists the cursors it advanced. Returns whether to
 * try another batch this tick: after any successful send, since the unit
 * that used up the budget is often the last one with backlog (the budget
 * check alone only fired when a later unit was waiting). A caught-up
 * harness returns false on the next, empty batch; a failed send returns
 * undefined.
 */
async function ingestOneBatch(
  harness: Harness,
  adapter: SourceAdapter,
  units: SourceUnit[],
  cursors: CursorFile,
  save: () => void,
  policy: IngestPolicy,
  now: () => number,
  post: PostIngestFn,
  serverUrl: string,
  token: string,
  log: IngestLogger,
  notIndexed?: string,
): Promise<boolean | undefined> {
  let budget = INGEST_BATCH_MAX_BYTES;
  const cursorUpdates: Record<string, unknown> = {};
  const sessionsOut: IngestSessionWire[] = [];
  const eventsOut: IngestEventWire[] = [];
  let anyDegraded = false;
  let lastError: string | undefined;
  let budgetExhausted = false;
  // Newest usage-limit reading across every unit read in this batch.
  let newestQuota: QuotaObservationWire | undefined;
  // A copy, kept only once the batch is sent: a failed one is read again and must be judged from the same start.
  const sensitiveCalls = new Set(policy.sensitiveCalls);
  const keepSensitiveCalls = () => {
    policy.sensitiveCalls?.clear();
    for (const id of sensitiveCalls) policy.sensitiveCalls?.add(id);
  };

  for (const unit of units) {
    if (budget <= 0) {
      budgetExhausted = true;
      break;
    }
    const cursor = cursors[unit.id]?.cursor ?? initialCursor(harness, unit, policy.backfillDays, now());

    let result;
    try {
      result = await adapter.read(unit, cursor, { maxChars: budget, extraPatterns: policy.extraPatterns });
    } catch (err) {
      // A transcript deleted since the last discover() is not an error; the next one drops it.
      if (unit.kind !== "db" && (err as NodeJS.ErrnoException).code === "ENOENT") continue;
      anyDegraded = true;
      lastError = `read failed: ${(err as Error).message}`;
      logUnitErrorOnce(log, unit.id, `${harness}: read failed for ${unit.id}: ${(err as Error).message}`);
      continue;
    }
    result = dropSessionsIn(result, policy.skipCwd);
    // markdown re-reads a skipped file every tick, and discover() already reported it.
    if (harness !== "markdown") for (const w of result.warnings) log("info", `${harness}: ${w}`);
    if (result.degraded) {
      anyDegraded = true;
      lastError = result.degraded.reason;
      logUnitErrorOnce(
        log,
        unit.id,
        `${harness}: degraded - ${unit.id}: ${result.degraded.reason} (sample: ${JSON.stringify(result.degraded.sample)})`,
      );
    } else {
      unitErrors.delete(unit.id);
    }

    const scrubbed = scrubEvents(result.events, {
      extraPatterns: policy.extraPatterns,
      neverShipPaths: policy.neverShipPaths,
      sensitiveCalls,
    });
    for (const s of result.sessions) sessionsOut.push(toWireSession(s, policy.extraPatterns));
    for (const e of scrubbed) eventsOut.push(toWireEvent(e));
    budget -= scrubbed.reduce((n, e) => n + e.text.length, 0);
    for (const q of result.quota ?? []) {
      if (!newestQuota || q.observed_at > newestQuota.observed_at) newestQuota = q;
    }
    // Most units are idle on most ticks; rewriting cursors.json for them
    // every 5s is pointless disk churn.
    if (JSON.stringify(result.nextCursor) !== JSON.stringify(cursors[unit.id]?.cursor)) {
      cursorUpdates[unit.id] = result.nextCursor;
    }
  }

  const cursorsChanged = Object.keys(cursorUpdates).length > 0;

  if (sessionsOut.length === 0 && eventsOut.length === 0 && !newestQuota && !anyDegraded) {
    // Only cursor bookkeeping moved (e.g. a fresh unit pre-seeked past the
    // backfill window) — nothing to send, so nothing to gate on a 200.
    if (cursorsChanged) {
      for (const [id, cursor] of Object.entries(cursorUpdates)) cursors[id] = { cursor };
      save();
    }
    return false;
  }

  const body: IngestBatchRequest = {
    harness,
    sessions: sessionsOut,
    events: eventsOut,
    source_health: { state: anyDegraded ? "degraded" : "ok", last_error: lastError ?? notIndexed },
    ...(newestQuota ? { quota: [newestQuota] } : {}),
  };

  try {
    const res = await post(serverUrl, token, body);
    log(
      "info",
      `${harness}: sent ${sessionsOut.length} sessions / ${eventsOut.length} events -> accepted=${res.accepted} duplicates=${res.duplicates}`,
    );
  } catch (err) {
    log("error", `${harness}: ingest POST failed, cursor not advanced: ${(err as Error).message}`);
    return undefined; // cursors NOT persisted; identical batch is recomputed next call
  }

  keepSensitiveCalls();
  if (cursorsChanged) {
    for (const [id, cursor] of Object.entries(cursorUpdates)) cursors[id] = { cursor };
    save();
  }
  return budgetExhausted || eventsOut.length > 0;
}

/** "3 note(s) over 1 MB not indexed: …" for `hub status`, or undefined when discover() saw and took everything. */
function notIndexedNote(report: DiscoverReport, units: SourceUnit[]): string | undefined {
  const some = (paths: string[]) => paths.slice(0, 3).join(", ") + (paths.length > 3 ? ` and ${paths.length - 3} more` : "");
  const out: string[] = [];
  if (report.tooBig.length) out.push(`${report.tooBig.length} note(s) over 1 MB not indexed: ${some(report.tooBig)}`);
  if (report.unreadable.length) out.push(`${report.unreadable.length} folder(s) could not be read, so new notes in them are not indexed: ${some(report.unreadable)}`);
  else if (!units.length) out.push("the notes folder is empty, so nothing is removed from the index");
  return out.length ? out.join("; ") : undefined;
}

/**
 * Tells the server which digest files exist, so it drops sessions of files that were deleted or
 * renamed, and forgets their cursors. The list is held back when it can't be trusted: the folder or
 * one below it is unreadable, or there isn't one note (an unmounted checkout must not wipe the index
 * and its embeddings). Runs after the notes themselves are sent: one that moved keeps its session, and
 * its embeddings, if the server hears of the new path first. Also reports what isn't indexed. Sent only
 * when either has changed.
 */
async function pruneMarkdown(
  units: SourceUnit[],
  report: DiscoverReport,
  home: string,
  cursors: CursorFile,
  save: () => void,
  state: IngestState,
  post: PostIngestFn,
  serverUrl: string,
  token: string,
  log: IngestLogger,
): Promise<void> {
  try {
    if (!statSync(home).isDirectory()) return;
  } catch {
    return;
  }
  const refs = units.map((u) => u.path ?? u.id).sort();
  const prefix = join(home, "/");
  const trusted = refs.length > 0 && report.unreadable.length === 0;
  const sig = JSON.stringify([refs, trusted, state.notIndexed]);
  if (state.markdownLive === sig) return;
  try {
    await post(serverUrl, token, {
      harness: "markdown",
      sessions: [],
      events: [],
      source_health: { state: "ok", last_error: state.notIndexed },
      ...(trusted ? { markdown_live_refs: refs } : {}),
    });
  } catch (err) {
    log("error", `markdown: prune POST failed: ${(err as Error).message}`);
    return;
  }
  state.markdownLive = sig;
  if (!trusted) return;
  const live = new Set(refs);
  let dropped = false;
  for (const key of Object.keys(cursors)) {
    if (key.toLowerCase().endsWith(".md") && key.startsWith(prefix) && !live.has(key)) {
      delete cursors[key];
      dropped = true;
    }
  }
  if (dropped) save();
}

export interface RunIngestOptions {
  signal: AbortSignal;
  serverUrl: string;
  token: string;
  dataDir: string;
  intervalMs?: number;
  now?: () => number;
  log?: IngestLogger;
  post?: PostIngestFn;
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

/**
 * What the ingest loop keeps between ticks, so an idle tick costs one stat
 * per known file: each harness's last discover() result, and cursors.json.
 */
export interface IngestState {
  units: Partial<Record<Harness, { home: string; at: number; units: SourceUnit[] }>>;
  cursors?: { path: string; stamp: string; file: CursorFile };
  /** markdown: the file list the server was last told about, so it is re-sent only when it changes. */
  markdownLive?: string;
  /** markdown: a discover() whose notes are still being sent; the server hears which files exist after that. */
  markdownPrune?: DiscoverReport;
  /** markdown: which notes are not indexed and why, sent with every batch so `hub status` keeps showing it. */
  notIndexed?: string;
  discovery?: Partial<Record<Harness, DiscoveryState>>;
  storageRetryAt?: number;
  /** Tool calls whose result must not be sent (see scrubEvents). A restart between the two forgets them. */
  sensitiveCalls?: Set<string>;
}

export function newIngestState(): IngestState {
  return { units: {} };
}

/**
 * One full tick: ingest a bounded batch for every configured harness. With a
 * `state` kept across calls, files are re-listed only every
 * INGEST_DISCOVER_INTERVAL_MS and cursors.json is re-read only when something
 * else changed it; without one, every call starts from disk.
 */
export async function ingestTick(
  dataDir: string,
  serverUrl: string,
  token: string,
  now: () => number,
  log: IngestLogger,
  post: PostIngestFn,
  state: IngestState = newIngestState(),
): Promise<void> {
  if (state.storageRetryAt !== undefined && now() < state.storageRetryAt) return;
  delete state.storageRetryAt;
  const send: PostIngestFn = async (...args) => {
    try {
      return await post(...args);
    } catch (err) {
      if (err instanceof IngestStorageError) state.storageRetryAt = now() + INGEST_STORAGE_RETRY_SECONDS * 1000;
      throw err;
    }
  };
  const cfgPath = join(dataDir, "config-cache.json");
  if (!existsSync(cfgPath)) return; // heartbeat hasn't cached a config yet
  let cfg: CachedConfig;
  try {
    cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as CachedConfig;
  } catch {
    log("error", "ingest: config-cache.json is unreadable");
    return;
  }
  if (!cfg.node) return;

  const policy: IngestPolicy = {
    backfillDays: cfg.ingest?.backfill_days ?? DEFAULT_BACKFILL_DAYS,
    extraPatterns: cfg.redact?.extra_patterns ?? [],
    neverShipPaths: [...DEFAULT_NEVER_SHIP_PATHS, ...(cfg.redact?.never_ship_paths ?? [])],
    skipCwd: join(dataDir, "health"),
    sensitiveCalls: (state.sensitiveCalls ??= new Set()),
  };
  const homes = harnessHomesFromConfig(cfg);
  const cursorsPath = join(dataDir, "cursors.json");
  const stamp = cursorsStamp(cursorsPath);
  if (state.cursors?.path !== cursorsPath || state.cursors.stamp !== stamp) {
    state.cursors = { path: cursorsPath, stamp, file: loadCursors(cursorsPath) };
  }
  const held = state.cursors;
  const cursors = held.file;
  const save = () => {
    saveCursors(cursorsPath, cursors);
    held.stamp = cursorsStamp(cursorsPath);
  };

  for (const harness of Object.keys(homes) as Harness[]) {
    const home = homes[harness]!;
    const adapter = ADAPTERS[harness];
    let units: SourceUnit[];
    const known = state.units[harness];
    if (known && known.home === home && now() - known.at < INGEST_DISCOVER_INTERVAL_MS) {
      units = known.units;
    } else {
      const report: DiscoverReport = { unreadable: [], tooBig: [] };
      try {
        units = await adapter.discover(home, { dataDir, report });
      } catch (err) {
        log("error", `${harness}: discover failed: ${(err as Error).message}`);
        continue;
      }
      // A unit discover() couldn't settle (a file just being created) is described again next tick.
      if (units.some((u) => u.provisional)) delete state.units[harness];
      else state.units[harness] = { home, at: now(), units };
      if (harness === "markdown") {
        const note = notIndexedNote(report, units);
        if (note && note !== state.notIndexed) log("error", `markdown: ${note}`);
        state.notIndexed = note;
        state.markdownPrune = report;
        if (nameNotes(units, cursors)) save();
      }
      if (state.storageRetryAt !== undefined) return;
    }

    const discovery = state.discovery ??= {};
    const sweep = discovery[harness] ??= newDiscoveryState();
    await discoveryTick(harness, units, home, sweep, now(), async (batch) => {
      for (const session of batch.sessions) {
        if (session.title !== undefined) session.title = redactText(session.title, policy.extraPatterns);
      }
      await send(serverUrl, token, batch);
    }, log);
    if (state.storageRetryAt !== undefined) return;

    for (let i = 0; i < INGEST_MAX_BATCHES_PER_TICK; i++) {
      const keepGoing = await ingestOneBatch(
        harness,
        adapter,
        units,
        cursors,
        save,
        policy,
        now,
        send,
        serverUrl,
        token,
        log,
        harness === "markdown" ? state.notIndexed : undefined,
      );
      if (state.storageRetryAt !== undefined) return;
      if (keepGoing) continue;
      if (keepGoing === undefined) break; // the server hasn't heard of every note yet: no pruning
      if (harness === "markdown" && state.markdownPrune) {
        await pruneMarkdown(units, state.markdownPrune, home, cursors, save, state, send, serverUrl, token, log);
        delete state.markdownPrune;
        if (state.storageRetryAt !== undefined) return;
      }
      break;
    }
  }
}

/** The agent's ingestion loop, run alongside (independent of) the heartbeat loop. */
export async function runIngestLoop(options: RunIngestOptions): Promise<void> {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const post = options.post ?? postIngestBatch;
  const interval = options.intervalMs ?? INGEST_POLL_INTERVAL_MS;
  const state = newIngestState();
  removeStaleCursorTemps(join(options.dataDir, "cursors.json"));

  while (!options.signal.aborted) {
    try {
      await ingestTick(options.dataDir, options.serverUrl, options.token, now, log, post, state);
    } catch (err) {
      log("error", `ingest tick failed: ${(err as Error).message}`);
    }
    await sleep(interval, options.signal);
  }
}
