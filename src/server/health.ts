/**
 * Scheduled health checks (`hub health`). Each online node's agent checks its own dispatch targets
 * (CLI present, version, logged in, a one-call canary) and itself (free disk, build vs the
 * server's) when the server asks: on agent start, every `health.interval_hours`, and on
 * `hub health run`. The server asks in the heartbeat response, keeps the latest state per target
 * plus a history, and tells the owner on Telegram when a target goes down or comes back.
 *
 * A single failed canary is not "down": it is shown as degraded ("unconfirmed") and the node is asked
 * to check again shortly; only a second failure in a row marks the target down (and pages). So a
 * blip right after an agent restart never pages on its own.
 *
 * Beside them: when a node's Claude login ends (kind "login", told `health.login_warn_hours` ahead), and
 * what the server sees for itself (kind "watch"; watch.ts).
 *
 * Everything lives in the health_* tables, never in runs: a canary is not a run, so it never shows
 * in run lists, `hub report` or failure counts.
 *
 * Dispatch reads it (targetDown): a run sent to a target that is down says so, and neither quota fallback
 * nor the router picks one. A run sent there by name still goes: the state can be hours old.
 */
import type { Database } from "bun:sqlite";
import { redactText } from "../agent/redact.ts";
import type { HubConfig } from "../config/schema.ts";
import type {
  HealthCheckRequest,
  HealthHistoryEntry,
  HealthNoticeState,
  HealthReport,
  HealthState,
  HealthSummary,
  HealthTarget,
  HealthTrigger,
} from "../shared/api.ts";

export const HEALTH_DEFAULTS = {
  interval_hours: 6,
  canary_timeout_seconds: 90,
  min_free_gib: 5,
  login_warn_hours: 24,
  offline_after_minutes: 15,
  backup_max_age_hours: 26,
} as const;
const DAY_MS = 24 * 60 * 60_000;

/** How long a handed-out check may take before it's offered again: each harness's canary, version and login calls, plus slack. */
export function offerTimeoutMs(harnesses: number, canaryTimeoutSeconds: number): number {
  return (Math.max(1, harnesses) * (canaryTimeoutSeconds + 45) + 60) * 1000;
}
/** A first failure is checked again this much later before it counts as down. */
export const HEALTH_RECHECK_DELAY_MS = 2 * 60_000;
/** How long history is kept. */
export const HEALTH_HISTORY_MS = 30 * 24 * 60 * 60_000;
/** Failed Telegram sends back off from this, doubling, up to an hour. */
const NOTICE_RETRY_BASE_MS = 30_000;
const NOTICE_RETRY_MAX_MS = 60 * 60_000;
const REASON_MAX = 300;
const STATES: readonly HealthState[] = ["ok", "degraded", "down"];
const TRIGGERS: readonly HealthTrigger[] = ["start", "schedule", "manual", "recheck"];

export interface HealthSettings {
  enabled: boolean;
  intervalMs: number;
  canary: boolean;
  canaryTimeoutSeconds: number;
  minFreeGib: number;
  notify: boolean;
  /** 0: never warn. */
  loginWarnMs: number;
  offlineAfterMs: number;
  backupMaxAgeMs: (b: { max_age_hours?: number }) => number;
}

export function healthSettings(config: HubConfig): HealthSettings {
  const h = config.health ?? {};
  return {
    enabled: h.enabled ?? true,
    intervalMs: (h.interval_hours ?? HEALTH_DEFAULTS.interval_hours) * 60 * 60_000,
    // The canary is a model call with the machine's own login, so in team mode the server would spend other people's usage.
    canary: !config.team && (h.canary ?? true),
    canaryTimeoutSeconds: h.canary_timeout_seconds ?? HEALTH_DEFAULTS.canary_timeout_seconds,
    minFreeGib: h.min_free_gib ?? HEALTH_DEFAULTS.min_free_gib,
    notify: h.notify ?? true,
    loginWarnMs: (h.login_warn_hours ?? HEALTH_DEFAULTS.login_warn_hours) * 60 * 60_000,
    offlineAfterMs: (h.offline_after_minutes ?? HEALTH_DEFAULTS.offline_after_minutes) * 60_000,
    backupMaxAgeMs: (b) => (b.max_age_hours ?? HEALTH_DEFAULTS.backup_max_age_hours) * 60 * 60_000,
  };
}

/** The harnesses of `node`'s enabled dispatch targets, sorted. */
export function healthHarnesses(config: HubConfig, node: string): string[] {
  const out: string[] = [];
  for (const [key, t] of Object.entries(config.targets ?? {})) {
    const [n, harness] = key.split(":");
    if (n === node && harness && t.enabled !== false) out.push(harness);
  }
  return out.sort();
}

export interface ScheduleRow {
  node: string;
  last_check_at: number | null;
  offered_at: number | null;
  requested_at: number | null;
  recheck_at: number | null;
}

/**
 * Whether a node should check now, and why. Pure, so the schedule is testable:
 * - an agent that just started checks at once (unless checks are off);
 * - a check already handed out and not yet reported isn't handed out again until `offerTimeoutMs`;
 * - a `hub health run` made after the last check was handed out is honoured (even while one is
 *   outstanding: it's served once that one is in), also when checks are off;
 * - a re-check of a first failure, once it's due;
 * - otherwise every interval.
 */
export function healthDue(
  row: ScheduleRow | null,
  o: { now: number; intervalMs: number; enabled: boolean; starting: boolean; offerTimeoutMs: number },
): HealthTrigger | null {
  const last = row?.last_check_at ?? null;
  if (o.starting && o.enabled) return "start";
  const offered = row?.offered_at ?? null;
  if (offered !== null && (last ?? 0) < offered && o.now - offered < o.offerTimeoutMs) return null;
  const after = (t: number | null) => t !== null && t > (offered ?? -1) && t <= o.now;
  if (after(row?.requested_at ?? null)) return "manual";
  if (after(row?.recheck_at ?? null)) return "recheck";
  if (!o.enabled) return null;
  if (last === null || o.now - last >= o.intervalMs) return "schedule";
  return null;
}

function scheduleRow(db: Database, node: string): ScheduleRow | null {
  return db.query("SELECT node, last_check_at, offered_at, requested_at, recheck_at FROM health_schedule WHERE node = ?").get(node) as ScheduleRow | null;
}

/** Called on each heartbeat: the check to hand this node, if one is due (and marks it handed out). */
export function offerHealthCheck(db: Database, config: HubConfig, node: string, starting: boolean, now: number): HealthCheckRequest | undefined {
  if (!config.nodes[node]) return undefined;
  const s = healthSettings(config);
  const harnesses = healthHarnesses(config, node);
  const trigger = healthDue(scheduleRow(db, node), {
    now,
    intervalMs: s.intervalMs,
    enabled: s.enabled,
    starting,
    offerTimeoutMs: offerTimeoutMs(harnesses.length, s.canaryTimeoutSeconds),
  });
  if (!trigger) return undefined;
  db.query(
    `INSERT INTO health_schedule (node, offered_at) VALUES (?, ?)
     ON CONFLICT(node) DO UPDATE SET offered_at = excluded.offered_at`,
  ).run(node, now);
  return { trigger, harnesses, canary: s.canary, canary_timeout_seconds: s.canaryTimeoutSeconds };
}

/** `hub health run [node]`: asks the named node (or every configured node) to check on its next heartbeat. */
export function requestHealthCheck(db: Database, config: HubConfig, node: string | undefined, now: number): string[] {
  const nodes = node ? [node] : Object.keys(config.nodes).sort();
  for (const n of nodes) {
    db.query(
      `INSERT INTO health_schedule (node, requested_at) VALUES (?, ?)
       ON CONFLICT(node) DO UPDATE SET requested_at = excluded.requested_at`,
    ).run(n, now);
  }
  return nodes;
}

function clip(text: unknown): string | null {
  if (typeof text !== "string") return null;
  // Agents redact it themselves since 2026-12-21; older ones don't.
  const flat = redactText(text.replace(/\s+/g, " ").trim());
  if (!flat) return null;
  return flat.length > REASON_MAX ? `${flat.slice(0, REASON_MAX - 1)}…` : flat;
}

function asState(v: unknown): HealthState {
  return STATES.includes(v as HealthState) ? (v as HealthState) : "down";
}

const WORSE: Record<HealthState, number> = { ok: 0, degraded: 1, down: 2 };

interface Assessed {
  target: string;
  kind: "node" | "harness" | "login";
  state: HealthState;
  reason: string | null;
  detail: Record<string, unknown>;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface LoginDetail {
  method: string;
  /** The latest it ends. */
  expires_at: number;
  /** The first moment it may, when that isn't the same. */
  ends_from?: number;
  /** While it's degraded: the end (the latest) the warning was about. Which login it is shows in that one: the first moment is partly a guess. */
  warned_for?: number;
  /** Once it's over: what the owner should hear, if anything ("ended": hub's token did, and the machine's own login took over). */
  over?: "renewed" | "ended";
}

/**
 * When a login ends: degraded (and told to the owner) from `warnMs` before. `prev` is what was known: a warning
 * stands until the end has moved by more than a day, so a date that shifts by hours doesn't undo and repeat it.
 */
export function assessLogin(target: string, login: { method: string; expires_at: number; ends_from?: number }, now: number, warnMs: number, prev?: LoginDetail): Assessed & { detail: LoginDetail } {
  // Counted to the first moment it may end: the latest one can be days after it did.
  // An earlier one known for this same login stands: this check may only have guessed.
  const known = prev?.ends_from !== undefined && prev.method === login.method && prev.expires_at === login.expires_at ? prev.ends_from : Infinity;
  const from = Math.min(login.ends_from ?? Infinity, known, login.expires_at);
  const left = from - now;
  const warned = prev?.warned_for;
  // The login the owner was warned about, or another one (a new login, or the machine's own after hub's token).
  const same = warned !== undefined && prev?.method === login.method && Math.abs(login.expires_at - warned) <= DAY_MS;
  const soon = warnMs > 0 && (left <= warnMs || same);
  // A token that was taken away before its end hasn't ended, and is nothing to tell.
  // Told or not that the machine's own login took over: with a new token that is over.
  const stands = prev?.over === "ended" && login.method === "hub_token" ? "renewed" : prev?.over;
  const over = soon || warned === undefined || !prev ? stands : prev.method === "hub_token" && login.method !== "hub_token" ? (now >= prev.expires_at ? "ended" : undefined) : warnMs > 0 && login.expires_at > warned + DAY_MS ? "renewed" : undefined;
  const last = day(login.expires_at);
  const hoursLeft = Math.floor(left / (60 * 60_000));
  const when =
    now >= login.expires_at ? `ended around ${last}`
    : left <= 0 ? `can end any time now, by ${last} at the latest`
    : from < login.expires_at ? `ends between ${day(from)} and ${last}`
    : `ends around ${last} (${hoursLeft < 1 ? "within the hour" : hoursLeft < 48 ? `in ${hoursLeft} h` : `in ${Math.floor(hoursLeft / 24)} days`})`;
  const renew = login.method === "hub_token" ? "make a new one there: claude setup-token, then hub claude-token set" : "log in again there (claude auth login), or save a year-long one: claude setup-token, then hub claude-token set";
  return {
    target,
    kind: "login",
    state: soon ? "degraded" : "ok",
    reason: soon ? `${when}; ${renew}` : null,
    detail: { method: login.method, expires_at: login.expires_at, ...(from < login.expires_at ? { ends_from: from } : {}), ...(soon ? { warned_for: same ? warned : login.expires_at } : over ? { over } : {}) },
  };
}

/** The node's own row: free disk. Its build vs the server's is shown (detail.note), not held against it. */
export function assessNode(node: string, report: Pick<HealthReport, "agent_version" | "disk_free_gib">, minFreeGib: number, serverBuild: string): Assessed {
  const free = typeof report.disk_free_gib === "number" && Number.isFinite(report.disk_free_gib) ? report.disk_free_gib : null;
  const low = free !== null && free < minFreeGib;
  const agent = typeof report.agent_version === "string" ? report.agent_version : null;
  // A build from source says "dev": nothing to compare.
  const mismatch = agent && !serverBuild.startsWith("dev") && !agent.startsWith("dev") && agent !== serverBuild;
  return {
    target: node,
    kind: "node",
    state: low ? "degraded" : "ok",
    reason: low ? `disk: ${free!.toFixed(1)} GiB free (under ${minFreeGib})` : null,
    detail: {
      disk_free_gib: free,
      agent_version: agent,
      server_version: serverBuild,
      ...(mismatch ? { note: `agent ${agent}, server ${serverBuild}` } : {}),
    },
  };
}

/** "<node>:<harness>" + this is the row for when that login ends. */
const LOGIN_SUFFIX = ":login";

export interface HealthTransition {
  target: string;
  from: HealthState | null;
  to: HealthState;
}

interface TargetRow {
  target: string;
  node: string;
  kind: HealthTarget["kind"];
  state: HealthState;
  reason: string | null;
  detail_json: string;
  trigger: HealthTrigger;
  checked_at: number;
  since_at: number;
  notified_down: number;
  down_streak: number;
  notice_state: HealthNoticeState | null;
  notice_failures: number;
  notice_retry_at: number | null;
  notice_error: string | null;
}

/** Whether a stored row still names something hub.yaml has. */
function configured(config: HubConfig, r: Pick<TargetRow, "target" | "node" | "kind">): boolean {
  if (r.kind === "watch") {
    if (r.target === "hub:uploads") return true;
    if (r.target.startsWith("hub:backup:")) return (config.health?.backups ?? []).some((b) => r.target === `hub:backup:${b.name}`);
    if (r.target === `${r.node}:online`) return (config.health?.expect_online ?? []).includes(r.node) && config.nodes[r.node] !== undefined;
    return config.nodes[r.node] !== undefined && healthSettings(config).enabled;
  }
  if (!config.nodes[r.node]) return false;
  if (r.kind === "node") return true;
  const t = config.targets?.[r.kind === "login" ? r.target.slice(0, -LOGIN_SUFFIX.length) : r.target];
  return t !== undefined && t.enabled !== false;
}

/** Forgets targets (and nodes) no longer in hub.yaml, with their history. */
export function pruneHealth(db: Database, config: HubConfig): number {
  const rows = db.query("SELECT target, node, kind FROM health_targets").all() as Pick<TargetRow, "target" | "node" | "kind">[];
  let n = 0;
  for (const r of rows) {
    if (configured(config, r)) continue;
    db.query("DELETE FROM health_targets WHERE target = ?").run(r.target);
    db.query("DELETE FROM health_checks WHERE target = ?").run(r.target);
    n++;
  }
  db.query(`DELETE FROM health_schedule WHERE node NOT IN (${Object.keys(config.nodes).map(() => "?").join(",") || "''"})`).run(...Object.keys(config.nodes));
  return n;
}

/** Stores a node's report; returns the targets whose state changed. */
export function recordHealth(
  db: Database,
  config: HubConfig,
  node: string,
  body: unknown,
  now: number,
  serverBuild: string,
): HealthTransition[] {
  const b = (body && typeof body === "object" ? body : {}) as Partial<HealthReport>;
  const trigger: HealthTrigger = TRIGGERS.includes(b.trigger as HealthTrigger) ? (b.trigger as HealthTrigger) : "schedule";
  const s = healthSettings(config);
  const loginDetail = (target: string): LoginDetail | undefined => {
    const r = db.query("SELECT detail_json FROM health_targets WHERE target = ? AND kind = 'login'").get(target) as { detail_json: string } | null;
    return r ? (JSON.parse(r.detail_json) as LoginDetail) : undefined;
  };
  const rows: Assessed[] = [
    assessNode(node, { agent_version: b.agent_version as string, disk_free_gib: b.disk_free_gib ?? null }, s.minFreeGib, serverBuild),
  ];
  const seen = new Set<string>();
  /** Login rows that no longer say anything: a key or token without an end, or a login that works past the end known for it. */
  const forget: string[] = [];
  for (const c of Array.isArray(b.checks) ? b.checks : []) {
    if (!c || typeof c !== "object" || typeof c.harness !== "string" || !/^[a-z][a-z0-9-]{0,30}$/.test(c.harness)) continue;
    if (seen.has(c.harness)) continue;
    seen.add(c.harness);
    const state = asState(c.state);
    rows.push({
      target: `${node}:${c.harness}`,
      kind: "harness",
      state,
      reason: state === "ok" ? null : (clip(c.reason) ?? "no reason given"),
      detail: {
        bin: clip(c.bin),
        version: clip(c.version),
        auth: c.auth ?? "unknown",
        canary: c.canary ?? "skipped",
        canary_ms: typeof c.canary_ms === "number" ? c.canary_ms : null,
        ...(c.login && typeof c.login === "object" ? { login_method: clip(c.login.method) } : {}),
      },
    });
    const login = c.login && typeof c.login === "object" ? c.login : undefined;
    const target = `${node}:${c.harness}${LOGIN_SUFFIX}`;
    const known = loginDetail(target);
    const method = clip(login?.method) ?? "unknown";
    const at = login?.expires_at;
    const from = typeof login?.ends_from === "number" && Number.isFinite(login.ends_from) && login.ends_from > 0 ? login.ends_from : undefined;
    // Claude says when it ends, and is turned away with it all the same: nothing is renewed yet, and what was known stands.
    if (known && c.auth === "failed" && typeof at === "number") continue;
    if (typeof at === "number" && Number.isFinite(at) && at > 0 && at < MAX_DATE_MS) rows.push(assessLogin(target, { method, expires_at: at, ...(from !== undefined ? { ends_from: from } : {}) }, now, s.loginWarnMs, known));
    // No end given: an older agent or Claude, logged out, or it couldn't tell this time. What was known stands,
    // until it's a kind of login that has no end, or the login plainly outlived it.
    else if (known && ((login && !["claude.ai", "none", "unknown"].includes(method)) || (state === "ok" && c.canary === "ok" && now > known.expires_at))) forget.push(target);
  }

  const transitions: HealthTransition[] = [];
  let recheck = false;
  db.transaction(() => {
    pruneHealth(db, config);
    for (const target of forget) db.query("DELETE FROM health_targets WHERE target = ? AND kind = 'login'").run(target);
    for (const r of rows) {
      const prev = db.query("SELECT state, since_at, down_streak FROM health_targets WHERE target = ?").get(r.target) as Pick<TargetRow, "state" | "since_at" | "down_streak"> | null;
      const streak = r.state === "down" ? (prev?.down_streak ?? 0) + 1 : 0;
      let state = r.state;
      let reason = r.reason;
      // One failure alone isn't down (unless it already was): degraded until a re-check confirms it.
      if (state === "down" && streak < 2 && prev?.state !== "down") {
        state = "degraded";
        reason = `unconfirmed, re-checking: ${r.reason ?? "no reason given"}`;
        recheck = true;
      }
      const since = prev && prev.state === state ? prev.since_at : now;
      if (!prev || prev.state !== state) transitions.push({ target: r.target, from: prev?.state ?? null, to: state });
      const before = r.kind === "login" ? loginDetail(r.target) : undefined;
      db.query(
        `INSERT INTO health_targets (target, node, kind, state, reason, detail_json, trigger, checked_at, since_at, down_streak)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target) DO UPDATE SET node = excluded.node, kind = excluded.kind, state = excluded.state, reason = excluded.reason,
           detail_json = excluded.detail_json, trigger = excluded.trigger, checked_at = excluded.checked_at, since_at = excluded.since_at,
           down_streak = excluded.down_streak`,
      ).run(r.target, node, r.kind, state, reason, JSON.stringify(r.detail), trigger, now, since, streak);
      if (r.kind === "login") settleLogin(db, r.target, state, r.detail, before);
      db.query("INSERT INTO health_checks (target, node, state, reason, trigger, checked_at) VALUES (?, ?, ?, ?, ?, ?)").run(r.target, node, r.state, r.reason, trigger, now);
    }
    db.query(
      `INSERT INTO health_schedule (node, last_check_at, recheck_at) VALUES (?, ?, ?)
       ON CONFLICT(node) DO UPDATE SET last_check_at = excluded.last_check_at, recheck_at = excluded.recheck_at`,
    ).run(node, now, recheck ? now + HEALTH_RECHECK_DELAY_MS : null);
    db.query("DELETE FROM health_checks WHERE checked_at < ?").run(now - HEALTH_HISTORY_MS);
  })();
  return transitions;
}

/** The last moment a JS date can name. */
const MAX_DATE_MS = 8.64e15;

export interface WatchRow {
  target: string;
  node: string;
  state: "ok" | "down";
  reason: string | null;
  detail: Record<string, unknown>;
  /** Only worth a row once there has been a problem. */
  onlyProblems?: boolean;
}

/**
 * Stores what the server sees (watch.ts). `settled` is whether it has looked like this for long
 * enough to change the state; the same state only gets its words refreshed. History takes changes only.
 */
export function setWatch(db: Database, r: WatchRow, now: number, settled: boolean): void {
  const prev = db.query("SELECT state FROM health_targets WHERE target = ?").get(r.target) as { state: HealthState } | null;
  if (!prev && (r.state === "down" ? !settled : r.onlyProblems)) return;
  if (prev && prev.state !== r.state && !settled) return;
  const reason = clip(r.reason);
  if (prev?.state === r.state) {
    db.query("UPDATE health_targets SET reason = ?, detail_json = ?, checked_at = ? WHERE target = ?").run(reason, JSON.stringify(r.detail), now, r.target);
    return;
  }
  db.transaction(() => {
    db.query(
      `INSERT INTO health_targets (target, node, kind, state, reason, detail_json, trigger, checked_at, since_at)
       VALUES (?, ?, 'watch', ?, ?, ?, 'schedule', ?, ?)
       ON CONFLICT(target) DO UPDATE SET state = excluded.state, reason = excluded.reason, detail_json = excluded.detail_json,
         checked_at = excluded.checked_at, since_at = excluded.since_at`,
    ).run(r.target, r.node, r.state, reason, JSON.stringify(r.detail), now, now);
    db.query("INSERT INTO health_checks (target, node, state, reason, trigger, checked_at) VALUES (?, ?, ?, ?, 'schedule', ?)").run(r.target, r.node, r.state, reason, now);
  })();
}

/**
 * A warning that is over for no reason worth a message (the setting changed) leaves nothing to tell; one that
 * is now about another login is news again, though the row was and is "ends soon".
 */
function settleLogin(db: Database, target: string, state: HealthState, detail: Partial<LoginDetail>, prev?: Partial<LoginDetail>): void {
  // After a renewal nobody was told of yet, the news is the login that ends now.
  const another = state !== "ok" && (prev?.over !== undefined || (prev?.warned_for !== undefined && (prev.warned_for !== detail.warned_for || prev.method !== detail.method)));
  if ((state === "ok" && !detail.over) || another) db.query("UPDATE health_targets SET notified_down = 0, notice_failures = 0, notice_retry_at = NULL WHERE target = ?").run(target);
}

/** Counts each known login's days down between checks, so a machine that's asleep is still warned about. */
export function recountLogins(db: Database, config: HubConfig, now: number): void {
  const warnMs = healthSettings(config).loginWarnMs;
  for (const r of db.query("SELECT * FROM health_targets WHERE kind = 'login'").all() as TargetRow[]) {
    const d = toTarget(r).detail as Partial<LoginDetail>;
    if (typeof d.expires_at !== "number") continue;
    const a = assessLogin(r.target, { method: String(d.method), expires_at: d.expires_at, ends_from: d.ends_from }, now, warnMs, d as LoginDetail);
    if (a.state === r.state && clip(a.reason) === r.reason) continue;
    db.query("UPDATE health_targets SET state = ?, reason = ?, detail_json = ?, since_at = ? WHERE target = ?").run(a.state, clip(a.reason), JSON.stringify(a.detail), a.state === r.state ? r.since_at : now, r.target);
    settleLogin(db, r.target, a.state, a.detail, d);
  }
}

/** Whether a row is in the state the owner is told about: down, or for a login already "ends soon". */
const BAD_SQL = "(CASE WHEN kind = 'login' THEN state != 'ok' ELSE state = 'down' END)";
const isBad = (r: Pick<TargetRow, "kind" | "state">) => (r.kind === "login" ? r.state !== "ok" : r.state === "down");

function toTarget(r: TargetRow): HealthTarget {
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(r.detail_json) as Record<string, unknown>;
  } catch {
    // kept empty
  }
  const pending = isBad(r) !== (r.notified_down === 1);
  return {
    target: r.target,
    node: r.node,
    kind: r.kind,
    state: r.state,
    reason: r.reason,
    checked_at: r.checked_at,
    since_at: r.since_at,
    trigger: r.trigger,
    detail,
    ...(pending || r.notice_state
      ? {
          notice: {
            state: pending ? (r.notice_failures > 0 ? "retrying" : "pending") : r.notice_state!,
            failures: r.notice_failures,
            retry_at: pending ? r.notice_retry_at : null,
            error: r.notice_error,
          },
        }
      : {}),
  };
}

/** The latest state of every configured target that has been checked, by node then target. */
export function listHealth(db: Database, config: HubConfig): HealthTarget[] {
  const rows = db.query("SELECT * FROM health_targets ORDER BY node, kind = 'node' DESC, target").all() as TargetRow[];
  return rows.filter((r) => configured(config, r)).map(toTarget);
}

/** Why `target` counts as down, or null. A result two intervals old says nothing about now. */
export function targetDown(db: Database, config: HubConfig, target: string, now: number): { reason: string; since_at: number; checked_at: number } | null {
  const r = db.query("SELECT target, node, kind, state, reason, since_at, checked_at FROM health_targets WHERE target = ? AND state = 'down'").get(target) as
    | Pick<TargetRow, "target" | "node" | "kind" | "reason" | "since_at" | "checked_at">
    | null;
  if (!r || !configured(config, r) || now - r.checked_at > 2 * healthSettings(config).intervalMs) return null;
  return { reason: r.reason ?? "no reason given", since_at: r.since_at, checked_at: r.checked_at };
}

export function healthHistory(db: Database, target: string, limit = 20): HealthHistoryEntry[] {
  return db
    .query("SELECT target, state, reason, checked_at, trigger FROM health_checks WHERE target = ? ORDER BY checked_at DESC, id DESC LIMIT ?")
    .all(target, limit) as HealthHistoryEntry[];
}

export function healthSchedule(db: Database): ScheduleRow[] {
  return db.query("SELECT node, last_check_at, offered_at, requested_at, recheck_at FROM health_schedule ORDER BY node").all() as ScheduleRow[];
}

export function summarizeHealth(targets: HealthTarget[]): HealthSummary {
  const summary: HealthSummary = { ok: 0, degraded: 0, down: 0, problems: [] };
  for (const t of targets) {
    summary[t.state]++;
    if (t.state !== "ok") summary.problems.push({ target: t.target, state: t.state, reason: t.reason, since_at: t.since_at });
  }
  summary.problems.sort((a, b) => WORSE[b.state] - WORSE[a.state] || a.since_at - b.since_at || a.target.localeCompare(b.target));
  return summary;
}

// --- owner notifications ------------------------------------------------------------------------

export interface HealthNotice {
  target: string;
  kind: HealthTarget["kind"];
  /** Bad news (down, or a login that ends soon), or that it's over. */
  down: boolean;
  state: HealthState;
  reason: string | null;
  since_at: number;
  failures: number;
  /** A login's end, and how its warning came to be over. */
  expires_at?: number;
  over?: "renewed" | "ended";
  /** Which login it is about (LoginDetail). */
  warned_for?: number;
  method?: string;
}

/** Targets whose down-ness differs from what the owner was last told (ok→down, down→ok), whose backoff is over. */
export function pendingHealthNotices(db: Database, config: HubConfig, now = Number.MAX_SAFE_INTEGER): HealthNotice[] {
  const rows = db
    .query(`SELECT * FROM health_targets WHERE ${BAD_SQL} != (notified_down = 1) AND (notice_retry_at IS NULL OR notice_retry_at <= ?) ORDER BY since_at, target`)
    .all(now) as TargetRow[];
  return rows
    .filter((r) => configured(config, r))
    .map((r) => {
      const { expires_at: expires, over, ...login } = toTarget(r).detail as Partial<LoginDetail>;
      return { target: r.target, kind: r.kind, down: isBad(r), state: r.state, reason: r.reason, since_at: r.since_at, failures: r.notice_failures, ...(typeof expires === "number" ? { expires_at: expires } : {}), ...(over ? { over } : {}), ...(r.kind === "login" ? { warned_for: login.warned_for, method: login.method } : {}) };
    });
}

export function markHealthNotified(db: Database, target: string, down: boolean, how: "sent" | "suppressed" = "sent"): void {
  db.query("UPDATE health_targets SET notified_down = ?, notice_state = ?, notice_failures = 0, notice_retry_at = NULL, notice_error = NULL WHERE target = ?").run(
    down ? 1 : 0,
    how,
    target,
  );
}

function loginChanged(db: Database, n: HealthNotice): boolean {
  const r = db.query("SELECT * FROM health_targets WHERE target = ?").get(n.target) as TargetRow | null;
  if (!r) return false;
  const d = toTarget(r).detail as Partial<LoginDetail>;
  return isBad(r) ? d.warned_for !== n.warned_for || d.method !== n.method : !d.over;
}

function noticeFailed(db: Database, n: HealthNotice, error: string, now: number): void {
  const wait = Math.min(NOTICE_RETRY_MAX_MS, NOTICE_RETRY_BASE_MS * 2 ** n.failures);
  db.query("UPDATE health_targets SET notice_failures = notice_failures + 1, notice_retry_at = ?, notice_error = ? WHERE target = ?").run(now + wait, error.slice(0, 300), n.target);
}

/** What a watch row is about, in words: [while it's bad, once it's over]. */
function watchWords(target: string): [string, string] {
  if (target === "hub:uploads") return ["new conversations aren't being saved to Hub", "new conversations are being saved to Hub again. Agents send what they held back"];
  if (target.startsWith("hub:backup:")) return [`the backup "${target.slice("hub:backup:".length)}" is late`, `the backup "${target.slice("hub:backup:".length)}" has finished again`];
  const [node, what] = target.split(":");
  return what === "online" ? [`${node} is offline`, `${node} is back online`] : [`${node} doesn't answer health checks`, `${node} answers health checks again`];
}

export function healthNoticeText(n: HealthNotice): string {
  if (n.kind === "login") {
    const who = n.target.slice(0, -LOGIN_SUFFIX.length);
    const until = n.expires_at ? `, until around ${day(n.expires_at)}` : "";
    if (n.down) return `hub health: the login of ${who} ${n.reason ?? "ends soon"}`;
    return n.over === "ended" ? `hub health: the year-long token of ${who} has ended; it now uses that machine's own login${until}.` : `hub health: the login of ${who} is renewed${until}.`;
  }
  if (n.kind === "watch") {
    const [bad, over] = watchWords(n.target);
    return n.down ? `hub health: ${bad}: ${n.reason ?? "no reason given"}` : `hub health: ${over}.`;
  }
  return n.down
    ? `hub health: ${n.target} is down: ${n.reason ?? "no reason given"}\nhub health · hub health run ${n.target.split(":")[0]}`
    : `hub health: ${n.target} is back (${n.state}${n.reason ? `: ${n.reason}` : ""}).`;
}

/**
 * Sends what's pending, one message per target. `send` is the owner's Telegram channel, or null when
 * it's off; with that or `health.notify: false` the change is marked "suppressed", so turning the
 * channel on later doesn't replay old news. A failed send backs off (30 s, doubling, up to 1 h).
 */
export async function flushHealthNotices(
  db: Database,
  config: HubConfig,
  send: ((text: string) => Promise<void>) | null,
  log: (message: string) => void = () => {},
  now: number = Date.now(),
): Promise<number> {
  const active = send && healthSettings(config).notify ? send : null;
  let sent = 0;
  for (const { target } of pendingHealthNotices(db, config, now)) {
    // Looked up again: while an earlier message was on its way this may have changed, or be over.
    const n = pendingHealthNotices(db, config, now).find((x) => x.target === target);
    if (!n) continue;
    if (!active) {
      markHealthNotified(db, n.target, n.down, "suppressed");
      continue;
    }
    // Only what can be written down as sent goes out: with a full database it would go out again every time.
    db.query("UPDATE health_targets SET notice_error = notice_error WHERE target = ?").run(n.target);
    try {
      await active(healthNoticeText(n));
      sent++;
      // A login's row can be about another login by now, whose own warning is still to come (or about none, with nothing to add).
      markHealthNotified(db, n.target, n.down && !(n.kind === "login" && loginChanged(db, n)), "sent");
    } catch (err) {
      const why = (err as Error).message;
      log(`health notice for ${n.target} not sent: ${why}`);
      noticeFailed(db, n, why, now);
    }
  }
  return sent;
}
