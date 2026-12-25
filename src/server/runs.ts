/**
 * Dispatch: the run state machine. A run is created `queued` for
 * one target node; that node's agent claims it (a 90 s lease the agent's
 * heartbeats renew), reports `start`, optional `progress`, and exactly one
 * `finish` with a terminal state.
 *
 *   queued ─claim→ claimed ─start→ running ─finish→ succeeded | failed |
 *                                                    needs_input | blocked |
 *                                                    cancelled |
 *                                                    timed_out | crashed
 *
 * A claim whose lease lapses before `start` goes back to the queue (the node
 * never began it). A run not started within rules.queue_expiry_hours (72) is
 * dropped as `cancelled`, error kind "expired" (expireQueued), and kept for the owner (dropped.ts). A started run is never re-queued: if its node stops
 * renewing, the run shows `stale` until the node comes back and reports what
 * happened. Every node-side call is scoped to runs targeted at that node;
 * anything else is reported as not found.
 */
import { antigravityCommandProblem } from "../agent/exec/antigravity.ts";
import { antigravityModelId, antigravityModelKind, antigravityPlan } from "../config/antigravity-models.ts";
import type { Database } from "bun:sqlite";
import { redactText } from "../agent/redact.ts";
import { randomInt } from "node:crypto";
import {
  DEFAULT_EFFORT,
  EFFORT_LEVELS,
  HARNESS_EFFORTS,
  MODEL_TIERS,
  type EffortLevel,
  type HubConfig,
  type ModelTier,
  type TargetConfig,
} from "../config/schema.ts";
import {
  TERMINAL_RUN_STATES,
  isRunProfile,
  type Harness,
  type JobSpec,
  type RunDetail,
  type RunProfile,
  type RunState,
  type RunSummary,
  type TargetInfo,
  type TargetsResponse,
  type ThreadInfo,
  type TerminalRunState,
  type JobAccess,
  type Preflight,
  type RunAccess,
  type RunApproval,
  type RunChanges,
  type RunWork,
  type RunDenial,
  type RunLogResponse,
  type SessionEventOut,
} from "../shared/api.ts";
import { describePool, observeRun, poolFor, poolStatus } from "./quota.ts";
import { linkModelDecision, tierModels } from "./router/modelgate.ts";
import { recordDecisionOutcome, takeDecision } from "./router/pipeline.ts";
import { describeLoad } from "../shared/load.ts";
import { cautionFor } from "../shared/work.ts";
import { loadHoldReason } from "./router/load-guard.ts";
import { machineLoad, rankTargets } from "./router/machines.ts";
import { hideHubTokens } from "../shared/hub-token.ts";
import { targetDown } from "./health.ts";
import { folderLeft } from "./work-folders.ts";
import type { MachineStatus } from "./machine-status.ts";
import type { MachineLoad, ModelGateDecision } from "../shared/api.ts";
import { MAX_TAGS, TAG_PATTERN } from "../shared/limits.ts";
import { personOf, RUN_VISIBLE, runParams, teamOn, type Viewer } from "./team.ts";

export const LEASE_MS = 90_000;
const MAX_PROMPT_CHARS = 100_000;
const MAX_TITLE_CHARS = 120;
const MAX_FINAL_CHARS = 200_000;
const MAX_PREFLIGHT_CHARS = 32_000;
const MAX_DENIALS = 50;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,127}$/;
const NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,199}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const RUN_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
// research reads like read (a target's max_profile is read or edit); what it adds is checked on its own (place).
const PROFILE_RANK: Record<RunProfile, number> = { read: 0, research: 0, edit: 1 };

export class RunError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface RunRow {
  id: string;
  requester: string;
  /** Team mode: whose job it is, also after the machine that sent it went to someone else. */
  owner: string | null;
  target_node: string;
  harness: Harness;
  model: string | null;
  profile: RunProfile;
  repo: string | null;
  title: string;
  prompt: string;
  state: RunState;
  created_at: number;
  claimed_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  lease_until: number | null;
  claims: number;
  cancel_requested_at: number | null;
  timeout_seconds: number;
  cwd: string | null;
  branch: string | null;
  session_native_id: string | null;
  session_id: string | null;
  exit_code: number | null;
  error: string | null;
  error_kind: string | null;
  final_text: string | null;
  question: string | null;
  usage_json: string | null;
  activity: string | null;
  activity_at: number | null;
  parent_id: string | null;
  workdir_id: string | null;
  resume_ref: string | null;
  harness_ref: string | null;
  notify: string | null;
  notify_node: string | null;
  notify_state: string | null;
  notify_attempts: number;
  notify_lease_until: number | null;
  notify_error: string | null;
  pool: string | null;
  no_fallback: number;
  rerouted_from: string | null;
  rerouted_to: string | null;
  route_note: string | null;
  access_json: string | null;
  preflight_json: string | null;
  changes_json: string | null;
  work_json: string | null;
  denials_json: string | null;
  tier: ModelTier | null;
  asked_json: string | null;
  load_json: string | null;
  effort: string | null;
  effort_asked: string | null;
  model_resolved: string | null;
  model_note: string | null;
  model_decision_id: string | null;
  workdir_reserved_until: number | null;
  workdir_removed_at: number | null;
  workdir_close_token: string | null;
  tags: string | null;
  approval_json: string | null;
  approvals_json: string | null;
  /** Server-private: where a question for the owner was sent (see owner-telegram.ts). */
  approval_owner_json: string | null;
  by_person: number;
  resolved_at: number | null;
  resolved_by: string | null;
  resolution: "answered" | "replied" | "redispatched" | "expired" | null;
}

export function newRunId(): string {
  let id = "r";
  for (let i = 0; i < 6; i++) id += RUN_ID_ALPHABET[randomInt(RUN_ID_ALPHABET.length)];
  return id;
}

function isTerminal(state: string): state is TerminalRunState {
  return (TERMINAL_RUN_STATES as readonly string[]).includes(state);
}

/** "*", "node:*" or an exact "node:harness". */
export function matchesTarget(pattern: string, target: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(":*")) return target.startsWith(pattern.slice(0, -1));
  return pattern === target;
}

/** One line, at most `max` chars. */
function line(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = value.replace(/\s+/g, " ").trim();
  if (!flat) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return value.length > max ? `${value.slice(0, max)}\n…[truncated]` : value;
}

function toSummary(r: RunRow, now: number): RunSummary {
  return {
    id: r.id,
    requester: r.requester,
    target_node: r.target_node,
    harness: r.harness,
    model: r.model,
    model_resolved: r.model_resolved ?? null,
    tier: r.tier ?? null,
    effort: r.effort ?? null,
    profile: r.profile,
    repo: r.repo,
    title: r.title,
    state: r.state,
    stale: (r.state === "claimed" || r.state === "running") && r.lease_until !== null && r.lease_until < now,
    created_at: r.created_at,
    started_at: r.started_at,
    finished_at: r.finished_at,
    activity: r.activity,
    error: r.error,
    session_id: r.session_id,
    parent_id: r.parent_id,
    notify: r.notify,
    pool: r.pool,
    rerouted_from: r.rerouted_from,
    rerouted_to: r.rerouted_to,
    tags: r.tags ? r.tags.split(",") : [],
    awaiting_approval: !isTerminal(r.state) && shownApproval(r, now)?.decision === null,
    question_for: questionFor(r),
    resolved_at: r.resolved_at ?? null,
    resolution: r.resolution ?? null,
    resolved_by: r.resolved_by ?? null,
  };
}

/** States that end with something for someone to act on, until resolved (resolveQuestions, expireQuestions). */
export const QUESTION_STATES = ["needs_input", "blocked"] as const;

/**
 * Who a needs_input/blocked run's question is for: the dispatching agent by default; the owner when a
 * person dispatched it or it wakes the owner directly (notify "telegram:dm").
 */
export function questionFor(r: Pick<RunRow, "state" | "by_person" | "notify">): "requester" | "owner" | null {
  if (!(QUESTION_STATES as readonly string[]).includes(r.state)) return null;
  return r.by_person === 1 || r.notify === "telegram:dm" ? "owner" : "requester";
}

/**
 * A run that succeeded closes the questions it answers: every unresolved needs_input/blocked run up its
 * reply chain ("answered"), and earlier ones with the same prompt on the same target ("redispatched").
 * Returns how many were resolved.
 */
export function resolveQuestions(
  db: Database,
  r: Pick<RunRow, "id" | "parent_id" | "requester" | "prompt" | "target_node" | "harness" | "created_at">,
  now: number,
): number {
  let n = 0;
  const seen = new Set<string>([r.id]);
  let parentId = r.parent_id;
  while (parentId && !seen.has(parentId) && seen.size < 50) {
    seen.add(parentId);
    const p = db.query("SELECT id, parent_id FROM runs WHERE id = ?").get(parentId) as { id: string; parent_id: string | null } | null;
    if (!p) break;
    n += db
      .query(
        `UPDATE runs SET resolved_at = ?, resolution = 'answered', resolved_by = ?
         WHERE id = ? AND state IN ('needs_input', 'blocked') AND (resolved_at IS NULL OR resolution = 'replied')`,
      )
      .run(now, r.id, p.id).changes;
    parentId = p.parent_id;
  }
  // A redispatch is a new root run from the same requester; a reply's prompt ("go on") says nothing.
  if (r.parent_id) return n;
  n += db
    .query(
      `UPDATE runs SET resolved_at = ?, resolution = 'redispatched', resolved_by = ?
       WHERE state IN ('needs_input', 'blocked') AND resolved_at IS NULL AND parent_id IS NULL
         AND requester = ? AND target_node = ? AND harness = ? AND prompt = ? AND created_at <= ? AND id != ?`,
    )
    .run(now, r.id, r.requester, r.target_node, r.harness, r.prompt, r.created_at, r.id).changes;
  return n;
}

/** Marks needs_input/blocked runs nobody resolved within rules.question_expiry_days (default 14) as expired. Returns how many. */
export function expireQuestions(db: Database, config: HubConfig, now: number): number {
  const days = config.rules?.question_expiry_days ?? 14;
  return db
    .query(
      `UPDATE runs SET resolved_at = ?, resolution = 'expired', resolved_by = NULL
       WHERE state IN ('needs_input', 'blocked') AND resolved_at IS NULL AND COALESCE(finished_at, created_at) < ?`,
    )
    .run(now, now - days * 86_400_000).changes;
}

function toDetail(db: Database, r: RunRow, config: HubConfig, now: number): RunDetail {
  let usage: Record<string, number> | null = null;
  try {
    usage = r.usage_json ? (JSON.parse(r.usage_json) as Record<string, number>) : null;
  } catch {
    usage = null;
  }
  return {
    ...toSummary(r, now),
    prompt: r.prompt,
    claimed_at: r.claimed_at,
    cancel_requested_at: r.cancel_requested_at,
    timeout_seconds: r.timeout_seconds,
    cwd: r.cwd,
    branch: r.branch,
    session_native_id: r.session_native_id,
    exit_code: r.exit_code,
    error_kind: r.error_kind,
    final_text: r.final_text,
    question: r.question,
    usage,
    note: config.targets?.[`${r.target_node}:${r.harness}`]?.note ?? null,
    replies: (db.query("SELECT id FROM runs WHERE parent_id = ? ORDER BY created_at, id").all(r.id) as { id: string }[]).map((x) => x.id),
    notify_state: r.notify_state,
    notify_error: r.notify_error,
    route_note: r.route_note,
    model_note: r.model_note ?? null,
    access: storedAccess(r.access_json),
    preflight: parseJson<Preflight>(r.preflight_json),
    denials: parseJson<RunDenial[]>(r.denials_json) ?? [],
    changes: parseJson<RunChanges>(r.changes_json),
    work: parseJson<RunWork>(r.work_json),
    caution: cautionFor(r.state, parseJson<RunWork>(r.work_json), r.final_text),
    approval: shownApproval(r, now),
    approvals: parseJson<RunApproval[]>(r.approvals_json) ?? [],
    load: parseJson<MachineLoad>(r.load_json),
    relaunch_of: (db.query("SELECT run_id FROM dropped_runs WHERE relaunch_id = ?").get(r.id) as { run_id: string } | null)?.run_id ?? null,
  };
}

/**
 * A run's approval as anyone reading it should see it. The refusal of a question nobody answered is
 * written down when its node next reports; a node that has gone quiet mustn't leave it looking open.
 */
export function shownApproval(r: Pick<RunRow, "approval_json">, now: number): RunApproval | null {
  const a = parseJson<RunApproval>(r.approval_json);
  return a && a.decision === null && a.expires_at <= now ? expired(a) : a;
}

function expired(a: RunApproval): RunApproval {
  return { ...a, decision: "deny", decided_by: "hub", decided_at: a.expires_at, message: "nobody answered in time" };
}

function parseJson<T>(json: string | null): T | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

function row(db: Database, id: string): RunRow | null {
  return db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
}

/** A run as seen by the node it targets; anyone else gets "not found". */
function nodeRow(db: Database, node: string, id: string): RunRow {
  const r = row(db, id);
  if (!r || r.target_node !== node) throw new RunError(404, "run_not_found", `no run ${id} for this node`);
  return r;
}

/** "openclaw:<topic>" wakes that topic's session; "telegram:dm" only posts a note to the owner's bot DM. */
const NOTIFY_PATTERN = /^(openclaw:[0-9]{1,15}|telegram:dm)$/;

/**
 * The node that delivers notifications: the one whose OpenClaw harness has
 * `notify.telegram_group` ("openclaw:<topic>") or `notify.telegram_dm` ("telegram:dm"); it runs the gateway.
 */
export function notifyNode(config: HubConfig, kind: "topic" | "dm" = "topic"): string | undefined {
  for (const [name, n] of Object.entries(config.nodes)) {
    const notify = (n.harnesses.openclaw as { notify?: { telegram_group?: unknown; telegram_dm?: unknown } } | undefined)?.notify;
    const id = kind === "dm" ? notify?.telegram_dm : notify?.telegram_group;
    // A group id is negative; a DM chat id is a user id (positive), as the delivering node checks.
    const valid = kind === "dm" ? /^[0-9]{5,20}$/ : /^-?[0-9]{5,20}$/;
    if ((typeof id === "string" || typeof id === "number") && valid.test(String(id))) return name;
  }
  return undefined;
}

function parseNotify(config: HubConfig, requester: string, raw: unknown): { notify: string; node: string } | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !NOTIFY_PATTERN.test(raw)) {
    throw new RunError(400, "invalid_request", 'notify must be "openclaw:<telegram topic id>" or "telegram:dm"');
  }
  const dm = raw === "telegram:dm";
  const node = notifyNode(config, dm ? "dm" : "topic");
  if (!node) {
    const key = dm ? "telegram_dm" : "telegram_group";
    throw new RunError(400, "notify_unavailable", `no node has OpenClaw notifications configured (harnesses.openclaw.notify.${key})`);
  }
  // Waking an OpenClaw session is as much as dispatching to it.
  const allowed = config.rules?.dispatch_matrix?.[requester] ?? [];
  if (!allowed.some((p) => matchesTarget(p, `${node}:openclaw`))) {
    throw new RunError(403, "not_allowed", `node "${requester}" may not wake OpenClaw on ${node} (rules.dispatch_matrix)`);
  }
  return { notify: raw, node };
}

export function mayDispatch(config: HubConfig, node: string, to: string): boolean {
  return (config.rules?.dispatch_matrix?.[node] ?? []).some((p) => matchesTarget(p, to));
}

/** Whether `requester` can have `notify` woken now (see parseNotify). */
export function isNotifyAllowed(config: HubConfig, requester: string, notify: string): boolean {
  try {
    return parseNotify(config, requester, notify) !== undefined;
  } catch (err) {
    if (err instanceof RunError) return false;
    throw err;
  }
}

/** A reply's link to its thread (see replyRun). */
interface ThreadLink {
  parent_id: string;
  workdir_id: string;
  resume_ref: string;
  /** The thread's model and tier: a reply on the same model keeps the tier. */
  model: string | null;
  tier: ModelTier | null;
}

/** The model gate's pick for a new run (see router/modelgate.ts), or a tier carried over from another run. */
interface TierChoice {
  tier: ModelTier;
  /** How the tier was chosen, for the run's model_note. */
  note: string;
  /** The logged gate decision, when there was one. */
  decisionId?: string;
}

/** Where a run will go and what it may do there, checked against hub.yaml for the asking node. */
interface Placement {
  to: string;
  target: TargetConfig;
  model: string | undefined;
  profile: RunProfile;
  repo: string | null;
  timeoutSeconds: number;
  /** Set when the requested timeout was over the target's ceiling. */
  timeoutNote?: string;
  /** The tier `model` came from (null: named, a default_model, or the harness default). */
  tier: ModelTier | null;
  effort: EffortLevel | undefined;
  /** The effort the request named (a fallback re-resolves this on its own harness, not `effort`). */
  effortAsked: EffortLevel | undefined;
  /** How the model (and effort, when adjusted) was chosen. */
  modelNote: string;
}

/** The model a target runs when a run names none: its top tier's first model, else default_model. */
export function defaultModelOf(t: TargetConfig): string | undefined {
  return t.tiers ? t.tiers.top[0] : t.default_model;
}

/** The id a harness's CLI knows `model` by (only Antigravity has short names today). */
function canonicalModel(harness: string, model: string): string {
  return harness === "antigravity" ? antigravityModelId(model) : model;
}

/** Whether `list` (an allowlist) names `model`, a resolved id, under either spelling. */
function modelListHas(harness: string, list: readonly string[], model: string): boolean {
  return list.some((m) => m === model || canonicalModel(harness, m) === model);
}

/**
 * The effort `harness` runs at: the requested level, or the nearest lower one
 * its CLI takes (codex's "ultra" is claude's "max"); OpenClaw takes none.
 */
function effortFor(harness: string, requested: EffortLevel): { effort: EffortLevel | undefined; note?: string } {
  const ok = HARNESS_EFFORTS[harness] ?? [];
  if (ok.includes(requested)) return { effort: requested };
  if (!ok.length) return { effort: undefined, note: `${harness} takes no effort level, so "${requested}" is ignored` };
  const lower = EFFORT_LEVELS.slice(0, EFFORT_LEVELS.indexOf(requested)).filter((e) => ok.includes(e));
  const effort = lower[lower.length - 1] ?? ok[0]!;
  return { effort, note: `effort ${effort} (${harness} has no "${requested}")` };
}

/**
 * Every check a new run on `to` must pass; throws RunError. `b` holds
 * model/tier/effort/profile/repo/timeout_minutes; `gate` is the model gate's
 * tier when `b` names neither a model nor a tier.
 */
function place(config: HubConfig, requester: string, to: string, b: Record<string, unknown>, gate?: TierChoice): Placement {
  const target: TargetConfig | undefined = config.targets?.[to];
  if (!target || !target.enabled) {
    const known = Object.entries(config.targets ?? {})
      .filter(([k, t]) => t.enabled && (!config.team || mayDispatch(config, requester, k)))
      .map(([k]) => k);
    throw new RunError(404, "unknown_target", `no dispatch target "${to}" (known: ${known.join(", ") || "none"})`);
  }
  const allowed = config.rules?.dispatch_matrix?.[requester] ?? [];
  if (!allowed.some((p) => matchesTarget(p, to))) {
    throw new RunError(403, "not_allowed", `node "${requester}" may not dispatch to ${to} (rules.dispatch_matrix)`);
  }

  const harness = to.split(":")[1]!;
  const named = b.model !== undefined && b.model !== null && b.model !== "";
  const askedTier = b.tier !== undefined && b.tier !== null && b.tier !== "";
  if (askedTier && !(MODEL_TIERS as readonly unknown[]).includes(b.tier)) {
    throw new RunError(400, "invalid_request", `tier must be one of ${MODEL_TIERS.join("|")}`);
  }
  if (named && askedTier) throw new RunError(400, "invalid_request", "name a model or a tier, not both");
  let model: string | undefined;
  let tier: ModelTier | null = null;
  let modelNote: string;
  if (named) {
    model = b.model as string;
    modelNote = "named in the request";
  } else if (target.tiers) {
    tier = askedTier ? (b.tier as ModelTier) : (gate?.tier ?? "top");
    model = tierModels(target.tiers, tier)![0];
    modelNote = askedTier ? `${tier} tier (asked for)` : (gate?.note ?? `${tier} tier (no model gate for this run)`);
  } else {
    model = target.default_model;
    const why = model ? `${to}'s default_model` : `${harness}'s own default model`;
    modelNote = askedTier ? `${why}; ${to} has no tiers, so the ${b.tier} tier doesn't apply` : why;
  }
  if (model !== undefined && (typeof model !== "string" || !MODEL_PATTERN.test(model))) {
    throw new RunError(400, "invalid_request", "invalid model name");
  }
  const modelAsked = model;
  // agy only knows full ids ("gemini-4-neon"), never the bare family word people type.
  if (harness === "antigravity" && model !== undefined) model = antigravityModelId(model);
  if (model !== undefined && target.models && !modelListHas(harness, target.models, model)) {
    throw new RunError(403, "model_not_allowed", `${to} allows models: ${target.models.join(", ")}`);
  }

  let effort: EffortLevel | undefined;
  let effortAsked: EffortLevel | undefined;
  if (b.effort !== undefined && b.effort !== null && b.effort !== "") {
    if (!(EFFORT_LEVELS as readonly unknown[]).includes(b.effort)) {
      throw new RunError(400, "invalid_request", `effort must be one of ${EFFORT_LEVELS.join("|")}`);
    }
    effortAsked = b.effort as EffortLevel;
    const e = effortFor(harness, effortAsked);
    effort = e.effort;
    if (e.note) modelNote = `${modelNote}; ${e.note}`;
  } else if ((HARNESS_EFFORTS[harness] ?? []).length) {
    effort = target.default_effort ?? DEFAULT_EFFORT;
    // Not every Antigravity model takes an effort, and a default must never be what makes a run fail.
    if (harness === "antigravity" && !target.default_effort && antigravityModelKind(model).kind === "unknown") effort = undefined;
    if (tier === "worker" && target.tiers?.worker_effort) effort = target.tiers.worker_effort;
  }
  if (harness === "antigravity") {
    const plan = antigravityPlan(modelAsked, effort);
    effort = plan.effort;
    // A default effort adjusted to the model is routine; only say so when the request named one.
    if (plan.note && (effortAsked !== undefined || plan.note.startsWith("model "))) modelNote = `${modelNote}; ${plan.note}`;
  }

  if (b.profile !== undefined && !isRunProfile(b.profile)) {
    throw new RunError(400, "invalid_request", 'profile must be "read", "research" or "edit"');
  }
  // research: Hub's index through the hub CLI, which only Claude's allow-list can hold to its read commands.
  if (b.profile === "research" && harness !== "claude") {
    throw new RunError(400, "profile_unsupported", 'the "research" profile is for claude targets');
  }
  // Unnamed = the most the target allows.
  let profile: RunProfile = (b.profile as RunProfile | undefined) ?? target.max_profile;

  let repo: string | null = null;
  if (b.repo !== undefined && b.repo !== null && b.repo !== "") {
    if (typeof b.repo !== "string") throw new RunError(400, "invalid_request", "invalid repo");
    const rc = config.repos?.[b.repo];
    if (!rc) throw new RunError(404, "unknown_repo", `no repo "${b.repo}" in hub.yaml repos`);
    if (rc.policy === "forbidden") throw new RunError(403, "repo_forbidden", `repo "${b.repo}" is forbidden for dispatch`);
    const [node] = to.split(":");
    if (!rc.paths[node!]) throw new RunError(400, "repo_not_on_node", `repo "${b.repo}" has no path on ${node}`);
    if (rc.policy === "readonly") {
      if (b.profile === "edit") throw new RunError(403, "repo_readonly", `repo "${b.repo}" is read-only for dispatch`);
      if (profile === "edit") profile = "read";
    }
    repo = b.repo;
  }
  if (PROFILE_RANK[profile] > PROFILE_RANK[target.max_profile]) {
    throw new RunError(403, "profile_not_allowed", `${to} allows at most the "${target.max_profile}" profile`);
  }

  let timeoutSeconds = target.timeout_minutes * 60;
  let timeoutNote: string | undefined;
  if (b.timeout_minutes !== undefined) {
    const m = b.timeout_minutes;
    if (typeof m !== "number" || !Number.isInteger(m) || m < 1) {
      throw new RunError(400, "invalid_request", "timeout_minutes must be a positive integer");
    }
    // Up to the target's ceiling, above or below its default.
    const ceiling = Math.max(target.timeout_minutes, target.max_timeout_minutes ?? target.timeout_minutes);
    timeoutSeconds = Math.min(ceiling, m) * 60;
    if (m > ceiling) timeoutNote = `timeout capped at ${ceiling} min (targets.${to}.max_timeout_minutes)`;
  }
  return { to, target, model, profile, repo, timeoutSeconds, timeoutNote, tier, effort, effortAsked, modelNote };
}

/** Why a dispatch like `b` couldn't go to `to` by its settings, or undefined. Load, usage and logins are looked at elsewhere. */
export function refusal(config: HubConfig, requester: string, to: string, b: Record<string, unknown>): string | undefined {
  try {
    const p = place(config, requester, to, b);
    parseAccess(config, to, p.profile, p.repo, b);
    return undefined;
  } catch (err) {
    if (err instanceof RunError) return err.message;
    throw err;
  }
}

const MAX_PATH_CHARS = 1000;
const MAX_READ_PATHS = 10;
const MAX_ALLOW_COMMANDS = 20;
/** A worktree base: "pr:<n>", or a ref/sha that can't be read as a git option. */
const BASE_PATTERN = /^(pr:[0-9]{1,7}|[A-Za-z0-9_][A-Za-z0-9._/-]{0,199})$/;

/** An absolute path in the node's own form (the node expands ~ and %VARS% and resolves symlinks). */
function checkNodePath(config: HubConfig, node: string, value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PATH_CHARS || /[\0\r\n]/.test(value)) {
    throw new RunError(400, "invalid_request", `invalid ${what}`);
  }
  const p = value.trim();
  const os = config.nodes[node]?.os;
  const absolute =
    os === "windows" ? /^([A-Za-z]:[\\/]|%(USERPROFILE|LOCALAPPDATA|APPDATA)%([\\/]|$)|~([\\/]|$))/i.test(p) : /^(\/|~(\/|$))/.test(p);
  if (!absolute) throw new RunError(400, "invalid_request", `${what} must be an absolute path on ${node} ("${p}")`);
  if (p.split(/[\\/]/).includes("..")) throw new RunError(400, "invalid_request", `${what} may not contain ".." ("${p}")`);
  return p;
}

/**
 * The run's path and permission settings, checked as far as the hub can (the
 * node resolves the paths and enforces its path_roots and protected paths in
 * its preflight). Every claude/codex run gets one; OpenClaw runs take none.
 */
export function parseAccess(config: HubConfig, to: string, profile: RunProfile, repo: string | null, b: Record<string, unknown>): RunAccess | null {
  const [node, harness] = to.split(":") as [string, Harness];
  const given = (k: string) => b[k] !== undefined && b[k] !== null && b[k] !== false && b[k] !== "" && !(Array.isArray(b[k]) && b[k].length === 0);
  const keys = ["path", "read_paths", "authorize_paths", "base", "in_place", "mode", "publish", "allow_commands", "check", "no_sandbox", "allow_hosts"];
  if (harness === "openclaw") {
    const k = keys.find(given);
    if (k) throw new RunError(400, "access_unsupported", `${k} is for claude and codex targets, not OpenClaw`);
    return null;
  }
  for (const k of ["authorize_paths", "in_place", "publish", "check", "no_sandbox"]) {
    if (b[k] !== undefined && typeof b[k] !== "boolean") throw new RunError(400, "invalid_request", `${k} must be a boolean`);
  }
  const path = given("path") ? checkNodePath(config, node, b.path, "path") : null;
  if (path && repo) throw new RunError(400, "invalid_request", "use either repo or path, not both");
  let readPaths: string[] = [];
  if (given("read_paths")) {
    if (!Array.isArray(b.read_paths) || b.read_paths.length > MAX_READ_PATHS) {
      throw new RunError(400, "invalid_request", `read_paths must be a list of at most ${MAX_READ_PATHS} paths`);
    }
    readPaths = b.read_paths.map((x) => checkNodePath(config, node, x, "read path"));
  }
  const authorize = b.authorize_paths === true;
  if (authorize && !path && readPaths.length === 0) throw new RunError(400, "invalid_request", "authorize_paths needs a path or read_paths");
  if (authorize && config.nodes[node]?.task_paths === false) {
    throw new RunError(403, "task_paths_disabled", `${node} doesn't take task-authorized paths (nodes.${node}.task_paths); use its path_roots`);
  }
  const inPlace = b.in_place === true;
  if (inPlace && !path) throw new RunError(400, "invalid_request", "in_place needs a path");
  if (inPlace && profile !== "edit") throw new RunError(400, "invalid_request", "in_place is for edit runs (a read run already reads the path in place)");
  let base: string | null = null;
  // An unset shell variable, most likely: starting from the checkout as it stands would be the wrong code.
  if (b.base === "") throw new RunError(400, "invalid_request", "base is empty; name a branch, a commit or pr:<number>");
  if (given("base")) {
    if (typeof b.base !== "string" || !BASE_PATTERN.test(b.base) || b.base.includes("..")) {
      throw new RunError(400, "invalid_request", 'base must be a ref, a commit sha or "pr:<number>"');
    }
    if ((!path && !repo) || inPlace) throw new RunError(400, "invalid_request", "base needs a repo or a git path, and not in_place (it starts a worktree)");
    if (repo && config.repos?.[repo]?.policy !== "worktree") {
      throw new RunError(403, "repo_readonly", `repo "${repo}" is read-only for dispatch, and base makes a worktree, which writes into its .git; leave base out to read the checkout as it is`);
    }
    base = b.base;
  }
  if (b.mode !== undefined && b.mode !== "allowlist" && b.mode !== "auto" && b.mode !== "ask") {
    throw new RunError(400, "invalid_request", 'mode must be "allowlist", "auto" or "ask"');
  }
  // Resolve centrally so CLI, routed dispatches and API clients all get the harness reviewer.
  const mode = (b.mode as RunAccess["mode"] | undefined)
    ?? (profile === "edit" && (harness === "claude" || harness === "codex") ? "auto" : "allowlist");
  // A research run's commands are a fixed set (preflight.ts), so what one could do is known from its profile alone.
  if (profile === "research" && (mode !== "allowlist" || given("allow_commands"))) {
    throw new RunError(400, "access_unsupported", "a research run takes no other commands and no auto or ask mode; use a read run for those");
  }
  if (harness === "antigravity" && (mode !== "allowlist" || b.publish === true)) {
    throw new RunError(400, "mode_unsupported", "Antigravity supports allowlist mode; auto, ask and publish are not supported");
  }
  // Claude: its auto-mode reviewer. Codex: its approval reviewer. Both answer what would otherwise be refused.
  if (mode === "auto" && profile !== "edit") {
    throw new RunError(400, "mode_unsupported", "auto mode is for edit runs (a read run has nothing for a reviewer to approve)");
  }
  // Codex's reviewer can let a command out of the sandbox, and Codex takes no deny list from hub: what
  // Claude runs are denied in every mode would only be an instruction to it. Nodes can explicitly turn it off.
  if (mode === "auto" && harness === "codex" && config.nodes[node]?.codex_auto === false) {
    throw new RunError(
      400,
      "mode_unsupported",
      `auto mode on codex is off for ${node} (nodes.${node}.codex_auto): its reviewer can approve a command out of the sandbox, and hub can't hold it to a deny list`,
    );
  }
  // The requester answers instead (hub runs approve). Codex asks through `codex app-server`, a second way of
  // running it that also loads the user's own exec rules (a command one allows runs outside the sandbox with
  // no question), so the node's owner turns it on.
  if (mode === "ask" && harness === "codex" && config.nodes[node]?.codex_ask !== true) {
    throw new RunError(
      400,
      "mode_unsupported",
      `ask mode on codex is off for ${node} (nodes.${node}.codex_ask): it runs codex through app-server, which loads the user's own exec rules, and a command one of them allows runs outside the sandbox with no question`,
    );
  }
  if (mode === "ask" && harness !== "claude" && harness !== "codex") {
    throw new RunError(400, "mode_unsupported", "ask mode is for claude and codex targets");
  }
  const publish = b.publish === true;
  if (publish && profile !== "edit") throw new RunError(400, "invalid_request", "publish is for edit runs");
  let allow: string[] = [];
  if (given("allow_commands")) {
    if (harness !== "claude" && harness !== "antigravity") throw new RunError(400, "access_unsupported", "allow_commands is for claude and antigravity targets");
    if (!Array.isArray(b.allow_commands) || b.allow_commands.length > MAX_ALLOW_COMMANDS) {
      throw new RunError(400, "invalid_request", `allow_commands must be a list of at most ${MAX_ALLOW_COMMANDS} patterns`);
    }
    // A bare pattern is a Bash command; the only other form is PowerShell(...) (Windows). Never a file tool.
    allow = b.allow_commands.map((c) => {
      const t = typeof c === "string" ? c.trim() : "";
      if (!/^[^\r\n\0()]{1,200}$/.test(t) && !/^PowerShell\([^\r\n\0()]{1,200}\)$/.test(t)) {
        throw new RunError(400, "invalid_request", `invalid command pattern "${String(c)}" (a command, or PowerShell(<command>))`);
      }
      if (harness === "antigravity") {
        const problem = profile !== "edit" ? "Antigravity read runs cannot grant shell commands" : antigravityCommandProblem(t);
        if (problem) throw new RunError(400, "access_unsupported", problem);
      }
      return t;
    });
  }
  const noSandbox = b.no_sandbox === true;
  if (noSandbox && harness !== "claude") throw new RunError(400, "access_unsupported", "no_sandbox is for claude targets (codex always runs in its own sandbox)");
  if (noSandbox && profile !== "edit") throw new RunError(400, "invalid_request", "no_sandbox is for edit runs (a read run has no sandbox to skip)");
  if (noSandbox && config.nodes[node]?.claude_sandbox === "required") {
    throw new RunError(403, "sandbox_required", `${node} requires the claude sandbox (nodes.${node}.claude_sandbox: required)`);
  }
  // Without the sandbox only the allow-list runs unattended, which has no installs or builds.
  if (noSandbox && mode === "allowlist" && allow.length === 0) {
    throw new RunError(
      400,
      "invalid_request",
      'no_sandbox needs mode "auto" or "ask", or allow_commands: without the sandbox only allow-listed commands run, and installs/builds (npm, npx, eas) are not on it',
    );
  }
  let hosts: string[] = [];
  if (given("allow_hosts")) {
    if (harness !== "claude") throw new RunError(400, "access_unsupported", "allow_hosts is for claude targets (it widens the claude sandbox's network)");
    if (profile !== "edit") throw new RunError(400, "invalid_request", "allow_hosts is for edit runs (only they run in the sandbox)");
    if (noSandbox) throw new RunError(400, "invalid_request", "allow_hosts is for sandboxed runs; no_sandbox already reaches every host");
    const n = config.nodes[node];
    if (n?.os !== "linux" || n.claude_sandbox === "off") {
      throw new RunError(400, "access_unsupported", `allow_hosts needs the claude sandbox, which ${node} doesn't use (Linux only; nodes.${node}.claude_sandbox)`);
    }
    if (n.task_hosts === false) throw new RunError(403, "task_hosts_disabled", `${node} doesn't take per-run hosts (nodes.${node}.task_hosts); its sandbox_domains apply`);
    if (!Array.isArray(b.allow_hosts) || b.allow_hosts.length > MAX_ALLOW_HOSTS) {
      throw new RunError(400, "invalid_request", `allow_hosts must be a list of at most ${MAX_ALLOW_HOSTS} domains`);
    }
    hosts = [
      ...new Set(
        b.allow_hosts.map((h) => {
          const t = typeof h === "string" ? h.trim().toLowerCase() : "";
          if (!validHost(t)) throw new RunError(400, "invalid_request", `invalid host "${String(h)}" (a domain name, or *.domain; no IP addresses)`);
          return t;
        }),
      ),
    ];
  }
  return {
    path,
    read_paths: readPaths,
    authorize_paths: authorize,
    base,
    in_place: inPlace,
    mode,
    publish,
    allow_commands: allow,
    check: b.check === true,
    ...(noSandbox ? { no_sandbox: true } : {}),
    ...(hosts.length ? { allow_hosts: hosts } : {}),
  };
}

const MAX_ALLOW_HOSTS = 20;
/** A domain with at least one dot, optionally "*." in front (Claude's sandbox wildcard); no ports, paths or bare "*". */
const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** The last label is a name (letters, or punycode), so never an IP literal, which the sandbox would let through to private and loopback addresses. */
const TLD_PATTERN = /\.([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export function validHost(h: string): boolean {
  if (h.length > 253 || !HOST_PATTERN.test(h) || !TLD_PATTERN.test(h)) return false;
  const base = h.replace(/^\*\./, "");
  try {
    return new URL(`https://${base}/`).hostname === base;
  } catch {
    return false;
  }
}

/** A stored RunAccess, or null (runs from before `--path` existed, OpenClaw runs). The claim's note (claimedApprovalSeconds) is left out, so it never reaches a view or a reply. */
function storedAccess(json: string | null): RunAccess | null {
  if (!json) return null;
  try {
    const { approval_timeout_seconds: _claimed, ...access } = JSON.parse(json) as RunAccess & { approval_timeout_seconds?: number };
    return access;
  } catch {
    return null;
  }
}

/** The approval timeout the run's node was told at its last claim, noted in the stored access (older rows have none). */
function claimedApprovalSeconds(json: string | null): number | undefined {
  if (!json) return undefined;
  try {
    const n = (JSON.parse(json) as { approval_timeout_seconds?: unknown }).approval_timeout_seconds;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** What a reply may add to its thread's access. Paths, publish, in_place and no_sandbox stay as the thread has them. */
const REPLY_ACCESS_KEYS = ["mode", "allow_commands", "allow_hosts"] as const;

/**
 * A reply's access: the access of the run it answers, plus what the reply adds (auto mode, command
 * patterns, sandbox hosts). The sum goes through a new run's checks for the node asking, so a reply
 * reaches nothing a new run from that node couldn't; it only saves starting the work over.
 */
function replyAccess(config: HubConfig, to: string, profile: RunProfile, parent: RunAccess | null, b: Record<string, unknown>): RunAccess | null {
  const adds = REPLY_ACCESS_KEYS.filter((k) => b[k] !== undefined && b[k] !== null && b[k] !== "" && !(Array.isArray(b[k]) && (b[k] as unknown[]).length === 0));
  if (!parent) {
    if (adds.length) throw new RunError(400, "access_unsupported", `${adds[0]} can't be added to this thread: it has no access settings (an OpenClaw run, or one from before hub had them)`);
    return null;
  }
  const kept: RunAccess = { ...parent, check: false };
  if (!adds.length) return kept;
  if (b.mode !== undefined && b.mode !== null && b.mode !== "" && b.mode !== "auto" && b.mode !== "ask") {
    throw new RunError(400, "invalid_request", 'a reply can switch its thread to mode "auto" or "ask", nothing else');
  }
  const more = (k: "allow_commands" | "allow_hosts", have: string[]): string[] => {
    if (!adds.includes(k)) return have;
    if (!Array.isArray(b[k])) throw new RunError(400, "invalid_request", `${k} must be a list`);
    return [...new Set([...have, ...(b[k] as unknown[]).map((x) => (typeof x === "string" ? x.trim() : x))])] as string[];
  };
  const sum = parseAccess(config, to, profile, null, {
    mode: b.mode === "auto" || b.mode === "ask" ? b.mode : parent.mode,
    allow_commands: more("allow_commands", parent.allow_commands),
    allow_hosts: more("allow_hosts", parent.allow_hosts ?? []),
    no_sandbox: parent.no_sandbox === true,
  })!;
  return { ...kept, mode: sum.mode, allow_commands: sum.allow_commands, ...(sum.allow_hosts ? { allow_hosts: sum.allow_hosts } : {}) };
}

/** Access plus the node's path policy, as a job carries it. */
function jobAccess(config: HubConfig, node: string, a: RunAccess): JobAccess {
  const n = config.nodes[node];
  // A node that has since turned task_hosts off gets no extra hosts (and its preflight refuses the run).
  const hosts = n?.task_hosts === false ? [] : (a.allow_hosts ?? []);
  return {
    ...a,
    path_roots: n?.path_roots ?? [],
    protected_paths: n?.protected_paths ?? [],
    task_paths: n?.task_paths ?? true,
    task_hosts: n?.task_hosts ?? true,
    // Extra hosts mean nothing without the sandbox: "required" makes even an agent from before
    // allow_hosts refuse the run when it can't sandbox it, rather than run it with the network open.
    claude_sandbox: hosts.length ? "required" : (n?.claude_sandbox ?? "auto"),
    sandbox_domains: [...new Set([...(n?.sandbox_domains ?? DEFAULT_SANDBOX_DOMAINS), ...hosts])],
    // A repo that's forbidden or read-only by name stays so when it's named by path.
    repo_rules: Object.entries(config.repos ?? {}).flatMap(([name, r]) =>
      (r.policy === "forbidden" || r.policy === "readonly") && r.paths[node] ? [{ name, path: r.paths[node]!, policy: r.policy }] : [],
    ),
    ...(a.mode === "ask" ? { approval_timeout_seconds: approvalTimeoutSeconds(config) } : {}),
  };
}

const DEFAULT_SANDBOX_DOMAINS = ["github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "pypi.org", "files.pythonhosted.org"];

/** Paths and explicit permission modes stay put. Default auto may move to another reviewer-capable target. */
function pinned(a: RunAccess | null, defaultAuto = false): string | undefined {
  if (!a) return undefined;
  if (a.path || a.read_paths.length) return "its paths are on this node";
  if ((a.mode !== "allowlist" && !(defaultAuto && a.mode === "auto")) || a.allow_commands.length || a.no_sandbox || a.allow_hosts?.length) {
    return "auto and ask mode, allow_commands, --no-sandbox and --allow-host don't carry over to another harness";
  }
  // Publishing is an explicit grant to this target, not a portable default.
  if (a.publish) return "a --publish run";
  if (a.check) return "a --check run";
  return undefined;
}

function jsonCapped(value: unknown, max: number): string | null {
  if (value === undefined || value === null || typeof value !== "object") return null;
  const s = JSON.stringify(value);
  return s.length <= max ? s : null;
}

export function nodeOnline(db: Database, config: HubConfig, node: string, now: number): boolean {
  const r = db.query("SELECT last_seen_at FROM nodes WHERE name = ? AND revoked_at IS NULL").get(node) as { last_seen_at: number | null } | null;
  return !!r && r.last_seen_at !== null && now - r.last_seen_at <= config.auth.online_after_seconds * 1000;
}

/** "40 s", "12 min", "3 h", "9 days". */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

function queueExpiryMs(config: HubConfig): number {
  return (config.rules?.queue_expiry_hours ?? 72) * 3_600_000;
}

/** What the sender should know about `to` right now: its machine is offline, or its last checks say it is down. */
export function targetWarning(db: Database, config: HubConfig, to: string, now: number): string | undefined {
  const node = to.split(":")[0]!;
  const out: string[] = [];
  if (!nodeOnline(db, config, node, now)) {
    const seen = (db.query("SELECT last_seen_at AS t FROM nodes WHERE name = ? AND revoked_at IS NULL").get(node) as { t: number | null } | null)?.t ?? null;
    const expiry = queueExpiryMs(config);
    out.push(
      `${node} was offline when this was sent (${seen === null ? "never seen" : `last seen ${span(now - seen)} before`}), so the run waits until it is back` +
        (expiry > 0 ? `, and is dropped if it hasn't started within ${span(expiry)}` : ""),
    );
  }
  const down = targetDown(db, config, to, now);
  if (down) {
    out.push(`${to} was down when this was sent (${scrub(config, down.reason)}; for ${span(now - down.since_at)}, last checked ${span(now - down.checked_at)} before), so the run will probably fail`);
  }
  return out.length ? out.join("; ") : undefined;
}

/**
 * Drops runs their node never started within rules.queue_expiry_hours, so an old job doesn't start by
 * surprise when a machine comes back. They end `cancelled` with error kind "expired" (and wake whoever
 * asked to be woken). A claim that lapsed counts too, once its node has been heard from since without
 * naming the run: until then the node may be running it. Each is kept in dropped_runs for the owner to
 * start again or dismiss (dropped.ts), except a `--check`, which only asked about that moment.
 * Returns the dropped ids.
 */
export function expireQueued(db: Database, config: HubConfig, now: number): string[] {
  const ms = queueExpiryMs(config);
  if (ms <= 0) return [];
  // An older server put a lapsed claim back in the queue, also while its machine was running it. As a claim it's
  // dropped only once that machine has been heard and didn't name it.
  db.query("UPDATE runs SET state = 'claimed', lease_until = ? WHERE state = 'queued' AND claims > 0").run(now + LEASE_MS);
  const late = () =>
    db
      .query(
        `SELECT * FROM runs
         WHERE created_at < ?2
           AND (state = 'queued'
             OR (state = 'claimed' AND lease_until < ?1
                 AND lease_until < (SELECT last_seen_at FROM nodes WHERE name = runs.target_node)))`,
      )
      .all(now, now - ms) as RunRow[];
  if (!late().length) return [];
  return db.transaction(() =>
    late().map((r) => {
      const reason = whyNotStarted(db, config, r, now);
      const kept = !storedAccess(r.access_json)?.check;
      db.query(
        `UPDATE runs SET state = 'cancelled', finished_at = ?, lease_until = NULL, error_kind = 'expired', error = ? WHERE id = ?`,
      ).run(
        now,
        `not started within ${span(ms)} of being sent (${reason}), so it was dropped; ${kept ? "it is kept for the owner to start again or dismiss: hub runs dropped" : "check again if it still matters"}`,
        r.id,
      );
      if (kept) db.query("INSERT OR IGNORE INTO dropped_runs (run_id, dropped_at, reason) VALUES (?, ?, ?)").run(r.id, now, reason);
      // An answer that never got there leaves its question open again.
      db.query("UPDATE runs SET resolved_at = NULL, resolution = NULL, resolved_by = NULL WHERE resolution = 'replied' AND resolved_by = ?").run(r.id);
      return r.id;
    }),
  ).immediate();
}

/** Why a run that is being dropped never started, as far as the server can tell. */
function whyNotStarted(db: Database, config: HubConfig, r: RunRow, now: number): string {
  const node = r.target_node;
  if (r.claims > 0) return `${node} took it but never started it`;
  if (nodeOnline(db, config, node, now)) return `${node} is online now, but was away or busy for too long`;
  const seen = (db.query("SELECT last_seen_at AS t FROM nodes WHERE name = ?").get(node) as { t: number | null } | null)?.t ?? null;
  return `${node} is offline, ${seen === null ? "and was never seen" : `last seen ${span(now - seen)} before`}`;
}

/**
 * The first entry of `from`'s fallback list that the asking node may use for
 * the same work (same profile, repo and time limit), whose node is online,
 * which isn't down, and whose pool isn't limited. Undefined when there is none.
 */
function chooseFallback(
  db: Database,
  config: HubConfig,
  requester: string,
  from: { to: string; profile: RunProfile; repo: string | null; timeoutSeconds: number; tier: ModelTier | null; effortAsked: string | undefined; base?: string | null; autoReview?: boolean },
  now: number,
): { placement: Placement; pool: string } | undefined {
  for (const entry of config.targets?.[from.to]?.fallback ?? []) {
    const parts = entry.split(":");
    const to = parts.slice(0, 2).join(":");
    const model = parts.slice(2).join(":") || undefined;
    let placement: Placement;
    try {
      // The same tier (and effort) on the fallback's own models.
      placement = place(
        config,
        requester,
        to,
        {
          model,
          effort: from.effortAsked,
          profile: from.profile,
          repo: from.repo ?? undefined,
          timeout_minutes: Math.max(1, Math.ceil(from.timeoutSeconds / 60)),
        },
        from.tier ? { tier: from.tier, note: `${from.tier} tier, as on ${from.to}` } : undefined,
      );
      if (from.autoReview) {
        // Re-resolve the destination's default: Claude/Codex review or OpenClaw's own session policy.
        // Never silently downgrade to allowlist (Antigravity), or a Codex node with auto disabled.
        const access = parseAccess(config, to, placement.profile, placement.repo, carried(from));
        if (access && access.mode !== "auto") continue;
      } else if (from.base) {
        // Throws where a base can't go (OpenClaw): it is never left out on the way.
        parseAccess(config, to, placement.profile, placement.repo, { ...carried(from), mode: "allowlist" });
      }
    } catch (err) {
      if (err instanceof RunError) continue;
      throw err;
    }
    if (!nodeOnline(db, config, to.split(":")[0]!, now) || targetDown(db, config, to, now)) continue;
    const pool = poolFor(config, to, placement.model);
    if (poolStatus(db, config, pool, now).state === "limited") continue;
    return { placement, pool };
  }
  return undefined;
}

/** What of a run's access goes with it when its permissions are worked out anew on another target: the code it starts from. */
function carried(a: { base?: string | null } | null): Record<string, unknown> {
  return a?.base ? { base: a.base } : {};
}

interface NewRun {
  requester: string;
  placement: Placement;
  pool: string;
  title: string;
  prompt: string;
  notify: { notify: string; node: string } | undefined;
  thread?: ThreadLink;
  noFallback: boolean;
  reroutedFrom?: string;
  routeNote: string | null;
  access: RunAccess | null;
  modelDecisionId?: string;
  tags: string | null;
  /** A person dispatched it (see questionFor). */
  byPerson?: boolean;
  requestId?: string;
  asked?: AskedFor;
}

/** A dispatch as its sender meant it. The run's own columns say what its target, perhaps one quota chose, made of it. */
export interface AskedFor {
  to: string;
  /** Named by the sender; null: chosen by tier or default. */
  model: string | null;
  /** Asked for, or the model gate's choice. */
  tier: ModelTier | null;
  effort: string | null;
  timeout_seconds: number;
  profile: RunProfile;
  repo: string | null;
  /** The permission mode if it was named; `access` has the one it came to. */
  mode: string | null;
  access: RunAccess | null;
}

function whatIsAsked(b: Record<string, unknown>, p: Placement, access: RunAccess | null): AskedFor {
  const named = b.model !== undefined && b.model !== null && b.model !== "";
  return {
    to: p.to,
    model: named ? (p.model ?? null) : null,
    tier: p.tier ?? ((b.tier || null) as ModelTier | null),
    effort: p.effortAsked ?? null,
    timeout_seconds: p.timeoutSeconds,
    profile: p.profile,
    repo: p.repo,
    mode: typeof b.mode === "string" && b.mode ? b.mode : null,
    access,
  };
}

type AskedRow = Pick<RunRow, "asked_json" | "target_node" | "harness" | "model" | "model_note" | "tier" | "effort_asked" | "timeout_seconds" | "profile" | "repo" | "access_json" | "rerouted_from">;

/** What run `r` was sent as; for one from before hub kept that, as far as its columns tell, and those of the run it replaced. */
export function askedFor(db: Database, r: AskedRow): AskedFor {
  const kept = parseJson<AskedFor>(r.asked_json);
  if (kept) return kept;
  const replaced = r.rerouted_from ? row(db, r.rerouted_from) : null;
  if (replaced) return askedFor(db, replaced);
  const access = storedAccess(r.access_json);
  const usual = r.profile === "edit" && (r.harness === "claude" || r.harness === "codex") ? "auto" : "allowlist";
  return {
    to: `${r.target_node}:${r.harness}`,
    model: r.model_note?.startsWith("named in the request") ? r.model : null,
    tier: r.tier,
    effort: r.effort_asked,
    timeout_seconds: r.timeout_seconds,
    profile: r.profile,
    repo: r.repo,
    mode: access && access.mode !== usual ? access.mode : null,
    access,
  };
}

/** `tags` from a request: up to 5 short lowercase words (e.g. "test", "review"), stored comma-joined. */
export function parseTags(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_TAGS || raw.some((t) => typeof t !== "string" || !TAG_PATTERN.test(t))) {
    throw new RunError(400, "invalid_request", "tags must be up to 5 lowercase words (letters, digits, dashes)");
  }
  return raw.length ? [...new Set(raw as string[])].join(",") : null;
}

/** Hub jobs waiting or running on `node`'s computer, all its environments together, and its cap if it has one. */
export function hostJobs(db: Database, config: HubConfig, node: string): { host: string; count: number; limit?: number } {
  const caps = config.rules?.host_run_capacity;
  const host = config.nodes[node]?.physical_host ?? node;
  const nodes = Object.entries(config.nodes)
    .filter(([name, settings]) => (settings.physical_host ?? name) === host)
    .map(([name]) => name);
  const count = db.query<{ n: number }, string[]>(
    `SELECT COUNT(*) AS n FROM runs WHERE target_node IN (${nodes.map(() => "?").join(", ")})
     AND state IN ('queued', 'claimed', 'running')`,
  ).get(...nodes)!.n;
  return { host, count, ...(caps && Object.hasOwn(caps, host) ? { limit: caps[host]! } : {}) };
}

export function hostSlots(db: Database, config: HubConfig, node: string) {
  const { host, count, limit } = hostJobs(db, config, node);
  return limit === undefined ? undefined : { host, count, limit };
}

export function hostCapacityError(db: Database, config: HubConfig, node: string): RunError | undefined {
  const slots = hostSlots(db, config, node);
  if (!slots) return undefined;
  const { host, count, limit } = slots;
  if (count >= limit) {
    return new RunError(429, "host_capacity", `${host} has ${count} active Hub runs (limit ${limit}); retry when a slot opens`);
  }
  return undefined;
}

/** Runs are their own reservations. Call with the SQLite write lock already held. */
function insertRun(db: Database, config: HubConfig, n: NewRun, now: number): string | RunError {
  const [targetNode, harness] = n.placement.to.split(":") as [string, Harness];
  if (!n.access?.check) {
    const full = hostCapacityError(db, config, targetNode);
    if (full) return full;
  }
  let id = newRunId();
  while (row(db, id)) id = newRunId();
  db.query(
    `INSERT INTO runs (id, requester, target_node, harness, model, profile, repo, title, prompt, state, created_at, timeout_seconds,
       parent_id, workdir_id, resume_ref, notify, notify_node, notify_state, pool, no_fallback, rerouted_from, route_note, access_json,
       tier, effort, effort_asked, model_note, model_decision_id, tags, by_person, request_id, asked_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    n.requester,
    targetNode,
    harness,
    n.placement.model ?? null,
    n.placement.profile,
    n.placement.repo,
    n.title,
    n.prompt,
    now,
    n.placement.timeoutSeconds,
    n.thread?.parent_id ?? null,
    n.thread?.workdir_id ?? null,
    n.thread?.resume_ref ?? null,
    n.notify?.notify ?? null,
    n.notify?.node ?? null,
    n.notify ? "pending" : null,
    n.pool,
    n.noFallback ? 1 : 0,
    n.reroutedFrom ?? null,
    n.routeNote,
    n.access ? JSON.stringify(n.access) : null,
    n.placement.tier,
    n.placement.effort ?? null,
    n.placement.effortAsked ?? null,
    n.placement.modelNote,
    n.modelDecisionId ?? null,
    n.tags,
    n.byPerson ? 1 : 0,
    n.requestId ?? null,
    n.asked ? JSON.stringify(n.asked) : null,
  );
  return id;
}

function underRunCap(db: Database, config: HubConfig, requester: string, now: number): boolean {
  const limit = config.rules?.max_runs_per_hour ?? 30;
  const recent = db
    .query("SELECT COUNT(*) AS n FROM runs WHERE requester = ? AND created_at > ?")
    .get(requester, now - 3_600_000) as { n: number };
  return recent.n < limit;
}

/**
 * Whether a new run needs the model gate: it names neither a model nor a
 * tier, its target has tiers, and it will start a model (not a --check).
 */
export function needsModelGate(config: HubConfig, body: unknown): boolean {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const to = typeof b.to === "string" ? b.to.trim() : "";
  const empty = (v: unknown) => v === undefined || v === null || v === "";
  return Boolean(config.targets?.[to]?.tiers) && empty(b.model) && empty(b.tier) && b.check !== true;
}

/**
 * The checks createRun makes before it writes anything (target, matrix,
 * model, profile, repo, paths, notify, prompt, run cap, decision), so the
 * model gate's paid call only happens for a request that passes validation.
 * Host capacity is checked at admission after quota selects the destination.
 * Throws RunError.
 */
export function checkNewRun(db: Database, config: HubConfig, requester: string, body: unknown, now: number): void {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const to = typeof b.to === "string" ? b.to.trim() : "";
  if (!to) throw new RunError(400, "invalid_request", '"to" is required ("node:harness")');
  const placement = place(config, requester, to, b);
  checkResearchScope(db, requester, placement.profile);
  parseAccess(config, placement.to, placement.profile, placement.repo, b);
  parseNotify(config, requester, b.notify);
  parseTags(b.tags);
  const prompt = typeof b.prompt === "string" ? b.prompt : "";
  if (!prompt.trim()) throw new RunError(400, "invalid_request", "prompt is empty");
  if (prompt.length > MAX_PROMPT_CHARS) throw new RunError(400, "invalid_request", `prompt is over ${MAX_PROMPT_CHARS} characters`);
  if (b.no_fallback !== undefined && typeof b.no_fallback !== "boolean") {
    throw new RunError(400, "invalid_request", "no_fallback must be a boolean");
  }
  if (!underRunCap(db, config, requester, now)) {
    throw new RunError(429, "rate_limited", `at most ${config.rules?.max_runs_per_hour ?? 30} runs per hour from ${requester}`);
  }
  if (b.decision_id !== undefined) takeDecision(db, requester, b.decision_id, now);
}

/**
 * A research run searches Hub's index with the target node's own login, so the node asking for one must
 * hold the search scope itself: dispatch alone doesn't buy a look at the index.
 */
export function checkResearchScope(db: Database, requester: string, profile: RunProfile | undefined): void {
  if (profile !== "research" || hasSearchScope(db, requester)) return;
  throw new RunError(403, "missing_scope", `a research run searches Hub's index, so ${requester} needs the search scope to ask for one`);
}

function hasSearchScope(db: Database, node: string): boolean {
  const r = db.query("SELECT scopes FROM nodes WHERE name = ? AND revoked_at IS NULL").get(node) as { scopes: string } | null;
  return !!r?.scopes.split(",").map((s) => s.trim()).includes("search");
}

function parseRequestId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !REQUEST_ID_PATTERN.test(raw)) throw new RunError(400, "invalid_request", "request_id must be 8-64 letters, digits or dashes");
  return raw;
}

/** Team mode: the run is still that of whoever has the machine that sent it. Without a team, every run is. */
const STILL_ITS_SENDERS = "(NOT EXISTS (SELECT 1 FROM team_nodes) OR runs.owner IS (SELECT person FROM team_nodes WHERE node = runs.requester))";

/** The run a request id started, or joined (then with what the answer said about it). */
function startedOrJoined(db: Database, requester: string, id: string): { id: string; joined: number; note: string | null } | null {
  const sent = db
    .query(
      `SELECT id, 0 AS joined, NULL AS note FROM runs WHERE requester = ?1 AND request_id = ?2
       UNION ALL SELECT run_id AS id, 1 AS joined, note FROM run_joins WHERE requester = ?1 AND request_id = ?2 LIMIT 1`,
    )
    .get(requester, id) as { id: string; joined: number; note: string | null } | null;
  if (sent && !db.query(`SELECT 1 FROM runs WHERE id = ? AND ${STILL_ITS_SENDERS}`).get(sent.id)) {
    throw new RunError(409, "request_id_used", "this request_id was used before this machine was yours; send with a new one");
  }
  return sent;
}

/** The answer to the request that started (or joined) a run of `requester`, given again; null when there was none. */
export function runByRequestId(db: Database, config: HubConfig, requester: string, requestId: unknown, now: number): RunDetail | null {
  const id = parseRequestId(requestId);
  const sent = id ? startedOrJoined(db, requester, id) : null;
  if (!sent) return null;
  const run = toDetail(db, row(db, sent.id)!, config, now);
  return sent.joined ? joinedRun(run, sent.note) : run;
}

function joinedRun(run: RunDetail, note: string | null): RunDetail {
  return { ...run, joined: true, route_note: [run.route_note, note].filter(Boolean).join("; ") || null };
}

/**
 * The unfinished runs of `requester` with exactly this prompt (not a reply, not a --check), newest first, ones being
 * cancelled included. With `since`, also those sent from then on that have ended by themselves.
 */
function activeWithPrompt(db: Database, requester: string, prompt: string, since = Number.MAX_SAFE_INTEGER): RunRow[] {
  return (
    db
      .query(`SELECT * FROM runs WHERE requester = ? AND prompt = ? AND parent_id IS NULL AND (state IN ('queued', 'claimed', 'running') OR (created_at >= ? AND state != 'cancelled')) AND ${STILL_ITS_SENDERS} ORDER BY created_at DESC, id DESC`)
      .all(requester, prompt, since) as RunRow[]
  ).filter((r) => !storedAccess(r.access_json)?.check);
}

/**
 * The unfinished run that `body` (a dispatch request) would only repeat: same requester and prompt, sent to
 * the same target (wherever quota took it since) with the same profile, repo, paths, permissions and effort,
 * the same model and tier if it names them, and as free to move to a fallback. Null when there is none, also when that one has waited too long.
 * What the repeat asks for beside that isn't dropped in silence: its wake-up is added when the run has
 * none, and the rest is said in the answer's route_note. Throws RunError like createRun, and when that run
 * started on a machine that has gone quiet: only the caller knows whether to wait for it or start another.
 * `since`: when this request came in, if a while ago; what was sent from then on counts though it has ended.
 */
export function repeatedRun(db: Database, config: HubConfig, requester: string, body: unknown, now: number, since?: number): RunDetail | null {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const to = typeof b.to === "string" ? b.to.trim() : "";
  const prompt = typeof b.prompt === "string" ? b.prompt : "";
  if (!to || !prompt.trim() || b.check === true) return null;
  const p = place(config, requester, to, b);
  checkResearchScope(db, requester, p.profile);
  expireQueued(db, config, now);
  const mine = whatIsAsked(b, p, parseAccess(config, to, p.profile, p.repo, b));
  const stays = b.no_fallback === true || pinned(mine.access, b.mode === undefined) !== undefined;
  const hit = activeWithPrompt(db, requester, prompt, since).find((r) => {
    if ((r.no_fallback === 1) !== stays) return false;
    // Not started, and its machine would be refused it: it never will be.
    if ((r.state === "queued" || (r.state === "claimed" && (r.lease_until ?? 0) < now)) && claimProblem(db, config, r, { research: true, base: true })) return false;
    const theirs = askedFor(db, r);
    if (b.tier && theirs.tier !== mine.tier) return false;
    // From before hub kept what was asked: sent to a fallback at once, and where it was meant for isn't known. Close enough, unless a model is named.
    if (!r.asked_json && r.route_note?.includes(`sent to ${theirs.to} instead`) && theirs.to !== to) {
      return !mine.model && theirs.profile === mine.profile && theirs.repo === mine.repo && theirs.effort === mine.effort && JSON.stringify(theirs.access) === JSON.stringify(mine.access) && (config.targets?.[to]?.fallback ?? []).some((f) => f.split(":").slice(0, 2).join(":") === theirs.to);
    }
    // Naming the model a run already has, chosen for it where it was sent, asks for nothing else.
    if (mine.model && !theirs.model ? r.model !== mine.model || `${r.target_node}:${r.harness}` !== to : theirs.model !== mine.model) return false;
    return (["to", "effort", "profile", "repo", "access"] as const).every((k) => JSON.stringify(theirs[k]) === JSON.stringify(mine[k]));
  });
  if (!hit) return null;
  const at = `${hit.target_node}:${hit.harness}`;
  if (hit.cancel_requested_at !== null) {
    throw new RunError(409, "run_stopping", `run ${hit.id} is already doing this on ${at} and is being cancelled. Wait until it has stopped (hub runs wait ${hit.id}) and send again, or start another now with --again`);
  }
  // A claim this old isn't handed out again (claimRun): it runs only if its machine did take it.
  const expiry = queueExpiryMs(config);
  const lost = hit.state === "claimed" && (hit.lease_until ?? 0) < now && expiry > 0 && hit.created_at < now - expiry;
  if (lost || (hit.state === "running" && toDetail(db, hit, config, now).stale)) {
    throw new RunError(
      409,
      "run_stale",
      `run ${hit.id} is already doing this on ${at}, but that machine has been silent for ${span(now - (hit.lease_until ?? now))}. Wait for it (hub runs wait ${hit.id}), drop it (hub runs cancel ${hit.id}) and send again, or start a second one with --again`,
    );
  }
  const notes: string[] = [];
  const notify = parseNotify(config, requester, b.notify);
  const requestId = parseRequestId(b.request_id);
  const tags = parseTags(b.tags);
  if (notify && (!hit.notify || (hit.notify === notify.notify && hit.notify_node !== notify.node))) {
    // The same one again: whoever delivers such wake-ups may be another node by now.
    db.query("UPDATE runs SET notify = ?, notify_node = ?, notify_state = 'pending' WHERE id = ?").run(notify.notify, notify.node, hit.id);
    if (!hit.notify) notes.push(`it will now notify ${notify.notify} when it ends`);
  } else if (notify && hit.notify !== notify.notify) notes.push(`it keeps its own --notify (${hit.notify}), so ${notify.notify} won't hear of it`);
  if (typeof b.timeout_minutes === "number" && b.timeout_minutes * 60 !== hit.timeout_seconds) notes.push(`it keeps its own time limit (${Math.round(hit.timeout_seconds / 60)} min)`);
  if (tags && tags !== hit.tags) notes.push(`it keeps its own tags (${hit.tags ?? "none"})`);
  // As questionFor has it.
  const askOwner = hit.by_person === 1 || (hit.notify ?? notify?.notify) === "telegram:dm";
  if (askOwner !== (b.by_person === true || notify?.notify === "telegram:dm")) notes.push(`what it asks goes to ${askOwner ? "the owner" : `${requester}'s agent, which sent it`}`);
  if (b.decision_id !== undefined) {
    // The routing decision is used up, like one that started a run.
    try {
      recordDecisionOutcome(db, takeDecision(db, requester, b.decision_id, now), to, hit.id, b.manual_target === true);
    } catch (err) {
      if (!(err instanceof RunError)) throw err;
    }
  }
  const note = notes.join("; ") || null;
  // Kept, so this request asked about or sent again gets the same answer, also once the run has ended.
  if (requestId) db.query("INSERT OR IGNORE INTO run_joins (requester, request_id, run_id, note) VALUES (?, ?, ?, ?)").run(requester, requestId, hit.id, note);
  return joinedRun(toDetail(db, row(db, hit.id)!, config, now), note);
}

export function createRun(
  db: Database,
  config: HubConfig,
  requester: string,
  body: unknown,
  now: number,
  thread?: ThreadLink,
  gate?: ModelGateDecision,
  machineStatus?: MachineStatus,
): RunDetail {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const to = typeof b.to === "string" ? b.to.trim() : "";
  if (!to) throw new RunError(400, "invalid_request", '"to" is required ("node:harness")');
  const tierChoice: TierChoice | undefined = gate ? { tier: gate.tier, note: `model gate: ${gate.reason}`, decisionId: gate.id } : undefined;
  let placement = place(config, requester, to, b, tierChoice);
  checkResearchScope(db, requester, placement.profile);
  if (thread && placement.model !== undefined && placement.model === thread.model) {
    // The reply runs on its thread's model, which keeps its tier.
    placement.tier = thread.tier;
    placement.modelNote = "the thread's model";
  } else if (thread && thread.model === null && placement.model !== undefined && !b.model && !b.tier) {
    // The thread ran on the harness default (from before the target had tiers or a default_model): stay on it.
    placement = { ...placement, model: undefined, tier: null, modelNote: "the thread's model (the harness default)" };
  }
  // A reply keeps its thread's paths and permissions, and may add to the permissions (replyAccess).
  const toNode = placement.to.split(":")[0]!;
  const threadAccess = thread ? storedAccess(row(db, thread.parent_id)?.access_json ?? null) : null;
  if (thread && threadAccess?.allow_hosts?.length && config.nodes[toNode]?.task_hosts === false) {
    throw new RunError(403, "task_hosts_disabled", `${toNode} no longer takes per-run hosts (nodes.${toNode}.task_hosts), and this thread has some`);
  }
  let access = thread
    ? replyAccess(config, placement.to, placement.profile, threadAccess, b)
    : parseAccess(config, placement.to, placement.profile, placement.repo, b);
  const asked = thread ? undefined : whatIsAsked(b, placement, access);
  const notify = parseNotify(config, requester, b.notify);
  // A reply is part of its thread: it keeps the thread's tags (a test stays a test).
  const tags = thread ? (row(db, thread.parent_id)?.tags ?? null) : parseTags(b.tags);

  const prompt = typeof b.prompt === "string" ? b.prompt : "";
  if (!prompt.trim()) throw new RunError(400, "invalid_request", "prompt is empty");
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new RunError(400, "invalid_request", `prompt is over ${MAX_PROMPT_CHARS} characters`);
  }
  if (b.no_fallback !== undefined && typeof b.no_fallback !== "boolean") {
    throw new RunError(400, "invalid_request", "no_fallback must be a boolean");
  }
  // Quota: a limited pool sends a new run down the target's fallback list;
  // a reply has to stay with its session, so it only gets the warning.
  let pool = poolFor(config, placement.to, placement.model);
  let routeNote: string | null = null;
  const status = poolStatus(db, config, pool, now);
  const stay = pinned(access, b.mode === undefined);
  if (status.state === "limited") {
    const alt = !thread && b.no_fallback !== true && !stay ? chooseFallback(db, config, requester, { ...placement, tier: asked?.tier ?? null, base: access?.base, autoReview: placement.profile === "edit" && (!access || access.mode === "auto") }, now) : undefined;
    if (alt) {
      routeNote = `${describePool(status, now)}; sent to ${alt.placement.to} instead`;
      placement = alt.placement;
      pool = alt.pool;
      if (!access || access.mode === "auto") access = parseAccess(config, placement.to, placement.profile, placement.repo, carried(access));
    } else {
      const why = thread
        ? "a reply stays on its session's target"
        : b.no_fallback === true
          ? "--no-fallback"
          : stay
            ? `no fallback: ${stay}`
            : "no fallback is available";
      routeNote = `${describePool(status, now)}; queued on ${to} anyway (${why}), so it may fail`;
    }
  } else if (status.state === "near") {
    routeNote = describePool(status, now);
  }

  expireQueued(db, config, now);
  const also = thread ? undefined : activeWithPrompt(db, requester, prompt)[0];
  for (const extra of [
    targetWarning(db, config, placement.to, now),
    also && !access?.check
      ? `the same prompt from ${requester} is already ${also.cancel_requested_at !== null ? "being cancelled" : also.state === "running" ? "running" : "waiting"} as ${also.id} on ${also.target_node}:${also.harness} (sent ${span(now - also.created_at)} before)`
      : undefined,
  ]) {
    if (extra) routeNote = routeNote ? `${routeNote}; ${extra}` : extra;
  }

  if (placement.timeoutNote) routeNote = routeNote ? `${routeNote}; ${placement.timeoutNote}` : placement.timeoutNote;

  // Before it's cut: half a secret no longer looks like one.
  const firstLine = scrub(config, prompt.trim().split("\n")[0]!)!;
  const title = line(typeof b.title === "string" ? scrub(config, b.title) : undefined, MAX_TITLE_CHARS) ?? line(firstLine, 80)!;
  const requestId = thread ? undefined : parseRequestId(b.request_id);
  const id = db.transaction(() => {
    // The same request again (its first answer was lost, or is still on its way): the run it started.
    const sent = requestId ? startedOrJoined(db, requester, requestId) : null;
    if (sent) return sent.id;
    // Runs too old to start don't hold a slot.
    expireQueued(db, config, now);
    if (thread) checkThreadAvailable(db, thread.workdir_id, now);
    if (!underRunCap(db, config, requester, now)) {
      throw new RunError(429, "rate_limited", `at most ${config.rules?.max_runs_per_hour ?? 30} runs per hour from ${requester}`);
    }
    // A decision can only start one run, even across concurrent coordinators.
    const decision = b.decision_id !== undefined && !thread ? takeDecision(db, requester, b.decision_id, now) : undefined;
    if (decision && JSON.parse(decision.decision_json).balanced === true && b.manual_target !== true) {
      const local = ["repo", "path", "read_paths", "authorize_paths", "base", "in_place", "mode", "publish",
        "allow_commands", "allow_hosts", "no_sandbox", "model"].some(key => b[key] != null);
      if (to !== decision.target || !tags?.split(",").includes("fleet-portable") ||
          local || b.profile !== "read" || access?.check || !config.router?.load_guard ||
          !config.router.portable_nodes?.includes(to.split(":")[0]!)) {
        throw new RunError(409, "route_needs_choice", "portable placement requires a self-contained read. Select an explicit destination");
      }
    }
    // The router never picks a target that is down; this one went down after it was picked.
    if (decision?.action === "run" && decision.target === to && b.manual_target !== true && !access?.check) {
      const down = targetDown(db, config, placement.to, now);
      if (down) throw new RunError(409, "route_needs_choice", `${placement.to} went down after the router picked it (${scrub(config, down.reason)}). Choose a target explicitly or route again`);
    }
    if (config.router?.load_guard && decision?.action === "run" && decision.target === to &&
        b.manual_target !== true && !access?.check) {
      const hold = placement.to !== to
        ? `quota changed the proposed destination from ${to} to ${placement.to}`
        : status.state === "ok" ? loadHoldReason(db, config, machineStatus, placement.to) : describePool(status, now);
      if (hold) throw new RunError(409, "route_needs_choice", `automatic routing paused: ${hold}. Choose a target explicitly or route again`);
    }
    const runId = insertRun(db, config, {
      requester,
      placement,
      pool,
      title,
      prompt,
      notify,
      thread,
      noFallback: thread !== undefined || b.no_fallback === true || stay !== undefined,
      routeNote,
      access,
      modelDecisionId: tierChoice?.decisionId,
      tags,
      byPerson: b.by_person === true,
      requestId,
      asked,
    }, now);
    if (runId instanceof RunError) throw runId;
    if (tierChoice?.decisionId) linkModelDecision(db, tierChoice.decisionId, runId);
    if (decision) {
      const how = recordDecisionOutcome(db, decision, to, runId, b.manual_target === true);
      db.query("UPDATE runs SET decision_id = ?, route_note = ? WHERE id = ?").run(decision.id, routeNote ? `${how}; ${routeNote}` : how, runId);
    }
    return runId;
  }).immediate();
  return (requestId && runByRequestId(db, config, requester, requestId, now)) || toDetail(db, row(db, id)!, config, now);
}

/** `hub targets`: what each target runs, its pool's state, and whether `requester` may use it. */
export function listTargets(db: Database, config: HubConfig, requester: string, now: number, machineStatus?: MachineStatus): TargetsResponse {
  const best = rankTargets(db, config, machineStatus, requester, {}, { harnesses: ["claude", "codex"] }, now).ranked[0];
  const allowed = config.rules?.dispatch_matrix?.[requester] ?? [];
  // Team mode: the caller's own machines, and nothing that names someone else's (services aren't person-aware).
  const team = config.team !== undefined;
  const mine = (node: string) => !team || personOf(config, node) === personOf(config, requester);
  const targets = Object.entries(config.targets ?? {})
    .filter(([to]) => !team || mayDispatch(config, requester, to))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([to, t]): TargetInfo => {
      const pool = poolFor(config, to, defaultModelOf(t));
      const status = poolStatus(db, config, pool, now);
      return {
        target: to,
        enabled: t.enabled,
        node_online: nodeOnline(db, config, to.split(":")[0]!, now),
        default_model: t.default_model ?? null,
        models: t.models ?? null,
        tiers: t.tiers ? { top: t.tiers.top, worker: t.tiers.worker ?? null, ...(t.tiers.worker_effort ? { worker_effort: t.tiers.worker_effort } : {}) } : null,
        default_effort: t.default_effort ?? ((HARNESS_EFFORTS[to.split(":")[1]!] ?? []).length ? DEFAULT_EFFORT : null),
        max_profile: t.max_profile,
        timeout_minutes: t.timeout_minutes,
        max_timeout_minutes: Math.max(t.timeout_minutes, t.max_timeout_minutes ?? t.timeout_minutes),
        note: t.note ?? null,
        pool,
        pool_state: status.state,
        pool_until: status.until,
        fallback: team ? t.fallback.filter((f) => mine(f.split(":")[0]!)) : t.fallback,
        allowed: allowed.some((p) => matchesTarget(p, to)),
        load: machineLoad(db, config, machineStatus, to.split(":")[0]!),
      };
    });
  const repos = Object.entries(config.repos ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, r]) => ({ name, policy: r.policy, nodes: Object.keys(r.paths).filter(mine).sort() }))
    .filter((r) => !team || r.nodes.length > 0);
  return { targets, suggested: best ? { target: best.target, reason: describeLoad(best.load) } : null, ...(repos.length ? { repos } : {}), ...(!team && Object.keys(config.service_targets ?? {}).length ? {services: Object.keys(config.service_targets!).map(target => ({target,kind:"service" as const}))} : {}) };
}

/** Longest chain of rate-limit re-queues for one piece of work. */
const MAX_REROUTES = 3;

function insertReplacement(db: Database, config: HubConfig, r: RunRow, next: NewRun, now: number): string | undefined {
  // The sending machine may be someone else's by now, whose machines the check on targets would then allow.
  if (config.team && !db.query("SELECT 1 FROM runs r JOIN team_nodes n ON n.node = r.requester AND n.person = r.owner WHERE r.id = ?").get(r.id)) return undefined;
  const id = insertRun(db, config, next, now);
  if (id instanceof RunError) {
    // Finish the original run, preserve its notification and stop at the chosen destination.
    db.query(`UPDATE runs SET route_note = COALESCE(route_note || '; ', '') || ? WHERE id = ?`)
      .run(`retry on ${next.placement.to} blocked: ${id.message}`, r.id);
    return undefined;
  }
  db.query(`UPDATE runs SET rerouted_to = ?, notify_state = CASE WHEN ? THEN 'moved' ELSE notify_state END WHERE id = ?`).run(
    id,
    next.notify ? 1 : 0,
    r.id,
  );
  return id;
}

/**
 * A run that failed on its pool's rate limit is queued again on the next
 * usable fallback of its target, with the same prompt, profile and repo; its
 * wake-up moves to the new run. Runs from `hub runs reply` and `--no-fallback`
 * don't move. Called inside finishRun's transaction.
 */
function rerouteRun(db: Database, config: HubConfig, r: RunRow, now: number): string | undefined {
  if (r.no_fallback || r.parent_id || r.rerouted_to || senderChanged(config, r) || pinned(storedAccess(r.access_json), true)) return undefined;
  let depth = 0;
  for (let from = r.rerouted_from; from; ) {
    if (++depth >= MAX_REROUTES) return undefined;
    from = (db.query("SELECT rerouted_from FROM runs WHERE id = ?").get(from) as { rerouted_from: string | null } | null)?.rerouted_from ?? null;
  }
  if (!underRunCap(db, config, r.requester, now)) return undefined;
  const access = storedAccess(r.access_json);
  const from = {
    autoReview: r.profile === "edit" && (!access || access.mode === "auto"),
    to: `${r.target_node}:${r.harness}`,
    profile: r.profile,
    repo: r.repo,
    timeoutSeconds: r.timeout_seconds,
    tier: r.tier ?? askedFor(db, r).tier,
    effortAsked: r.effort_asked ?? undefined,
    base: access?.base,
  };
  const alt = chooseFallback(db, config, r.requester, from, now);
  if (!alt) return undefined;
  const notify = r.notify && r.notify_node && r.notify_state === "pending" ? { notify: r.notify, node: r.notify_node } : undefined;
  return insertReplacement(db, config, r, {
    requester: r.requester,
    placement: alt.placement,
    pool: alt.pool,
    title: r.title,
    prompt: r.prompt,
    notify,
    noFallback: false,
    reroutedFrom: r.id,
    routeNote: `re-queued from ${r.id}: ${from.to} hit the ${r.pool ?? "usage"} rate limit`,
    tags: r.tags ?? null,
    byPerson: r.by_person === 1,
    asked: askedFor(db, r),
    access: !access || access.mode === "auto" ? parseAccess(config, alt.placement.to, alt.placement.profile, alt.placement.repo, carried(access)) : access,
    modelDecisionId: r.model_decision_id ?? undefined,
  }, now);
}

/** Team mode: the machine that sent `r` is someone else's now, so nothing may be started in its name. */
const senderChanged = (config: HubConfig, r: RunRow): boolean => config.team !== undefined && r.owner !== personOf(config, r.requester);

/** How many runs replaced each other before `r` (rate-limit and model re-queues). */
function requeueDepth(db: Database, r: RunRow): number {
  let depth = 0;
  for (let from = r.rerouted_from; from && depth < MAX_REROUTES; depth++) {
    from = (db.query("SELECT rerouted_from FROM runs WHERE id = ?").get(from) as { rerouted_from: string | null } | null)?.rerouted_from ?? null;
  }
  return depth;
}

/**
 * A run whose tier model the harness reported unavailable (error kind
 * "model") is queued again on the same target with the next model of its
 * tier (e.g. gpt-6.1-sol, then gpt-6-astra). Only for models that came from a
 * tier: a model named by hand fails as asked. Called inside finishRun's
 * transaction.
 */
function nextModelRun(db: Database, config: HubConfig, r: RunRow, now: number): string | undefined {
  if (!r.tier || !r.model || r.parent_id || r.rerouted_to || senderChanged(config, r)) return undefined;
  // OpenClaw reports neither usage nor whether its agent did anything, so it can't prove nothing ran.
  if (r.harness === "openclaw") return undefined;
  // Only a run whose model produced nothing (an unavailable model fails on its first call,
  // with no output tokens): never repeat work that may have had effects, and never re-run
  // in place or with --publish.
  const access = storedAccess(r.access_json);
  const produced = (parseJson<Record<string, number>>(r.usage_json)?.output_tokens ?? 0) > 0;
  if (produced || access?.in_place || access?.publish) return undefined;
  if (requeueDepth(db, r) >= MAX_REROUTES || !underRunCap(db, config, r.requester, now)) return undefined;
  const to = `${r.target_node}:${r.harness}`;
  // r.model is the resolved id, so compare it with the tier's entries as resolved too (neon = gemini-4-neon).
  const list = [...new Set((tierModels(config.targets?.[to]?.tiers, r.tier) ?? []).map((m) => canonicalModel(r.harness, m)))];
  const i = list.indexOf(r.model);
  const next = i >= 0 ? list[i + 1] : undefined;
  if (!next) return undefined;
  let placement: Placement;
  try {
    placement = place(config, r.requester, to, {
      model: next,
      effort: r.effort_asked ?? undefined,
      profile: r.profile,
      repo: r.repo ?? undefined,
      timeout_minutes: Math.max(1, Math.ceil(r.timeout_seconds / 60)),
    });
  } catch (err) {
    if (err instanceof RunError) return undefined;
    throw err;
  }
  placement.tier = r.tier;
  if (!r.effort_asked && r.tier === "worker" && placement.target.tiers?.worker_effort) placement.effort = placement.target.tiers.worker_effort;
  placement.modelNote = `${r.tier} tier: ${r.model} was unavailable, so the next one`;
  const notify = r.notify && r.notify_node && r.notify_state === "pending" ? { notify: r.notify, node: r.notify_node } : undefined;
  return insertReplacement(db, config, r, {
    requester: r.requester,
    placement,
    pool: poolFor(config, to, next),
    title: r.title,
    prompt: r.prompt,
    notify,
    noFallback: r.no_fallback === 1,
    reroutedFrom: r.id,
    routeNote: `re-queued from ${r.id}: ${r.model} was unavailable on ${to}`,
    tags: r.tags ?? null,
    byPerson: r.by_person === 1,
    asked: askedFor(db, r),
    access,
    modelDecisionId: r.model_decision_id ?? undefined,
  }, now);
}

function checkThreadAvailable(db: Database, workdirId: string, now: number): void {
  const root = row(db, workdirId);
  if (root?.workdir_removed_at) {
    throw new RunError(409, "workdir_removed", `the folder of thread ${workdirId} was removed (hub runs clean), so there's nothing to continue in; start a new run`);
  }
  if (root?.workdir_reserved_until && root.workdir_reserved_until > now) {
    throw new RunError(409, "thread_cleaning", `the folder of thread ${workdirId} is being removed (hub runs clean); start a new run`);
  }
  const busy = db
    .query("SELECT id, state FROM runs WHERE (id = ? OR workdir_id = ?) AND state IN ('queued', 'claimed', 'running') LIMIT 1")
    .get(workdirId, workdirId) as { id: string; state: string } | null;
  if (busy) throw new RunError(409, "thread_busy", `run ${busy.id} in this thread is still ${busy.state}; wait for it first`);
}

/**
 * `hub runs reply`: a new run that continues a finished run's session, on the
 * same target with the same profile and repo, in the thread's workdir. It goes
 * through every check a new run does, for the node asking. It may add to the
 * thread's permissions (see replyAccess), which is how a refused command gets
 * allowed without starting over. One run at a time per thread: two turns
 * can't write the same session at once.
 */
export function replyRun(db: Database, config: HubConfig, requester: string, parentId: string, body: unknown, now: number): RunDetail {
  const parent = row(db, parentId);
  if (!parent) throw new RunError(404, "run_not_found", `no run ${parentId}`);
  if (!isTerminal(parent.state)) {
    throw new RunError(409, "run_active", `run ${parentId} is still ${parent.state}; wait for it to finish (or cancel it) first`);
  }
  const ref =
    parent.harness === "openclaw"
      ? (parent.harness_ref ?? (parent.session_native_id?.startsWith("delegated#") ? parent.session_native_id.slice(10) : null))
      : parent.session_native_id;
  if (!ref || !NATIVE_ID_PATTERN.test(ref)) {
    throw new RunError(409, "no_session", `run ${parentId} has no session to continue (it never started one)`);
  }
  const workdirId = parent.workdir_id ?? parent.id;
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const request = {
    to: `${parent.target_node}:${parent.harness}`,
    prompt: b.prompt,
    model: b.model === undefined || b.model === null || b.model === "" ? (parent.model ?? undefined) : b.model,
    effort: b.effort === undefined || b.effort === null || b.effort === "" ? (parent.effort ?? undefined) : b.effort,
    profile: parent.profile,
    repo: parent.repo ?? undefined,
    title: b.title ?? `re: ${parent.title}`,
    timeout_minutes: b.timeout_minutes,
    notify: b.notify,
    mode: b.mode,
    allow_commands: b.allow_commands,
    allow_hosts: b.allow_hosts,
    // Sent by the CLI; otherwise the thread keeps whoever started it.
    by_person: typeof b.by_person === "boolean" ? b.by_person : parent.by_person === 1,
  };
  const reply = createRun(db, config, requester, request, now, { parent_id: parent.id, workdir_id: workdirId, resume_ref: ref, model: parent.model, tier: parent.tier ?? null });
  // One conversation, one open question: the reply takes it over (and resolveQuestions upgrades it to "answered").
  db.query(
    `UPDATE runs SET resolved_at = ?, resolution = 'replied', resolved_by = ?
     WHERE id = ? AND state IN ('needs_input', 'blocked') AND resolved_at IS NULL`,
  ).run(now, reply.id, parent.id);
  return reply;
}

/** What a claiming agent says it can do that older ones can't. */
interface AgentKnows {
  research?: boolean;
  /** --base with --repo, and on read runs: an older agent leaves it out without a word. */
  base?: boolean;
}

/** Why a waiting run may not start on its target any more, if so: the config may have changed (a server restart reloads it) since it was queued. */
function claimProblem(db: Database, config: HubConfig, r: RunRow, agent: AgentKnows): string | undefined {
  const node = r.target_node;
  const to = `${node}:${r.harness}`;
  const target = config.targets?.[to];
  const rc = r.repo ? config.repos?.[r.repo] : undefined;
  const repoPath = rc?.paths[node];
  const base = storedAccess(r.access_json)?.base;
  return base && (r.repo || r.profile !== "edit") && !agent.base
    ? `the hub agent on ${node} is older than --base for ${r.repo ? "--repo" : "read"} runs and would work on other code than ${base}; update it (hub update) and dispatch again`
    : r.profile === "research" && !agent.research
    ? `the hub agent on ${node} is older than the research profile; update it (hub update) and dispatch again`
    : r.profile === "research" && !hasSearchScope(db, r.requester)
      ? `${r.requester} no longer has the search scope a research run needs`
    : !target || !target.enabled
    ? `target ${to} is no longer enabled`
    : !(config.rules?.dispatch_matrix?.[r.requester] ?? []).some((p) => matchesTarget(p, to))
      ? `${r.requester} may no longer dispatch to ${to}`
      : r.model !== null && target.models && !modelListHas(r.harness, target.models, r.model)
        ? `model ${r.model} is no longer allowed on ${to}`
        : PROFILE_RANK[r.profile] > PROFILE_RANK[target.max_profile]
          ? `${to} now allows at most the "${target.max_profile}" profile`
          : r.repo && (!rc || rc.policy === "forbidden" || !repoPath)
            ? `repo "${r.repo}" is no longer available for dispatch on ${node}`
            : rc?.policy === "readonly" && r.profile === "edit"
              ? `repo "${r.repo}" is now read-only for dispatch`
              : rc?.policy === "readonly" && base
              ? `repo "${r.repo}" is now read-only for dispatch, and --base makes a worktree in it`
              : r.harness === "codex" && storedAccess(r.access_json)?.mode === "auto" && config.nodes[node]?.codex_auto === false
                ? `auto mode on codex is no longer on for ${node} (nodes.${node}.codex_auto)`
                : r.harness === "codex" && storedAccess(r.access_json)?.mode === "ask" && config.nodes[node]?.codex_ask !== true
                  ? `ask mode on codex is no longer on for ${node} (nodes.${node}.codex_ask)`
                  : undefined;
}

/** Hands the oldest queued run (or lapsed claim) for `node` to it, or null, and runs too old to start are dropped (expireQueued). */
export function claimRun(db: Database, config: HubConfig, node: string, now: number, agent: AgentKnows = {}): JobSpec | null {
  const expiry = queueExpiryMs(config);
  const claim = db.transaction((): RunRow | null => {
    expireQueued(db, config, now);
    // A lapsed claim old enough to drop isn't handed out again: expireQueued settles it after the node's next
    // heartbeat. The others stay claims until it's their turn: as plain queued runs, one the node is in fact
    // running could be dropped.
    return db
      .query(
        `UPDATE runs SET state = 'claimed', claimed_at = ?1, lease_until = ?2, claims = claims + 1
         WHERE id = (SELECT id FROM runs WHERE target_node = ?3
                       AND (state = 'queued' OR (state = 'claimed' AND lease_until < ?1 AND created_at >= ?4))
                     ORDER BY created_at, id LIMIT 1)
         RETURNING *`,
      )
      .get(now, now + LEASE_MS, node, expiry > 0 ? now - expiry : 0) as RunRow | null;
  });
  // Takes the write lock first: a read that turns into a write doesn't wait for another writer.
  const r = claim.immediate();
  if (!r) return null;

  const problem = claimProblem(db, config, r, agent);
  const rc = r.repo ? config.repos?.[r.repo] : undefined;
  const repoPath = rc?.paths[node];
  if (problem) {
    db.query("UPDATE runs SET state = 'failed', finished_at = ?, lease_until = NULL, error = ? WHERE id = ? AND state = 'claimed' AND claims = ?")
      .run(now, problem, r.id, r.claims);
    return claimRun(db, config, node, now, agent);
  }
  // What the node is told about waiting for answers is kept, so a later change to hub.yaml can't give the owner longer than the node will wait.
  const told = storedAccess(r.access_json);
  if (told?.mode === "ask") {
    const stored = { ...told, approval_timeout_seconds: approvalTimeoutSeconds(config) };
    db.query("UPDATE runs SET access_json = ? WHERE id = ?").run(JSON.stringify(stored), r.id);
  }
  return {
    id: r.id,
    requester: r.requester,
    harness: r.harness,
    model: r.model,
    effort: r.effort ?? null,
    profile: r.profile,
    title: r.title,
    prompt: r.prompt,
    timeout_seconds: r.timeout_seconds,
    repo: r.repo,
    repo_path: repoPath ?? null,
    repo_policy: rc && rc.policy !== "forbidden" ? rc.policy : null,
    created_at: r.created_at,
    resume: r.resume_ref ? { native_id: r.resume_ref, workdir_id: r.workdir_id ?? r.parent_id ?? r.id } : null,
    access: (() => {
      const a = storedAccess(r.access_json);
      return a ? jobAccess(config, node, a) : null;
    })(),
  };
}

export function startRun(db: Database, config: HubConfig, node: string, id: string, body: unknown, now: number, machineStatus?: MachineStatus): RunDetail {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  // `queued` is accepted too: the node began the run but its claim lapsed before this call got through.
  const native = line(b.session_native_id, 200);
  const started = db.query(
    `UPDATE runs SET state = 'running', started_at = COALESCE(started_at, ?), lease_until = ?,
       claimed_at = COALESCE(claimed_at, ?), cwd = COALESCE(?, cwd), branch = COALESCE(?, branch),
       session_native_id = COALESCE(?, session_native_id), preflight_json = COALESCE(?, preflight_json),
       load_json = COALESCE(load_json, ?)
     WHERE id = ? AND target_node = ? AND state IN ('queued', 'claimed', 'running')`,
  ).run(
    now,
    now + LEASE_MS,
    now,
    line(b.cwd, 1000) ?? null,
    line(b.branch, 200) ?? null,
    native && NATIVE_ID_PATTERN.test(native) ? native : null,
    jsonCapped(b.preflight, MAX_PREFLIGHT_CHARS),
    JSON.stringify(machineLoad(db, config, machineStatus, node)),
    id,
    node,
  );
  if (!started.changes) {
    const r = nodeRow(db, node, id);
    if (r.state === "cancelled") throw new RunError(409, "cancelled", "the run was cancelled");
    throw new RunError(409, "finished", `the run already finished (${r.state})`);
  }
  return toDetail(db, row(db, id)!, config, now);
}

/** rules.approvals.timeout_minutes when hub.yaml doesn't set it. */
export const DEFAULT_APPROVAL_TIMEOUT_MINUTES = 10;

/** The owner's channel, when hub.yaml sets one up (and the server found its secret: otherwise the block is dropped at start). */
export interface OwnerSettings {
  chatId: string;
  tokenSecret: string;
  timeoutMs: number;
  unattendedMs: number;
}

export function ownerSettings(config: HubConfig): OwnerSettings | undefined {
  const o = config.rules?.approvals?.owner;
  if (!o?.telegram) return undefined;
  return {
    chatId: o.telegram.chat_id,
    tokenSecret: o.telegram.token_secret,
    timeoutMs: o.timeout_minutes * 60_000,
    unattendedMs: o.unattended_after_seconds * 1000,
  };
}

/**
 * How long the node waits for an answer before it drops the question. The hub's `expires_at` is the
 * real clock; with the owner on, a question can use up the requester's time and then wait for the
 * owner, so the node's own give-up (this plus its grace) must come after both.
 */
function approvalTimeoutSeconds(config: HubConfig): number {
  const mine = (config.rules?.approvals?.timeout_minutes ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES) * 60;
  const owner = ownerSettings(config);
  return owner ? mine + owner.timeoutMs / 1000 : mine;
}

/**
 * When a question for the owner stops waiting: their time, but never past what the run's node was
 * told at claim (it gives up then). Undefined when there's no owner channel, too little time is left
 * to be worth asking, or the run was claimed before that was noted (a run in flight across the upgrade).
 */
export function ownerDeadline(
  config: HubConfig,
  r: { access_json: string | null; started_at: number | null; timeout_seconds: number },
  askedAt: number,
  now: number,
): number | undefined {
  const accessJson = r.access_json;
  const owner = ownerSettings(config);
  if (!owner) return undefined;
  // A run claimed before this was noted: what its node was told is unknown, so the owner isn't asked.
  const seconds = claimedApprovalSeconds(accessJson);
  if (seconds === undefined) return undefined;
  // Nor past the run's own time limit: its node stops it then, and a later tap could allow nothing.
  const runEnds = r.started_at !== null ? r.started_at + r.timeout_seconds * 1000 : Infinity;
  const until = Math.min(now + owner.timeoutMs, askedAt + seconds * 1000, runEnds);
  return until > now + 30_000 ? until : undefined;
}

/** Refuses the questions left open for the owner, for a server that starts without their channel. Returns how many. */
export function refuseOwnerQuestions(db: Database, now: number): number {
  const rows = db.query("SELECT id, approval_json FROM runs WHERE approval_json IS NOT NULL AND approval_json LIKE '%\"for\":\"owner\"%'").all() as { id: string; approval_json: string | null }[];
  let n = 0;
  for (const r of rows) {
    const a = parseJson<RunApproval>(r.approval_json);
    if (!a || a.for !== "owner" || a.decision !== null) continue;
    const refused: RunApproval = { ...a, decision: "deny", decided_by: "hub", decided_at: now, message: "the owner's channel is off, so nobody could answer; ask the owner" };
    // The delivery record stays: when the channel is back it closes the message that is still showing buttons.
    db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(refused), r.id);
    n++;
  }
  return n;
}
const MAX_APPROVAL_INPUT_CHARS = 2000;
const MAX_APPROVALS_KEPT = 50;

/**
 * Used when hub.yaml has no `rules.approvals.never`: actions no agent may allow for a run, whatever
 * its requester thinks. A match is refused at once. Worded for commands (the router's confirm rules
 * are worded for task descriptions), and read against the whole action exactly as it would run.
 *
 * These catch the plain way to say a thing; a shell has others (a variable, eval, a script). They
 * save the requester from the obvious cases and are not what keeps a run from them: that is the
 * requester reading the action, and for what hub denies in every mode (merge, release, `gh api`,
 * push without --publish) the run's own deny rules on the node.
 */
export const DEFAULT_NEVER_APPROVE: { pattern: string; reason: string }[] = [
  { pattern: String.raw`\b(pio|platformio)\b.*\bupload\b|\besptool(\.py)?\b|\bavrdude\b`, reason: "physical hardware" },
  {
    pattern: String.raw`\b(gog|gws)\b.*\b(send|reply|forward)\b|\bopenclaw\b.*\bmessage\b|api\.telegram\.org|(^|[\s;&|(/])(sendmail|mailx?|mutt)(\s|$)`,
    reason: "sending to other people",
  },
  {
    pattern: String.raw`\b(fly|flyctl)\s+deploy\b|\bfirebase\s+deploy\b|\beas\s+(submit|update)\b|\bvercel\b.*--prod\b|\b(npm|pnpm|yarn|bun)\s+publish\b|\bdocker\s+push\b|\bterraform\s+(apply|destroy)\b|\bkubectl\s+(apply|delete)\b`,
    reason: "a production deploy or a release",
  },
  { pattern: String.raw`\bsudo\b`, reason: "running as root" },
];

/** The reason no agent may allow `a`, if a rule says so. */
function neverApprove(config: HubConfig, a: { tool: string; input: string }): string | undefined {
  const own = config.rules?.approvals?.never;
  // The built-in list is worded for commands: a file edit that mentions `sudo` doesn't run it.
  if (!own && a.tool !== "Bash" && a.tool !== "PowerShell") return undefined;
  for (const rule of own ?? DEFAULT_NEVER_APPROVE) {
    try {
      // The tool's name goes first, so a rule can also name a tool ("^mcp__slack"). "s": a command can span lines.
      if (new RegExp(rule.pattern, "is").test(`${a.tool} ${a.input}`)) return rule.reason;
    } catch {
      // a pattern that doesn't compile matches nothing (the config check reports it)
    }
  }
  return undefined;
}

/** Puts a finished approval with the ones before it. */
function keepApproval(history: RunApproval[], a: RunApproval, now: number): RunApproval[] {
  const done: RunApproval = a.decision === null ? { ...a, decision: "deny", decided_by: "hub", decided_at: now, message: "not answered" } : a;
  return [...history, done].slice(-MAX_APPROVALS_KEPT);
}

/**
 * The `approval` of a progress report: the action a run in mode "ask" is waiting on. The node repeats
 * it with every report until the reply carries an answer, then sends null (or its next question).
 * The clock is the hub's: what nobody answered by `expires_at` is refused here, so an answer and a
 * timeout can't both win. Returns the columns to write, or undefined when nothing changes.
 */
function reportedApproval(config: HubConfig, r: RunRow, b: Record<string, unknown>, now: number): { approval: string | null; approvals: string | null } | undefined {
  const raw = b.approval;
  if (raw === undefined) return undefined;
  const current = parseJson<RunApproval>(r.approval_json);
  const history = parseJson<RunApproval[]>(r.approvals_json) ?? [];
  const cols = (a: RunApproval | null, h: RunApproval[]) => ({ approval: a ? JSON.stringify(a) : null, approvals: h.length ? JSON.stringify(h) : null });
  if (raw === null) {
    if (!current) return undefined;
    // What the node refused for want of an answer didn't run, whatever was answered here meanwhile.
    const unheard = b.approval_gave_up === current.id;
    const done: RunApproval = unheard ? { ...current, decision: "deny", decided_by: "hub", decided_at: now, message: "the answer didn't reach the run's machine in time" } : current;
    return cols(null, keepApproval(history, done, now));
  }
  if (typeof raw !== "object") throw new RunError(400, "invalid_request", "approval must be an object or null");
  const x = raw as Record<string, unknown>;
  const id = typeof x.id === "string" && /^a[0-9]{1,6}$/.test(x.id) ? x.id : undefined;
  const asked = typeof x.input === "string" && x.input.trim() ? x.input : undefined;
  if (!id || !asked) throw new RunError(400, "invalid_request", "approval needs an id (a<number>) and an input");
  // The requester answers for all of it, so it is kept whole or not taken.
  if (asked.length > MAX_APPROVAL_INPUT_CHARS) throw new RunError(400, "invalid_request", `the action is too long to show whole (${asked.length} characters)`);
  if (current?.id === id) {
    if (current.decision !== null || current.expires_at > now) return undefined;
    return cols(expired(current), history);
  }
  // An id is used once: a question that was already answered isn't asked again.
  if (history.some((h) => h.id === id)) return undefined;
  // Only a run that was dispatched to ask may ask: nothing else is waiting on an answer.
  if (storedAccess(r.access_json)?.mode !== "ask") throw new RunError(400, "invalid_request", "this run isn't in ask mode");
  const wait = (config.rules?.approvals?.timeout_minutes ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES) * 60_000;
  const input = scrub(config, asked)!;
  const toolAsked = line(x.tool, 60) ?? "?";
  const tool = scrub(config, toolAsked) ?? "?";
  const a: RunApproval = {
    id,
    tool,
    input,
    reason: scrub(config, line(x.reason, 500)),
    asked_at: now,
    expires_at: now + wait,
    decision: null,
    decided_by: null,
    decided_at: null,
    message: null,
  };
  // Judged on the action as it would run. Nodes refuse what redaction would change before asking;
  // if something still reads as a secret here, it is kept hidden and nobody is asked.
  const never = neverApprove(config, { tool: toolAsked, input: asked });
  const owner = ownerSettings(config);
  const hidden = input !== asked || tool !== toolAsked ? "part of it reads as a secret, so it can't be shown whole" : undefined;
  const until = never && owner && !hidden ? ownerDeadline(config, r, now, now) : undefined;
  const notAgents = never ? `not for an agent to allow (${never}); ask the owner` : undefined;
  if (until !== undefined) {
    // the owner's to allow: it waits for them, and no agent can answer it.
    Object.assign(a, { for: "owner", expires_at: until, reason: `needs the owner (${never})${a.reason ? `; ${a.reason}` : ""}` });
  } else {
    // With the channel on and no time left to ask them, a never-list question is refused as it is without a channel.
    const refusal = owner ? (hidden ?? notAgents) : (notAgents ?? hidden);
    if (refusal) Object.assign(a, { decision: "deny", decided_by: "hub", decided_at: now, message: refusal });
  }
  return cols(a, current ? keepApproval(history, current, now) : history);
}

/**
 * `hub runs approve`: the answer to the action a run is waiting on. Only the node that dispatched
 * the run may answer; the run's node hears it in the reply to its next progress report.
 */
export function approveRun(db: Database, config: HubConfig, by: string, id: string, body: unknown, now: number): RunDetail {
  const r = row(db, id);
  if (!r) throw new RunError(404, "run_not_found", `no run ${id}`);
  if (isTerminal(r.state)) throw new RunError(409, "finished", `run ${id} already finished (${r.state})`);
  const a = parseJson<RunApproval>(r.approval_json);
  if (!a || a.decision !== null) throw new RunError(409, "no_approval_pending", `run ${id} isn't waiting on an approval`);
  if (r.requester !== by) throw new RunError(403, "not_your_run", `run ${id} was dispatched by ${r.requester}: only that node answers its approvals`);
  // The owner's own question: no agent answers it, an allow or a refusal alike.
  if (a.for === "owner") throw new RunError(403, "not_for_an_agent", `${a.id} is waiting for the owner's own answer (sent to Telegram); no agent can answer it`);
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.approval_id !== a.id) throw new RunError(409, "approval_changed", `run ${id} is now waiting on ${a.id} (${a.tool} ${line(a.input, 120)}); look again`);
  if (b.decision !== "allow" && b.decision !== "deny") throw new RunError(400, "invalid_request", 'decision must be "allow" or "deny"');
  if (a.expires_at <= now) throw new RunError(409, "approval_expired", `nobody answered ${a.id} in time, so it was refused`);
  // Judged again by the rules as they are now: a question asked before hub.yaml got stricter isn't exempt.
  // (Only what was kept: a question with a hidden part was refused when it came in.)
  const never = b.decision === "allow" ? neverApprove(config, a) : undefined;
  // With the owner's channel on, what has become theirs to allow goes to them, as it would if asked now.
  const until = never ? ownerDeadline(config, r, a.asked_at, now) : undefined;
  if (never && until !== undefined) {
    const theirs: RunApproval = { ...a, for: "owner", expires_at: until, reason: `needs the owner (${never})${a.reason ? `; ${a.reason}` : ""}` };
    db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(theirs), id);
    throw new RunError(403, "not_for_an_agent", `${a.id} is not for an agent to allow (${never}): it was sent to the owner (Telegram)`);
  }
  if (never) {
    const refused: RunApproval = { ...a, decision: "deny", decided_by: "hub", decided_at: now, message: `not for an agent to allow (${never}); ask the owner` };
    db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(refused), id);
    throw new RunError(403, "not_for_an_agent", `${a.id} is not for an agent to allow (${never}): hub refused it; ask the owner`);
  }
  const answered: RunApproval = { ...a, decision: b.decision, decided_by: by, decided_at: now, message: scrub(config, line(b.message, 300)) };
  db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(answered), id);
  return toDetail(db, row(db, id)!, config, now);
}

export function progressRun(db: Database, config: HubConfig, node: string, id: string, body: unknown, now: number): RunDetail {
  const r = nodeRow(db, node, id);
  if (isTerminal(r.state)) throw new RunError(409, "finished", `the run already finished (${r.state})`);
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const approval = reportedApproval(config, r, b, now);
  if (approval) db.query("UPDATE runs SET approval_json = ?, approvals_json = ? WHERE id = ?").run(approval.approval, approval.approvals, id);
  const activity = scrub(config, line(b.activity, 300));
  const native = line(b.session_native_id, 200);
  const ref = line(b.harness_ref, 200);
  db.query(
    `UPDATE runs SET lease_until = ?, activity = COALESCE(?, activity),
       activity_at = CASE WHEN ? IS NOT NULL AND ? IS NOT activity THEN ? ELSE activity_at END,
       session_native_id = COALESCE(?, session_native_id), harness_ref = COALESCE(?, harness_ref)
     WHERE id = ?`,
  ).run(
    now + LEASE_MS,
    activity ?? null,
    activity ?? null,
    activity ?? null,
    now,
    native && NATIVE_ID_PATTERN.test(native) ? native : null,
    ref && NATIVE_ID_PATTERN.test(ref) ? ref : null,
    id,
  );
  return toDetail(db, row(db, id)!, config, now);
}

/** Second redaction pass over run output (nodes redact before sending). */
export function scrub(config: HubConfig, value: string | undefined): string | null {
  return value === undefined ? null : hideHubTokens(redactText(value, config.redact?.extra_patterns ?? []));
}

/** A run's title for a message. One from before titles were scrubbed ahead of being cut may end in the start of a secret. */
export function cleanTitle(config: HubConfig, title: string): string {
  return (scrub(config, title) ?? "").replace(/(?:hub_|\b(?:sk-|gh[po]_|github_pat_))[\w-]*…$/, "[REDACTED]…");
}

/** What an edit run left in its git folder, as its node reported it: only what is well-formed. */
function parseChanges(raw: unknown): RunChanges | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const f = (c.from && typeof c.from === "object" ? c.from : null) as Record<string, unknown> | null;
  const ref = line(f?.ref, 200);
  const commit = line(f?.commit, 64);
  return {
    in_place: c.in_place === true,
    commits: count(c.commits),
    pushed: typeof c.pushed === "boolean" ? c.pushed : null,
    branch: line(c.branch, 200) ?? null,
    uncommitted: count(c.uncommitted),
    uncommitted_before: count(c.uncommitted_before),
    from: ref && commit ? { ref, commit, behind: count(f?.behind), behind_ref: line(f?.behind_ref, 200) ?? null } : null,
  };
}

function parseWork(config: HubConfig, raw: unknown): RunWork | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Record<string, unknown>;
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
  return {
    ran: count(w.ran),
    refused: count(w.refused),
    failed: count(w.failed),
    ...(w.no_commands === true ? { no_commands: true } : {}),
    problem: scrub(config, line(w.problem, 300)),
  };
}

/** Terminal report. Idempotent: a retried finish for an already-finished run changes nothing. */
export function finishRun(db: Database, config: HubConfig, node: string, id: string, body: unknown, now: number): RunDetail {
  const r = nodeRow(db, node, id);
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (typeof b.state !== "string" || !isTerminal(b.state)) {
    throw new RunError(400, "invalid_request", `state must be one of ${TERMINAL_RUN_STATES.join("|")}`);
  }
  if (isTerminal(r.state)) return toDetail(db, r, config, now);

  const native = line(b.session_native_id, 200) ?? r.session_native_id ?? undefined;
  const validNative = native && NATIVE_ID_PATTERN.test(native) ? native : undefined;
  // delegated#N is an OpenClaw helper reference, not an indexed session.
  const indexed = validNative && !(r.harness === "openclaw" && validNative.startsWith("delegated#"));
  const sessionId = indexed ? `${r.target_node}:${r.harness}:${validNative}` : null;
  const usage: Record<string, number> = {};
  if (b.usage && typeof b.usage === "object") {
    for (const [k, v] of Object.entries(b.usage as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && /^[a-z_]{1,40}$/.test(k)) usage[k] = v;
    }
  }
  const exitCode = typeof b.exit_code === "number" && Number.isInteger(b.exit_code) ? b.exit_code : null;
  const errorKind = line(b.error_kind, 40) ?? null;
  const ref = line(b.harness_ref, 200);
  const harnessRef = ref && NATIVE_ID_PATTERN.test(ref) ? ref : undefined;
  const denials = Array.isArray(b.denials)
    ? b.denials.slice(0, MAX_DENIALS).flatMap((d): RunDenial[] => {
        if (!d || typeof d !== "object") return [];
        const x = d as Record<string, unknown>;
        return [{ tool: line(x.tool, 60) ?? "?", input: scrub(config, line(x.input, 300)) ?? "", message: scrub(config, line(x.message, 500)) ?? "" }];
      })
    : [];
  db.transaction(() => {
    const finished = db.query(
      `UPDATE runs SET state = ?, finished_at = ?, lease_until = NULL, exit_code = ?,
         final_text = ?, error = ?, error_kind = ?, question = ?,
         session_native_id = ?, session_id = COALESCE(?, session_id), usage_json = ?,
         cwd = COALESCE(?, cwd), branch = COALESCE(?, branch), harness_ref = COALESCE(?, harness_ref),
         preflight_json = COALESCE(?, preflight_json), denials_json = ?, model_resolved = COALESCE(?, model_resolved)
       WHERE id = ? AND state IN ('queued', 'claimed', 'running')`,
    ).run(
      b.state as string,
      now,
      exitCode,
      scrub(config, text(b.final_text, MAX_FINAL_CHARS)),
      scrub(config, line(b.error, 2000)),
      errorKind,
      scrub(config, text(b.question, 4000)),
      validNative ?? null,
      sessionId,
      Object.keys(usage).length ? JSON.stringify(usage) : null,
      line(b.cwd, 1000) ?? null,
      line(b.branch, 200) ?? null,
      harnessRef ?? null,
      jsonCapped(b.preflight, MAX_PREFLIGHT_CHARS),
      denials.length ? JSON.stringify(denials) : null,
      typeof b.model_resolved === "string" && MODEL_PATTERN.test(b.model_resolved) ? b.model_resolved : null,
      id,
    );
    if (!finished.changes) return;
    const changes = parseChanges(b.changes);
    if (changes) db.query("UPDATE runs SET changes_json = ? WHERE id = ?").run(JSON.stringify(changes), id);
    const work = parseWork(config, b.work);
    if (work) db.query("UPDATE runs SET work_json = ? WHERE id = ?").run(JSON.stringify(work), id);
    if (r.profile === "edit") folderLeft(db, r.workdir_id ?? r.id, changes, now);
    if (sessionId) db.query("UPDATE sessions SET kind = 'hub_run', run_id = ? WHERE id = ?").run(id, sessionId);
    // Nothing waits on an answer any more.
    const waiting = parseJson<RunApproval>(r.approval_json);
    if (waiting) {
      // The node clears a question once it has acted on the answer. One still here was allowed at the
      // very end: the record says the run never confirmed getting it, so "allowed" isn't read as "ran".
      const unconfirmed: RunApproval =
        waiting.decision === "allow" ? { ...waiting, message: "the run ended before it confirmed getting this answer, so the action may not have run" } : waiting;
      const kept = keepApproval(parseJson<RunApproval[]>(r.approvals_json) ?? [], unconfirmed, now);
      db.query("UPDATE runs SET approval_json = NULL, approvals_json = ? WHERE id = ?").run(JSON.stringify(kept), id);
    }
    const rateLimitFailure = b.state === "failed" && errorKind === "rate_limit";
    const pool = r.pool ?? poolFor(config, `${r.target_node}:${r.harness}`, r.model);
    observeRun(db, config, pool, id, { succeeded: b.state === "succeeded", rateLimitFailure, rateLimit: b.rate_limit }, now);
    if (rateLimitFailure) rerouteRun(db, config, row(db, id)!, now);
    else if (b.state === "failed" && errorKind === "model") nextModelRun(db, config, row(db, id)!, now);
    if (b.state === "succeeded") resolveQuestions(db, r, now);
    expireQuestions(db, config, now);
  })();
  return toDetail(db, row(db, id)!, config, now);
}

/**
 * Queued/claimed runs are cancelled at once; a running one is asked to stop
 * via its node's heartbeat. Only the requesting node, or a node that may
 * dispatch to the run's target, can cancel it.
 */
export function cancelRun(db: Database, config: HubConfig, id: string, now: number, by: string): RunDetail {
  const r = row(db, id);
  if (!r) throw new RunError(404, "run_not_found", `no run ${id}`);
  const to = `${r.target_node}:${r.harness}`;
  if (r.requester !== by && !(config.rules?.dispatch_matrix?.[by] ?? []).some((p) => matchesTarget(p, to))) {
    throw new RunError(403, "not_allowed", `node "${by}" may not cancel runs on ${to}`);
  }
  db.query(
    `UPDATE runs SET cancel_requested_at = ?,
       state = CASE WHEN state = 'running' THEN state ELSE 'cancelled' END,
       finished_at = CASE WHEN state = 'running' THEN finished_at ELSE ? END,
       lease_until = CASE WHEN state = 'running' THEN lease_until ELSE NULL END,
       error = CASE WHEN state = 'running' THEN error ELSE 'cancelled before it started' END
     WHERE id = ? AND (state IN ('queued', 'claimed') OR (state = 'running' AND cancel_requested_at IS NULL))`,
  ).run(now, now, id);
  return toDetail(db, row(db, id)!, config, now);
}

/** Heartbeat side: renew this node's leases and return the runs it should cancel. */
export function heartbeatRuns(db: Database, node: string, activeRuns: unknown, now: number): string[] {
  const ids = Array.isArray(activeRuns) ? activeRuns.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
  const renew = db.query(
    "UPDATE runs SET lease_until = ? WHERE id = ? AND target_node = ? AND state IN ('claimed', 'running')",
  );
  db.transaction(() => {
    for (const id of ids) renew.run(now + LEASE_MS, id, node);
  })();
  return (
    db
      .query(
        "SELECT id FROM runs WHERE target_node = ? AND state IN ('claimed', 'running') AND cancel_requested_at IS NOT NULL",
      )
      .all(node) as { id: string }[]
  ).map((x) => x.id);
}

/** How far a node's transcript clock may be off from the hub's, for `getRunLog`. */
const LOG_SKEW_MS = 60_000;

function validRunNativeId(r: Pick<RunRow, "session_native_id">): string | null {
  return r.session_native_id && NATIVE_ID_PATTERN.test(r.session_native_id) ? r.session_native_id : null;
}

/** The stored session link, or the index key for the native session reported during the run. */
export function getRunSessionId(r: Pick<RunRow, "session_id" | "session_native_id" | "target_node" | "harness">): string | null {
  if (r.session_id !== null) return r.session_id;
  const native = validRunNativeId(r);
  if (!native || (r.harness === "openclaw" && native.startsWith("delegated#"))) return null;
  return `${r.target_node}:${r.harness}:${native}`;
}

/** The start of a prompt, whitespace-folded, to find it among a transcript's user messages. */
function promptHead(text: string, max = 80): string {
  return text.slice(0, max * 4).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * A run's steps from its session. A reply continues the same session, and each turn starts with
 * its prompt, so a run whose prompt is found in the transcript is bounded by sequence: from its
 * prompt to the next run's (each event is one run's, whatever the node's clock says). Where a bound
 * has to be a time (the end of a thread's last run, or a prompt that can't be found), hub times are
 * moved onto the node's clock by a found prompt's offset; neighbouring turns split the gap between
 * them at its middle, and the outer ends get a minute's margin.
 */
export function getRunLog(db: Database, id: string, tail: number, now: number): RunLogResponse | null {
  const r = row(db, id);
  if (!r) return null;
  const native = validRunNativeId(r);
  const sessionId = getRunSessionId(r);
  const out: RunLogResponse = { run_id: r.id, state: r.state, session_id: sessionId, events: [], earlier: 0 };
  if (!sessionId || r.started_at === null) return out;

  type Turn = { id: string; prompt: string; started_at: number; finished_at: number | null };
  const thread = db
    .query(
      "SELECT id, prompt, started_at, finished_at FROM runs WHERE target_node = ? AND harness = ? AND session_native_id = ? AND started_at IS NOT NULL ORDER BY started_at, created_at, id",
    )
    .all(r.target_node, r.harness, native) as Turn[];
  const i = thread.findIndex((t) => t.id === r.id);
  const prompts = db
    .query("SELECT seq, ts, text FROM events WHERE session_id = ? AND role = 'user' ORDER BY seq LIMIT 5000")
    .all(sessionId) as { seq: number; ts: number; text: string }[];
  // Each run's prompt, in order: the first matching user message after the previous run's.
  let after = -1;
  const anchors = thread.map((t) => {
    // The run keeps its prompt as written; the transcript was redacted, whole, on its way in.
    const heads = new Set([promptHead(t.prompt), promptHead(redactText(t.prompt))].filter(Boolean));
    const hit = prompts.find((p) => p.seq > after && [...heads].some((head) => promptHead(p.text, head.length) === head));
    if (hit) after = hit.seq;
    return hit ?? null;
  });
  const mid = (a: number, b: number) => Math.floor((a + b) / 2);
  const own = anchors[i] ?? null;
  const prev = thread[i - 1];
  const next = thread[i + 1];
  // How far the node's clock is from the hub's, read off a found prompt (this run's, else the nearest),
  // so the time bounds below are in transcript time.
  const k = [i, ...thread.map((_, j) => j).filter((j) => j !== i).sort((a, b) => Math.abs(a - i) - Math.abs(b - i))].find((j) => anchors[j]);
  const offset = k === undefined ? 0 : anchors[k]!.ts - thread[k]!.started_at;
  let seqFrom = 0;
  let seqTo = Number.MAX_SAFE_INTEGER;
  let from = 0;
  let to = Number.MAX_SAFE_INTEGER;
  if (own) seqFrom = own.seq;
  else from = offset + (prev ? mid(prev.finished_at ?? prev.started_at, r.started_at) : r.started_at - LOG_SKEW_MS);
  const nextAnchor = anchors[i + 1] ?? null;
  if (next && nextAnchor) seqTo = nextAnchor.seq;
  else if (next) to = offset + mid(r.finished_at ?? next.started_at, next.started_at);
  else to = offset + (r.finished_at ?? now) + LOG_SKEW_MS;

  const where = "session_id = ? AND seq >= ? AND seq < ? AND ts >= ? AND ts < ?";
  const args = [sessionId, seqFrom, seqTo, from, to] as const;
  const rows = db.query(`SELECT seq, ts, role, tool_name, text FROM events WHERE ${where} ORDER BY seq DESC LIMIT ?`).all(...args, tail) as SessionEventOut[];
  const total = (db.query(`SELECT COUNT(*) AS n FROM events WHERE ${where}`).get(...args) as { n: number }).n;
  out.events = rows.reverse();
  out.earlier = Math.max(0, total - rows.length);
  return out;
}

export const MAX_THREAD_IDS = 500;
/** How long `hub runs clean` holds a thread while it removes the folder (replies wait). */
export const WORKDIR_RESERVE_MS = 10 * 60_000;

type ThreadRow = Pick<
  RunRow,
  "id" | "target_node" | "harness" | "title" | "repo" | "state" | "created_at" | "started_at" | "finished_at" | "workdir_id" | "workdir_removed_at"
>;
const THREAD_COLUMNS = "id, target_node, harness, title, repo, state, created_at, started_at, finished_at, workdir_id, workdir_removed_at";

function isActive(state: string): boolean {
  return state === "queued" || state === "claimed" || state === "running";
}

/** The thread `id` starts, from its runs (in creation order); null when no thread starts with it. */
function threadInfo(id: string, rows: ThreadRow[], now: number): ThreadInfo | null {
  const first = rows.find((r) => r.id === id);
  // A reply carries its thread's workdir_id; only a thread's first run names a workdir.
  if (!first || first.workdir_id) return null;
  const last = rows[rows.length - 1]!;
  const lastActivity = Math.max(...rows.map((r) => r.finished_at ?? r.started_at ?? r.created_at));
  return {
    id,
    target_node: first.target_node,
    harness: first.harness,
    title: first.title,
    repo: first.repo,
    runs: rows.length,
    active: rows.some((r) => isActive(r.state)),
    last_run_id: last.id,
    last_state: last.state as RunState,
    last_activity: lastActivity,
    idle_ms: Math.max(0, now - lastActivity),
    workdir_removed_at: first.workdir_removed_at,
  };
}

function threadRows(db: Database, ids: string[]): Map<string, ThreadRow[]> {
  const ph = ids.map(() => "?").join(",");
  const rows = db
    .query(`SELECT ${THREAD_COLUMNS} FROM runs WHERE id IN (${ph}) OR workdir_id IN (${ph}) ORDER BY created_at, id`)
    .all(...ids, ...ids) as ThreadRow[];
  const byThread = new Map<string, ThreadRow[]>();
  for (const r of rows) {
    const key = r.workdir_id ?? r.id;
    byThread.set(key, [...(byThread.get(key) ?? []), r]);
  }
  return byThread;
}

/** Each thread hub knows by its first run's id (a workdir's name): its runs' states and last activity. */
export function getThreads(db: Database, ids: unknown, now: number): Record<string, ThreadInfo | null> {
  if (!Array.isArray(ids) || ids.length > MAX_THREAD_IDS || !ids.every((x) => typeof x === "string" && /^r[a-z0-9]{6}$/.test(x))) {
    throw new RunError(400, "invalid_request", `ids must be a list of at most ${MAX_THREAD_IDS} run ids`);
  }
  const byThread = ids.length ? threadRows(db, ids as string[]) : new Map<string, ThreadRow[]>();
  return Object.fromEntries((ids as string[]).map((id) => [id, threadInfo(id, byThread.get(id) ?? [], now)]));
}

function ownThread(db: Database, node: string, id: unknown, now: number): { id: string; thread: ThreadInfo } {
  if (typeof id !== "string" || !/^r[a-z0-9]{6}$/.test(id)) throw new RunError(400, "invalid_request", "id must be a run id");
  const thread = threadInfo(id, threadRows(db, [id]).get(id) ?? [], now);
  if (!thread) throw new RunError(404, "run_not_found", `no thread starts with ${id}`);
  // In team mode another machine's run may be someone else's, who needn't be told of.
  if (thread.target_node !== node && teamOn(db)) throw new RunError(404, "run_not_found", `no thread starts with ${id}`);
  if (thread.target_node !== node) throw new RunError(403, "not_your_thread", `${id} is a ${thread.target_node} thread; clean it there`);
  return { id, thread };
}

/**
 * `hub runs clean` and the hub, per folder:
 * 1. reserve: holds a finished thread while the node takes stock of its folder (read-only). Refused
 *    while a run in it is going; replies wait. The hold lapses on its own after a while.
 * 2. close, right before anything is deleted: in one step, refused if a run in the thread is going or
 *    it has had a run since it was reserved (`last_run_id`), marks the folder removed. Replies are refused from then on, with no lease that could lapse
 *    mid-removal and no later notice that could be lost.
 *    The node names each close with a token of its own, so it knows it even when the answer is lost.
 * 3. release: ends a hold that didn't lead to a removal; with `close_token`, also undoes that close
 *    when its removal failed before touching anything (the node checked the folder is intact), but only
 *    if it's still the latest close: one cleanup can't reopen a thread another has closed since.
 */
export function reserveThread(db: Database, node: string, body: unknown, now: number): ThreadInfo {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  return db.transaction(() => {
    const { id, thread } = ownThread(db, node, b.id, now);
    if (thread.active) throw new RunError(409, "thread_active", `its thread is still going (${thread.last_run_id} ${thread.last_state})`);
    db.query("UPDATE runs SET workdir_reserved_until = ? WHERE id = ?").run(now + WORKDIR_RESERVE_MS, id);
    return thread;
  })();
}

const CLOSE_TOKEN = /^[a-f0-9]{32}$/;

export function closeThread(db: Database, node: string, body: unknown, now: number): ThreadInfo {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (typeof b.close_token !== "string" || !CLOSE_TOKEN.test(b.close_token)) throw new RunError(400, "invalid_request", "close_token must be 32 hex characters");
  const token = b.close_token;
  return db.transaction(() => {
    const { id, thread } = ownThread(db, node, b.id, now);
    if (thread.active) throw new RunError(409, "thread_active", `its thread is still going (${thread.last_run_id} ${thread.last_state})`);
    // Only the thread as it was checked: a run since then (the hold lapsed, a reply came and went) means check again.
    if (b.last_run_id !== thread.last_run_id) {
      throw new RunError(409, "thread_changed", `its thread has had a run since it was checked (now ${thread.last_run_id}); list again`);
    }
    db.query("UPDATE runs SET workdir_reserved_until = NULL, workdir_removed_at = ?, workdir_close_token = ? WHERE id = ?").run(now, token, id);
    return threadInfo(id, threadRows(db, [id]).get(id) ?? [], now)!;
  })();
}

export function releaseThread(db: Database, node: string, body: unknown, now: number): ThreadInfo & { reopened: boolean } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.close_token !== undefined && (typeof b.close_token !== "string" || !CLOSE_TOKEN.test(b.close_token))) {
    throw new RunError(400, "invalid_request", "close_token must be 32 hex characters");
  }
  return db.transaction(() => {
    const { id } = ownThread(db, node, b.id, now);
    db.query("UPDATE runs SET workdir_reserved_until = NULL WHERE id = ?").run(id);
    // Reopened only by the close it names, if that's still the latest (none applied: nothing to undo).
    const reopened =
      b.close_token !== undefined &&
      db.query("UPDATE runs SET workdir_removed_at = NULL, workdir_close_token = NULL WHERE id = ? AND workdir_close_token = ?").run(id, b.close_token as string).changes > 0;
    return { ...threadInfo(id, threadRows(db, [id]).get(id) ?? [], now)!, reopened };
  })();
}

export function getRun(db: Database, config: HubConfig, id: string, now: number): RunDetail | null {
  const r = row(db, id);
  return r ? toDetail(db, r, config, now) : null;
}

export function isRunTerminal(detail: RunDetail): boolean {
  return isTerminal(detail.state);
}

export function listRuns(
  db: Database,
  opts: { state?: string; node?: string; limit?: number; viewer?: Viewer },
  now: number,
): RunSummary[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.state === "active") where.push("state IN ('queued', 'claimed', 'running')");
  // Questions still waiting on someone: not answered, redispatched or expired.
  else if (opts.state === "open") where.push("state IN ('needs_input', 'blocked') AND resolved_at IS NULL");
  else if (opts.state && opts.state !== "all") {
    where.push("state = ?");
    params.push(opts.state);
  }
  if (opts.viewer) {
    where.push(RUN_VISIBLE);
    params.push(...runParams(opts.viewer));
  }
  if (opts.node) {
    where.push("(target_node = ? OR requester = ?)");
    params.push(opts.node, opts.node);
  }
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
  const rows = db
    .query(
      `SELECT * FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
    )
    .all(...params) as RunRow[];
  return rows.map((r) => toSummary(r, now));
}

/** In-process wake-ups for long-polls: a node waiting for work, a client waiting for a run to change. */
export class Waiters {
  private readonly sets = new Map<string, Set<() => void>>();

  wait(key: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let set = this.sets.get(key);
      if (!set) {
        set = new Set();
        this.sets.set(key, set);
      }
      const s = set;
      const done = () => {
        clearTimeout(timer);
        s.delete(done);
        if (s.size === 0 && this.sets.get(key) === s) this.sets.delete(key);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      s.add(done);
    });
  }

  notify(key: string): void {
    for (const f of [...(this.sets.get(key) ?? [])]) f();
  }
}
