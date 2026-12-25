/**
 * Quota ledger: which usage pools (a harness account, e.g. the
 * ChatGPT account every Codex install signs in with) are near or at their
 * limit, and until when. Fed by what harnesses report (codex rollout
 * `token_count` readings via ingest, claude `rate_limit_event`s from runs),
 * by runs that fail with a rate limit, and by `hub quota set`. Read by run
 * creation (fallbacks, warnings), `hub quota` and `hub targets`.
 *
 * A pool is limited while a pool-level limit (`quota_pools.limited_until`)
 * is in the future or a reported window is full; near when a window is at
 * `quotas.near_pct` or more. Windows whose reset time has passed are ignored.
 */
import type { Database } from "bun:sqlite";
import { personOf } from "./team.ts";
import type { HubConfig } from "../config/schema.ts";
import type {
  QuotaObservationWire,
  QuotaPoolStatus,
  QuotaResponse,
  QuotaSetRequest,
  QuotaState,
  QuotaWindowWire,
  RunRateLimitWire,
} from "../shared/api.ts";
import { RunError } from "./runs.ts";

export const DEFAULT_NEAR_PCT = 90;
/** How long a rate-limit failure blocks its pool when nothing says when it resets. */
export const DEFAULT_LIMITED_MS = 30 * 60_000;
const MANUAL_DEFAULT_MS = 60 * 60_000;
const MANUAL_MAX_MS = 30 * 24 * 3_600_000;
/** A window reading with no reset time stops counting after this. */
const UNDATED_WINDOW_MS = 24 * 3_600_000;
export const POOL_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const WINDOW_PATTERN = /^[0-9]{1,6}[mhd]$/;
/** Claude's rate_limit_event statuses that still let requests through. */
const CLAUDE_ALLOWED = new Set(["allowed", "allowed_warning"]);

interface WindowRow {
  pool: string;
  window: string;
  used_pct: number;
  resets_at: number | null;
  observed_at: number;
  source: string;
}

interface PoolRow {
  pool: string;
  limited_until: number | null;
  reason: string | null;
  source: string | null;
  updated_at: number;
}

export function nearPct(config: HubConfig): number {
  return config.quotas?.near_pct ?? DEFAULT_NEAR_PCT;
}

/**
 * The pool a target draws on: `targets.<t>.pool`, else the harness name, so
 * every node's Codex shares one pool (one account) by default. OpenClaw's
 * limits are per model provider: "openclaw:<provider>". In team mode people have accounts of their own,
 * and one's limits are neither shown to another nor another's to report: "<person>.<pool>".
 */
export function poolFor(config: HubConfig, target: string, model?: string | null): string {
  const pool = basePool(config, target, model);
  const person = config.team && personOf(config, target.split(":")[0]!);
  return person ? `${person}.${pool}` : pool;
}

function basePool(config: HubConfig, target: string, model?: string | null): string {
  const configured = config.targets?.[target]?.pool;
  if (configured) return configured;
  const harness = target.split(":")[1] ?? target;
  if (harness === "openclaw") {
    const m = model ?? config.targets?.[target]?.default_model;
    const provider = m && m.includes("/") ? m.slice(0, m.indexOf("/")).toLowerCase() : undefined;
    return provider && POOL_PATTERN.test(`openclaw:${provider}`) ? `openclaw:${provider}` : "openclaw";
  }
  return harness;
}

function cleanWindows(raw: unknown): QuotaWindowWire[] {
  if (!Array.isArray(raw)) return [];
  const out: QuotaWindowWire[] = [];
  for (const w of raw.slice(0, 8)) {
    if (!w || typeof w !== "object") continue;
    const { window, used_pct, resets_at } = w as Record<string, unknown>;
    if (typeof window !== "string" || !WINDOW_PATTERN.test(window)) continue;
    if (typeof used_pct !== "number" || !Number.isFinite(used_pct)) continue;
    const resets = typeof resets_at === "number" && Number.isFinite(resets_at) && resets_at > 0 ? Math.round(resets_at) : null;
    out.push({ window, used_pct: Math.min(100, Math.max(0, used_pct)), resets_at: resets });
  }
  return out;
}

function recordWindows(db: Database, pool: string, windows: QuotaWindowWire[], observedAt: number, source: string): void {
  const upsert = db.query(
    `INSERT INTO quota_windows (pool, window, used_pct, resets_at, observed_at, source) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (pool, window) DO UPDATE SET used_pct = excluded.used_pct, resets_at = excluded.resets_at,
       observed_at = excluded.observed_at, source = excluded.source
     WHERE excluded.observed_at >= quota_windows.observed_at`,
  );
  for (const w of windows) upsert.run(pool, w.window, w.used_pct, w.resets_at, observedAt, source);
}

function poolRow(db: Database, pool: string): PoolRow | null {
  return db.query("SELECT * FROM quota_pools WHERE pool = ?").get(pool) as PoolRow | null;
}

function setLimited(db: Database, pool: string, until: number, reason: string, source: string, now: number): void {
  db.query(
    `INSERT INTO quota_pools (pool, limited_until, reason, source, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (pool) DO UPDATE SET limited_until = excluded.limited_until, reason = excluded.reason,
       source = excluded.source, updated_at = excluded.updated_at`,
  ).run(pool, until, reason, source, now);
}

/**
 * Evidence the pool works (a successful turn, an "allowed" reading) lifts a
 * limit that a failure or an earlier reading set, but not a manual one, and
 * not one set after the evidence was produced.
 */
function clearObservedLimit(db: Database, pool: string, evidenceAt: number): void {
  db.query("DELETE FROM quota_pools WHERE pool = ? AND source NOT LIKE 'manual:%' AND updated_at <= ?").run(pool, evidenceAt);
}

/** When the fullest current window of `pool` resets, if one is at `atLeastPct` or more. */
function fullWindowReset(db: Database, pool: string, atLeastPct: number, now: number): number | undefined {
  const r = db
    .query("SELECT MAX(resets_at) AS t FROM quota_windows WHERE pool = ? AND used_pct >= ? AND resets_at > ?")
    .get(pool, atLeastPct, now) as { t: number | null };
  return r.t ?? undefined;
}

/** Readings a node's ingester found in its harness's sessions (codex). */
export function observeQuota(db: Database, config: HubConfig, node: string, harness: string, raw: unknown, now: number): void {
  if (!Array.isArray(raw)) return;
  const pool = poolFor(config, `${node}:${harness}`);
  for (const o of raw.slice(-4)) {
    if (!o || typeof o !== "object") continue;
    const obs = o as Partial<QuotaObservationWire>;
    const observedAt = obs.observed_at;
    // Readings from the future are clock skew or garbage; old ones only matter if nothing newer arrived.
    if (typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt > now + 300_000) continue;
    const windows = cleanWindows(obs.windows);
    if (windows.length === 0) continue;
    db.transaction(() => {
      recordWindows(db, pool, windows, observedAt, `${node}:${harness}`);
      if (obs.reached === true) {
        const until = fullWindowReset(db, pool, nearPct(config), now) ?? now + DEFAULT_LIMITED_MS;
        const current = poolRow(db, pool);
        if (!current || current.updated_at <= observedAt) {
          setLimited(db, pool, until, `${node}:${harness} reported the limit reached`, "observed", observedAt);
        }
      } else if (windows.every((w) => w.used_pct < 100)) {
        clearObservedLimit(db, pool, observedAt);
      }
    })();
  }
}

/**
 * A finished run's view of its pool: the claude rate-limit reading it
 * streamed, and whether it failed on the limit. `rateLimitFailure` marks the
 * pool limited until the reported reset, a full window's reset, or a
 * default half hour; a success lifts limits that evidence set.
 */
export function observeRun(
  db: Database,
  config: HubConfig,
  pool: string,
  runId: string,
  outcome: { succeeded: boolean; rateLimitFailure: boolean; rateLimit?: unknown },
  now: number,
): void {
  const rl = outcome.rateLimit && typeof outcome.rateLimit === "object" ? (outcome.rateLimit as Partial<RunRateLimitWire>) : undefined;
  const windows = cleanWindows(rl?.windows);
  if (windows.length) recordWindows(db, pool, windows, now, `run:${runId}`);
  const reportedReset = typeof rl?.resets_at === "number" && Number.isFinite(rl.resets_at) && rl.resets_at > now ? rl.resets_at : undefined;
  const rejected = typeof rl?.status === "string" && !CLAUDE_ALLOWED.has(rl.status);
  if (outcome.rateLimitFailure || rejected) {
    const until = reportedReset ?? fullWindowReset(db, pool, nearPct(config), now) ?? now + DEFAULT_LIMITED_MS;
    const current = poolRow(db, pool);
    // A manual limit that ends later stays in charge.
    if (current?.source?.startsWith("manual:") && (current.limited_until ?? 0) > until) return;
    setLimited(db, pool, until, `run ${runId} hit the rate limit`, `run:${runId}`, now);
  } else if (outcome.succeeded) {
    clearObservedLimit(db, pool, now);
  }
}

/** `hub quota set <pool> limited|ok`. */
export function setQuota(db: Database, pool: string, body: unknown, by: string, now: number): void {
  if (!POOL_PATTERN.test(pool)) throw new RunError(400, "invalid_request", "invalid pool name");
  const b = (body && typeof body === "object" ? body : {}) as Partial<QuotaSetRequest>;
  if (b.state === "ok") {
    db.transaction(() => {
      db.query("DELETE FROM quota_pools WHERE pool = ?").run(pool);
      // Readings come back with the pool's next use.
      db.query("DELETE FROM quota_windows WHERE pool = ?").run(pool);
    })();
    return;
  }
  if (b.state !== "limited") throw new RunError(400, "invalid_request", 'state must be "limited" or "ok"');
  const until = b.until === undefined ? now + MANUAL_DEFAULT_MS : b.until;
  if (typeof until !== "number" || !Number.isFinite(until) || until <= now || until > now + MANUAL_MAX_MS) {
    throw new RunError(400, "invalid_request", "until must be in the future, at most 30 days out");
  }
  const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.replace(/\s+/g, " ").trim().slice(0, 200) : `set by ${by}`;
  setLimited(db, pool, Math.round(until), reason, `manual:${by}`, now);
}

export function poolStatus(db: Database, config: HubConfig, pool: string, now: number): QuotaPoolStatus {
  const near = nearPct(config);
  const windows = (db.query("SELECT * FROM quota_windows WHERE pool = ? ORDER BY window").all(pool) as WindowRow[]).filter((w) =>
    w.resets_at === null ? now - w.observed_at < UNDATED_WINDOW_MS : w.resets_at > now,
  );
  const p = poolRow(db, pool);
  let state: QuotaState = "ok";
  let until: number | null = null;
  let reason: string | null = null;
  if (p && p.limited_until !== null && p.limited_until > now) {
    state = "limited";
    until = p.limited_until;
    reason = p.reason;
  }
  for (const w of windows) {
    if (w.used_pct >= 100) {
      if (state !== "limited") {
        state = "limited";
        until = w.resets_at;
        reason = `the ${w.window} window is used up`;
      } else if (w.resets_at !== null && until !== null && w.resets_at > until) {
        until = w.resets_at;
      }
    } else if (w.used_pct >= near && state === "ok") {
      state = "near";
    }
  }
  const targets = Object.entries(config.targets ?? {})
    .filter(([t, cfg]) => cfg.enabled && poolFor(config, t) === pool)
    .map(([t]) => t);
  return {
    pool,
    state,
    until,
    reason,
    windows: windows.map((w) => ({ window: w.window, used_pct: w.used_pct, resets_at: w.resets_at, observed_at: w.observed_at, source: w.source })),
    targets,
  };
}

export function listQuota(db: Database, config: HubConfig, now: number): QuotaResponse {
  const pools = new Set<string>();
  for (const t of Object.keys(config.targets ?? {})) pools.add(poolFor(config, t));
  for (const r of db.query("SELECT pool FROM quota_windows UNION SELECT pool FROM quota_pools").all() as { pool: string }[]) pools.add(r.pool);
  return { pools: [...pools].sort().map((p) => poolStatus(db, config, p, now)), near_pct: nearPct(config) };
}

/** "Sat 01:15" in the server's local time (runs are read by people in that zone). */
export function shortTime(ms: number, now: number): string {
  const d = new Date(ms);
  const hm = d.toTimeString().slice(0, 5);
  if (ms - now < 20 * 3_600_000 && d.getDate() === new Date(now).getDate()) return hm;
  return `${d.toDateString().slice(0, 3)} ${hm}`;
}

/** One line for run notes and warnings: "codex is at 98% of its 7d window (resets Sat 01:15)". */
export function describePool(s: QuotaPoolStatus, now: number): string {
  if (s.state === "limited") {
    return `${s.pool} is rate-limited${s.until ? ` until ${shortTime(s.until, now)}` : ""}${s.reason ? ` (${s.reason})` : ""}`;
  }
  const top = [...s.windows].sort((a, b) => b.used_pct - a.used_pct)[0];
  if (!top) return `${s.pool} is ok`;
  return `${s.pool} is at ${Math.round(top.used_pct)}% of its ${top.window} window${top.resets_at ? ` (resets ${shortTime(top.resets_at, now)})` : ""}`;
}
