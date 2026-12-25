/**
 * Request/response shapes shared between src/server/http.ts and
 * src/shared/client.ts. Timestamps are integer ms since epoch.
 */

export type Scope = "ingest" | "claim" | "search" | "dispatch" | `service:${string}:claim` | `service:${string}:respond`;
export type Os = "linux" | "windows" | "darwin";
export type Harness = "claude" | "codex" | "openclaw" | "markdown" | "antigravity";
export type SessionKind = "main" | "subagent" | "guardian" | "hub_run";
export type EventRole = "user" | "assistant" | "tool_call" | "tool_result";
export type SourceState = "ok" | "degraded" | "disabled";

export interface EnrollRequest {
  code: string;
  os: Os;
  hostname: string;
  agent_version: string;
}

export interface EnrollResponse {
  node: string;
  token: string;
  server_url: string;
  scopes: Scope[];
}

export interface HeartbeatRequest {
  agent_version: string;
  os: Os;
  hostname: string;
  /** Runs this node is still working on; their leases are renewed. */
  active_runs?: string[];
}

export interface HeartbeatResponse {
  config_version: string;
  /** Runs on this node that someone asked to cancel. */
  cancel: string[];
  /** sha256 of the server's dist/SHA256SUMS; sent only to nodes with `auto_update: true`. */
  dist_sums?: string;
  /** Present when the server wants this node to run its health check now. */
  health?: HealthCheckRequest;
}

// --- health checks (hub health) ----------------------------------------------------------------

export type HealthState = "ok" | "degraded" | "down";
export type HealthTrigger = "start" | "schedule" | "manual" | "recheck";
/** What the owner was told about a target: sent, suppressed (channel off or notify: false), or a send still to do. */
export type HealthNoticeState = "sent" | "suppressed" | "pending" | "retrying";

/** What the server asks a node to check (sent in the heartbeat response). */
export interface HealthCheckRequest {
  trigger: HealthTrigger;
  /** This node's dispatch harnesses (enabled targets "<node>:<harness>"). */
  harnesses: string[];
  canary: boolean;
  canary_timeout_seconds: number;
}

/** One harness's result, as the node reports it. */
export interface HarnessHealthReport {
  harness: string;
  state: HealthState;
  /** Why it isn't ok (null when it is). */
  reason: string | null;
  bin: string | null;
  version: string | null;
  auth: "ok" | "failed" | "unknown";
  canary: "ok" | "failed" | "timed_out" | "skipped";
  canary_ms: number | null;
  /**
   * Claude only: what it's logged in with and when that ends (null: no known end). Absent when it
   * couldn't be told, or from an agent that predates it. "hub_token" is the one `hub claude-token` saved.
   * A stored login ends some time between `ends_from` and `expires_at`; Claude Code can't say when exactly.
   */
  login?: { method: string; expires_at: number | null; ends_from?: number };
}

/** POST /v1/health: a node's whole check. */
export interface HealthReport {
  trigger: HealthTrigger;
  agent_version: string;
  /** Free space on the volume of the agent's data dir, in GiB (null when unknown). */
  disk_free_gib: number | null;
  checks: HarnessHealthReport[];
}

/**
 * The latest state of one checked target. What nodes report: "<node>:<harness>", "<node>" for the
 * node itself, and "<node>:claude:login" for when its Claude login ends. What the server sees for
 * itself (kind "watch"): "<node>:online", "<node>:checks", "hub:uploads", "hub:backup:<name>".
 */
export interface HealthTarget {
  target: string;
  node: string;
  kind: "node" | "harness" | "login" | "watch";
  state: HealthState;
  reason: string | null;
  checked_at: number;
  /** When it entered this state. */
  since_at: number;
  trigger: HealthTrigger;
  detail: Record<string, unknown>;
  /** The owner notice for its last down/up change, when there was one. */
  notice?: { state: HealthNoticeState; failures: number; retry_at: number | null; error: string | null };
}

export interface HealthHistoryEntry {
  target: string;
  state: HealthState;
  reason: string | null;
  checked_at: number;
  trigger: HealthTrigger;
}

export interface HealthNodeSchedule {
  node: string;
  online: boolean;
  last_check_at: number | null;
  requested_at: number | null;
}

/** GET /v1/health */
export interface HealthResponse {
  now: number;
  enabled: boolean;
  interval_hours: number;
  targets: HealthTarget[];
  nodes: HealthNodeSchedule[];
  /** With ?target=: that target's recent checks, newest first. */
  history?: HealthHistoryEntry[];
}

/** The counts behind `hub status`'s one health line. */
export interface HealthSummary {
  ok: number;
  degraded: number;
  down: number;
  /** Down first, then degraded, each with its reason and since when. */
  problems: { target: string; state: HealthState; reason: string | null; since_at: number }[];
}

export interface ConfigResponse {
  config_version: string;
  services: unknown;
  node: unknown;
  /** Top-level hub.yaml `ingest:`/`redact:` sections (global policy, not per-node). */
  ingest: unknown;
  redact: unknown;
}

export interface StatusNode {
  name: string;
  os: Os;
  online: boolean;
  last_seen_at: number | null;
  agent_version: string | null;
  revoked: boolean;
}

export interface SourceStatus {
  node: string;
  harness: Harness;
  state: SourceState;
  last_error: string | null;
  last_ingest_at: number | null;
  events_count: number;
}

/** Semantic index progress; absent when the server runs keyword-only. */
export interface EmbedStatus {
  model: string;
  pending: number;
  done: number;
  failed: number;
  /** Vectors loaded in the server's in-memory index. */
  indexed: number;
}

/** Who answers hub's model calls: each job's providers in order, and what came of the calls since the server started. */
export type ModelCalls = {
  job: string;
  providers: {
    name: string;
    answered: number;
    failed: number;
    /** Set while its latest call failed. */
    failing_since: number | null;
    last_error: string | null;
    last_error_at: number | null;
  }[];
}[];

export interface StatusResponse {
  server_version: string;
  now: number;
  nodes: StatusNode[];
  sources: SourceStatus[];
  embed?: EmbedStatus;
  ask?: boolean;
  /** The routing classifier (e.g. "jev:typesafe/jev-1.13"), or null when hub.yaml sets up none. */
  router?: string | null;
  model_calls?: ModelCalls;
  /** Dropped runs waiting for the owner (hub runs dropped). */
  dropped_waiting?: number;
  /** Latest health checks (absent from servers older than hub health). */
  health?: HealthSummary;
}

export interface HealthzResponse {
  ok: true;
  version: string;
}

export interface ErrorResponse {
  error: string;
  scope?: string;
  /** Extra context for some errors (e.g. which ask models failed, by status). */
  detail?: string;
}

/** Wire shape of a NormalizedSession (src/agent/sources/types.ts), sent to POST /v1/ingest. */
export interface IngestSessionWire {
  native_id: string;
  kind: SessionKind;
  parent_id?: string;
  title?: string;
  cwd?: string;
  cwd_norm?: string;
  repo?: string;
  /** Every project this batch saw the session in, when `repo` alone doesn't say it. Used in team mode only. */
  projects?: string[];
  git_branch?: string;
  model?: string;
  harness_version?: string;
  started_at?: number;
  last_event_at?: number;
  raw_ref?: string;
  /** markdown harness only: replace this session's stored events with this batch's. */
  replace_events?: boolean;
}

/** Wire shape of a NormalizedEvent, already redacted. */
export interface IngestEventWire {
  session_native_id: string;
  seq: number;
  ts: number;
  role: EventRole;
  tool_name?: string;
  text: string;
  orig_len: number;
  raw_pos: number;
}

export interface DiscoveryProgress {
  processed: number;
  /** null for a paginated database sweep until its final page. */
  total: number | null;
  unresolved: number;
  complete: boolean;
  /** A failed/unavailable metadata scan; completion never attests inaccessible directories. */
  error?: string;
}

export interface IngestBatchRequest {
  /** Metadata-only sweep; events, replacement and pruning are forbidden. */
  discovery?: DiscoveryProgress;
  /**
   * markdown harness only: the raw_refs of every digest file the node can see now. The server
   * deletes this node's markdown sessions whose raw_ref is not listed (deleted or renamed files).
   */
  markdown_live_refs?: string[];
  harness: Harness;
  sessions: IngestSessionWire[];
  events: IngestEventWire[];
  source_health: { state: SourceState; last_error?: string };
  /** Usage-limit readings found in the sessions (codex `token_count` events), oldest first. */
  quota?: QuotaObservationWire[];
}

/**
 * One usage-limit window as a harness reported it. Window names are the
 * window length: "5h", "7d", or "<n>m" when it isn't a whole hour/day.
 */
export interface QuotaWindowWire {
  window: string;
  /** 0-100. */
  used_pct: number;
  /** Epoch ms; null when the harness didn't say. */
  resets_at: number | null;
}

/** A harness's view of its account's usage limits at one moment. */
export interface QuotaObservationWire {
  /** Epoch ms of the session line (or stream event) that carried it. */
  observed_at: number;
  windows: QuotaWindowWire[];
  /** The harness said a limit is reached right now. */
  reached?: boolean;
}

export interface IngestResponse {
  accepted: number;
  duplicates: number;
  /** Malformed sessions/events the server dropped from the batch. */
  rejected?: number;
}

export interface SearchHit {
  seq: number;
  ts: number;
  role: EventRole;
  snippet: string;
}

export interface SearchResultEntry {
  node: string;
  harness: Harness;
  kind: SessionKind;
  title: string | null;
  /** For untitled sessions: the start of the first real user message (most sessions have no title). */
  preview: string | null;
  cwd: string | null;
  repo: string | null;
  last_event_at: number | null;
  session_id: string;
  score: number;
  hits: SearchHit[];
}

export interface SearchRequest {
  q: string;
  machine?: string;
  harness?: Harness;
  since?: string;
  repo?: string;
  kind?: SessionKind;
  limit?: number;
  /** Leave out matches by meaning that score lower than this (0 to 1). Default: `embed.min_score` in hub.yaml. */
  min_score?: number;
  /** false: exclude the search from usage reporting and private evaluation. */
  log?: boolean;
}

export interface SearchResponse {
  results: SearchResultEntry[];
  /** "hybrid" when semantic search contributed; absent or "keyword" otherwise. */
  mode?: "keyword" | "hybrid";
}

/** POST /v1/ask. Filters, when given, bind every search the model runs. */
export interface AskRequest {
  q: string;
  machine?: string;
  harness?: Harness;
  since?: string;
  repo?: string;
  /** false: exclude the question from usage reporting and private evaluation. */
  log?: boolean;
}

export interface AskCitation {
  /** The [n] used in the answer text. */
  n: number;
  session_id: string;
  seq: number;
  ts: number;
  role: EventRole;
  node: string;
  harness: Harness;
  kind: SessionKind;
  title: string | null;
  /** The session's first prompt (identifies an untitled session), not the cited text. */
  preview: string | null;
  /** The cited text itself, as the model saw it. */
  excerpt: string;
}

export interface AskResponse {
  /**
   * ok: a cited answer · no_matches: nothing in the index · synthesis_failed: the
   * model failed, `hits` holds the raw evidence · uncited: the answer cites
   * nothing, so treat it as unsupported and read `hits`.
   */
  status: "ok" | "no_matches" | "synthesis_failed" | "uncited";
  /** Why synthesis failed. */
  error?: string;
  /** The raw search evidence, when there's no trustworthy cited answer. */
  hits?: AskCitation[];
  answer: string;
  citations: AskCitation[];
  /** Every search that ran, in order (the question itself first). */
  queries: string[];
  /** "<target>/<model>" that produced the answer, or null if no model call succeeded. */
  model: string | null;
  rounds: number;
  ms: number;
  /** Each model call: who, how it ended, time and tokens. For measuring; not sent over HTTP. */
  calls?: {
    step: string;
    target: string;
    model: string;
    thinking?: string;
    result: string;
    ms: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    thinking_tokens?: number;
  }[];
}

export interface SessionEventOut {
  seq: number;
  ts: number;
  role: EventRole;
  tool_name: string | null;
  text: string;
}

/** POST /v1/runs/threads: what hub knows about threads, each named by its first run (= its workdir's name). */
export interface ThreadsRequest {
  ids: string[];
}

export interface ThreadInfo {
  id: string;
  target_node: string;
  harness: Harness;
  title: string;
  repo: string | null;
  /** Runs in the thread: its first run and the replies. */
  runs: number;
  /** A run in the thread is queued, claimed or running. */
  active: boolean;
  last_run_id: string;
  last_state: RunState;
  /** The latest of the thread's runs' finish, start or creation times (hub clock). */
  last_activity: number;
  /** How long ago that was, by the hub's clock (so a node's own clock doesn't matter). */
  idle_ms: number;
  /** When `hub runs clean` removed the thread's folder; replies are refused from then on. */
  workdir_removed_at: number | null;
}

/** null: no thread starts with that run (unknown to this hub, or a reply's id). */
export interface ThreadsResponse {
  threads: Record<string, ThreadInfo | null>;
}

/** GET /v1/runs/:id/log: what a run did, its newest steps first cut to `tail`, in order. */
export interface RunLogResponse {
  run_id: string;
  state: RunState;
  /** The run's indexed session (known once the run has started one); null when it has none. */
  session_id: string | null;
  events: SessionEventOut[];
  /** The run's steps before the ones returned. */
  earlier: number;
}

export interface SessionShowResponse {
  /** Team mode: the owner shares only that this session exists, so there is no text here. */
  shared?: "summary";
  session: {
    id: string;
    node: string;
    harness: Harness;
    native_id: string;
    kind: SessionKind;
    parent_id: string | null;
    title: string | null;
    cwd: string | null;
    cwd_norm: string | null;
    repo: string | null;
    git_branch: string | null;
    model: string | null;
    harness_version: string | null;
    started_at: number | null;
    last_event_at: number | null;
    raw_ref: string | null;
  };
  events: SessionEventOut[];
}

// ---------------------------------------------------------------- team mode (hub.yaml `team:`)

/** summary: that a session exists (title, project, agent, dates). full: its text too. */
export type ShareLevel = "summary" | "full";

export interface TeamShare {
  owner: string;
  project: string;
  /** A person, or "*" for everyone. */
  shared_with: string;
  level: ShareLevel;
  created_at: number;
  created_by_node: string;
}

/** GET /v1/team */
export interface TeamInfo {
  person: string;
  people: string[];
  machines: string[];
  given: TeamShare[];
  received: TeamShare[];
  /** Sessions kept private though their project is shared. */
  hidden: string[];
  approvals: TeamApprovals;
  /** Files that wait for this person's yes or answer. */
  files_waiting: number;
}

/** How this person can say yes to something, e.g. a file for someone else. `way` null: nobody can be asked, so files between people are off. */
export interface TeamApprovals {
  way: "pin" | null;
  /** `wrong`: PINs tried since the last right one. */
  pin: { set_at: number; set_node: string; wrong: number; locked_until: number | null } | null;
}

/** One file, or a request for one, between two people. /v1/team/files. The words in it are the other person's, or their agent's. */
export interface TeamFile {
  id: string;
  state: "asked" | "offered" | "approved" | "uploaded" | "accepted" | "received" | "closed";
  you: "owner" | "recipient";
  started_by: string;
  owner: string;
  recipient: string;
  created_at: number;
  changed_at: number;
  asked_at: number | null;
  asked_node: string | null;
  asked_what: string | null;
  asked_why: string | null;
  offered_at: number | null;
  offer_why: string | null;
  owner_node: string | null;
  filename: string | null;
  size: number | null;
  sha256: string | null;
  approved_at: number | null;
  approved_node: string | null;
  approved_via: string | null;
  uploaded_at: number | null;
  accepted_at: number | null;
  accepted_via: string | null;
  recipient_node: string | null;
  /** When its bytes were first handed out; `received_at` is the machine saying they arrived whole. */
  fetched_at: number | null;
  received_at: number | null;
  closed_at: number | null;
  closed_by: string | null;
  closed_why: string | null;
}

/** POST /v1/team/share */
export interface TeamShareResponse {
  project: string;
  shared_with: string;
  level: ShareLevel;
  /** false: a dry run. */
  applied: boolean;
  /** What it covers today: past sessions are shared too, and later ones as they come. */
  sessions: number;
  folders: string[];
}

export interface TeamHideResponse {
  session_id: string;
  hidden: boolean;
}

/** GET /v1/team/sessions */
export interface TeamSession {
  session_id: string;
  owner: string;
  project: string | null;
  title: string | null;
  machine: string;
  harness: Harness;
  started_at: number | null;
  last_event_at: number | null;
  access: ShareLevel;
}

/** GET /v1/team/reads: someone else's read of one of the caller's sessions. */
export interface TeamRead {
  /** The latest time, and how many there were like it. */
  at: number;
  times: number;
  reader: string;
  reader_node: string;
  session_id: string;
  title: string | null;
  /** search: its text stood in search results. ask: it was given to the answer model. show, raw: opened. */
  how: "search" | "ask" | "show" | "raw";
}

export interface TeamReadsResponse {
  reads: TeamRead[];
  /** There are older ones: ask again with ?before=<the last line's at>. */
  more: boolean;
}

// ---------------------------------------------------------------- dispatch

/**
 * read: reads files and repos. research: read, plus Hub's own conversation index through
 * `hub search`/`hub show`/`hub ask` (Claude targets only, nothing can be added to it). edit: may edit.
 */
export type RunProfile = "read" | "research" | "edit";
export const RUN_PROFILES: readonly RunProfile[] = ["read", "research", "edit"];
export function isRunProfile(v: unknown): v is RunProfile {
  return (RUN_PROFILES as readonly unknown[]).includes(v);
}
export type ActiveRunState = "queued" | "claimed" | "running";
/**
 * needs_input: the run stopped to ask a real question (HUB_NEEDS_INPUT). blocked: the environment or a
 * permission stopped the work and there is nothing to decide (HUB_BLOCKED); `question` says what is missing.
 */
export type TerminalRunState = "succeeded" | "failed" | "needs_input" | "blocked" | "cancelled" | "timed_out" | "crashed";
export type RunState = ActiveRunState | TerminalRunState;
export const TERMINAL_RUN_STATES: readonly TerminalRunState[] = [
  "succeeded",
  "failed",
  "needs_input",
  "blocked",
  "cancelled",
  "timed_out",
  "crashed",
];

/** POST /v1/runs */
export interface CreateRunRequest {
  /** "node:harness", e.g. "atticpc:claude". */
  to: string;
  prompt: string;
  /** The sender's own id for this dispatch (8-64 letters, digits, dashes): sent again, it answers with the run it already started. */
  request_id?: string;
  /** When the same prompt from this node is already queued or running on the same target with the same settings, answer with that run (`joined`) instead of starting another. */
  join_active?: boolean;
  /** Up to 5 lowercase labels; "test" keeps a run out of `hub report`. */
  tags?: string[];
  /** A person (not an agent) dispatched it: a question it ends with is for the owner (question_for). */
  by_person?: boolean;
  /** A model: skips the model gate. */
  model?: string;
  /** A model tier ("top" | "worker"): skips the model gate; the target maps it to its model. */
  tier?: ModelTier;
  /** Reasoning effort (claude: low..max; codex: low..ultra); default the target's default_effort, else "high". */
  effort?: string;
  profile?: RunProfile;
  repo?: string;
  title?: string;
  /** Lower than the target's own limit only. */
  timeout_minutes?: number;
  /** Wake an agent when the run finishes: "openclaw:<telegram topic id>", or "telegram:dm" (a note only). */
  notify?: string;
  /** Run on `to` even when its quota pool is limited (default: use the target's `fallback`). */
  no_fallback?: boolean;
  /** The routing decision this run follows (`hub d` without `--to`), so the log records what was chosen. */
  decision_id?: string;
  /** An explicitly selected destination when also passing a routing decision. */
  manual_target?: boolean;
  /** A directory on the target node to work on (instead of `repo`); see RunAccess. */
  path?: string;
  /** More directories the run may read (never write). */
  read_paths?: string[];
  /** The requester authorizes `path`/`read_paths` outside the node's path_roots for this task only. */
  authorize_paths?: boolean;
  /**
   * For a `repo` or a git `path`: the commit the run's worktree starts from: a ref, a sha, or "pr:<n>"
   * (default: the checkout's HEAD). With `repo`, a plain name is origin's branch of that name first.
   * On a read run it gives the run a worktree to read instead of `path` itself.
   */
  base?: string;
  /** Work in `path` itself instead of an isolated worktree (needed to edit a directory that isn't a git repo). */
  in_place?: boolean;
  /**
   * "auto" (default for Claude/Codex edit runs): the harness's reviewer answers what is not already
   * allowed. "allowlist" (default otherwise): only listed commands run unattended.
   * "ask": the run waits for the requester's answer (`hub runs approve`).
   */
  mode?: RunMode;
  /** Allow pushing and PR comments (git push, gh pr comment/edit). */
  publish?: boolean;
  /** More command patterns the run may use unattended, e.g. "schtasks /query*" (Claude runs). */
  allow_commands?: string[];
  /** Only run the preflight: resolve paths, check git state and permissions, start no model. */
  check?: boolean;
  /** Claude edit runs: skip the OS sandbox for this run (e.g. a build that needs npm, Expo and ~/.npm). */
  no_sandbox?: boolean;
  /** Sandboxed Claude edit runs: more domains the run may reach, on top of the node's sandbox_domains ("*.expo.dev" ok). */
  allow_hosts?: string[];
}

/**
 * What happens to an action that isn't allowed outright. "allowlist": refused. "auto": the harness's
 * own reviewer decides. "ask": the run waits and the requester decides (`hub runs approve`).
 */
export type RunMode = "allowlist" | "auto" | "ask";

/** An action a run in mode "ask" wants allowed. It waits while `decision` is null. */
export interface RunApproval {
  /** Unique within the run ("a1", "a2", ...). */
  id: string;
  /** The harness's tool: "Bash", "Edit", ..., or "command" (Codex). */
  tool: string;
  /** The command, or the file and change, as the harness gave it (bounded and redacted). */
  input: string;
  /** Why the model wants it, when the harness says. */
  reason: string | null;
  asked_at: number;
  /** Nobody answering by then counts as a refusal (the hub's clock). */
  expires_at: number;
  decision: "allow" | "deny" | null;
  /** The node that answered, or "hub" (a rule refused it, nobody answered in time, or the run moved on). */
  decided_by: string | null;
  decided_at: number | null;
  message: string | null;
  /** Who may answer: absent = the node that dispatched the run; "owner" = the owner, on their own channel (no agent can). */
  for?: "requester" | "owner";
}

/** POST /v1/runs/:id/approve: answer the action a run is waiting on. Only the node that dispatched the run may. */
export interface ApproveRunRequest {
  /** The approval being answered, so an answer never lands on a later question. */
  approval_id: string;
  decision: "allow" | "deny";
  /** Passed to the model with a refusal. */
  message?: string;
}

/** What a run was allowed to touch, as requested (stored with the run; a reply keeps it and may add mode "auto", commands and hosts). */
export interface RunAccess {
  path: string | null;
  read_paths: string[];
  authorize_paths: boolean;
  base: string | null;
  in_place: boolean;
  mode: RunMode;
  publish: boolean;
  allow_commands: string[];
  check: boolean;
  /** Absent on runs stored before it existed (= false). */
  no_sandbox?: boolean;
  /** More sandbox domains for this run; absent = none. */
  allow_hosts?: string[];
}

/** RunAccess plus this node's path policy from hub.yaml: what the node checks before running. */
export interface JobAccess extends RunAccess {
  path_roots: string[];
  protected_paths: string[];
  task_paths: boolean;
  /** Whether this node takes allow_hosts (absent from older servers = true). */
  task_hosts?: boolean;
  claude_sandbox: "auto" | "required" | "off";
  sandbox_domains: string[];
  /** hub.yaml repos on this node whose policy also binds --path runs (absent from older servers). */
  repo_rules?: { name: string; path: string; policy: "forbidden" | "readonly" }[];
  /** Mode "ask": how long the run waits for an answer before the action is refused (rules.approvals.timeout_minutes). */
  approval_timeout_seconds?: number;
}

export type PreflightCode =
  | "path_missing"
  | "path_not_dir"
  | "path_protected"
  | "path_outside_roots"
  | "task_paths_disabled"
  | "task_hosts_disabled"
  | "not_git"
  | "base_unresolved"
  | "worktree_failed"
  | "harness_missing"
  | "sandbox_unavailable"
  | "codex_rules"
  | "antigravity_policy"
  | "mode_unsupported"
  | "profile_unsupported";

export interface GitState {
  top: string;
  /** The repository's shared .git dir (a worktree's commits land there). */
  common_dir: string;
  branch: string | null;
  head: string;
  upstream: string | null;
  /** Commits on HEAD not on its upstream (unpublished), and the reverse. */
  ahead: number | null;
  behind: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
}

/** What the node found and set up before starting the model; the run's access, as enforced. */
export interface Preflight {
  ok: boolean;
  problems: { code: PreflightCode; message: string }[];
  /** scratch: empty dir · worktree: new git worktree · in_place: edits the directory itself · read_in_place: reads it. */
  strategy: "scratch" | "worktree" | "in_place" | "read_in_place";
  cwd: string | null;
  branch: string | null;
  target: { path: string; real_path: string; kind: "git" | "dir"; root: string | null; task_authorized: boolean } | null;
  git: GitState | null;
  base: { spec: string; commit: string; head_ahead: number | null; head_behind: number | null } | null;
  harness: { name: string; model: string | null; profile: RunProfile; mode: RunMode };
  /**
   * os_enforced: an OS sandbox limits writes to `access.write` · policy_only: the harness's
   * permission rules do (a command it runs can still write elsewhere) · read_only_os: an OS sandbox
   * forbids all writes.
   */
  isolation: { writes: "os_enforced" | "policy_only" | "read_only_os"; detail: string };
  access: { write: string[]; read: string[]; protected: string[]; network: string; commands: string[] };
}

/** What an edit run left in its git folder, as its node read it when the run ended (nothing is fetched for it). */
export interface RunChanges {
  /** It edited the folder itself, so what isn't committed there may be someone else's. */
  in_place: boolean;
  /** Commits it added; null: couldn't be counted. */
  commits: number | null;
  /** Whether a remote has them, as far as this checkout knows; null when there are none. */
  pushed: boolean | null;
  branch: string | null;
  /** Files and folders changed or new, and not committed; null: couldn't be read. */
  uncommitted: number | null;
  /** In place: how many of those were there before it started. */
  uncommitted_before: number | null;
  /** What it started from (a thread's first run only): the branch or --base, and how far that was behind origin's default branch. */
  from: { ref: string; commit: string; behind: number | null; behind_ref: string | null } | null;
}

/** An action the harness refused during the run (approval policy, permission rule or sandbox). */
export interface RunDenial {
  tool: string;
  input: string;
  message: string;
}

/** What a run's tool calls came to, from the harness's own event stream (its bookkeeping calls, like a to-do list, left out). */
export interface RunWork {
  /** Really ran, whatever came of it: a test that fails has run. */
  ran: number;
  /** Refused (permission rules, approval policy). */
  refused: number;
  /** Couldn't start or be applied. */
  failed: number;
  /** The harness said at the start that it had no way to run commands. */
  no_commands?: boolean;
  /** Why the first one that didn't run didn't, in one line. */
  problem?: string | null;
}

/** `hub route` / `hub d` without `--to`: where should this task run? */
export interface RouteRequest {
  prompt: string;
  repo?: string;
  profile?: RunProfile;
  /** `hub d --tier`: quota is checked against that tier's first model. */
  tier?: ModelTier;
  /** true = a dry run (`hub route`): logged, but never followed by a run. */
  explain?: boolean;
}

export interface RouteOption {
  target: string;
  /** The classifier's probability for it. */
  p: number;
  node_online: boolean;
  pool_state: QuotaState;
}

export interface RouteDecision {
  /** "d" + 6 chars; pass it back as `decision_id` when creating the run. */
  id: string;
  /** e.g. "jev:typesafe/jev-1.13". */
  classifier: string;
  /** run: confident enough to go to `target`; ask: someone has to choose. */
  action: "run" | "ask";
  /** The classifier's pick (can be "owner"); null when it failed or never ran. */
  target: string | null;
  confidence: number | null;
  /** Probability of "needs the owner". */
  p_owner: number | null;
  /** The agent targets it was offered, highest probability first. */
  ranked: RouteOption[];
  /** Targets it wasn't offered, and why (not allowed, no description, repo not there, pool limited...). */
  excluded: { target: string; reason: string }[];
  /** One line: why it runs, or why it asks. */
  reason: string;
  /** Set when the task matched a `router.confirm_always` rule. */
  confirm_rule: string | null;
  auto_run_at: number;
  latency_ms: number | null;
  cost: number | null;
  error: string | null;
  /** Dry runs (`hub route`) only: what the model gate would pick. */
  model_gate?: ModelGateDecision;
}

export type ModelTier = "top" | "worker";

/**
 * The model gate: whenever a run names no model, a second classifier call
 * picks the tier ("top" unless it's sure the task is simple); the target maps
 * the tier to its model. Logged in `model_decisions`.
 */
export interface ModelGateDecision {
  /** "m" + 6 chars. */
  id: string;
  classifier: string;
  tier: ModelTier;
  confidence: number | null;
  /** The classifier's probability for "worker". */
  p_worker: number | null;
  /** One line: why this tier. */
  reason: string;
  latency_ms: number | null;
  cost: number | null;
  error: string | null;
}

/** POST /v1/runs/:id/reply: continue a finished run's session (same target, profile, repo and workdir). */
export interface ReplyRunRequest {
  prompt: string;
  /** A person (not an agent) sent the reply; omitted: the thread keeps its parent's. */
  by_person?: boolean;
  /** Defaults to the parent's model. */
  model?: string;
  /** Defaults to the parent's effort. */
  effort?: string;
  title?: string;
  timeout_minutes?: number;
  notify?: string;
  /** From this turn on: "auto", the harness's reviewer answers what would be refused (edit runs); "ask", the requester does. */
  mode?: "auto" | "ask";
  /** More command patterns, on top of the thread's (Claude runs). */
  allow_commands?: string[];
  /** More sandbox domains, on top of the thread's (sandboxed Claude edit runs). */
  allow_hosts?: string[];
}

export interface RunSummary {
  id: string;
  requester: string;
  target_node: string;
  harness: Harness;
  model: string | null;
  /** The exact model that ran, once the node reported it (e.g. "sol" ran as "gpt-6.1-sol"). */
  model_resolved: string | null;
  /** The model tier the model came from (null: named by hand, or the target has no tiers). */
  tier: ModelTier | null;
  /** Reasoning effort passed to the harness (null: its own default). */
  effort: string | null;
  profile: RunProfile;
  repo: string | null;
  title: string;
  state: RunState;
  /** A running run whose node stopped renewing its lease (asleep, offline, agent stopped). */
  stale: boolean;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  activity: string | null;
  error: string | null;
  /** Indexed session of the run, once known ("node:harness:native_id"). */
  session_id: string | null;
  /** The run this one replied to (`hub runs reply`), if any. */
  parent_id: string | null;
  /** Who gets woken when it finishes ("openclaw:<topic>"), if anyone. */
  notify: string | null;
  /** The quota pool the run draws on (e.g. "codex"). */
  pool: string | null;
  /** Labels from `hub d --tag` ("test" runs are left out of `hub report`); replies keep their thread's. */
  tags: string[];
  /** This run replaced one that hit its rate limit. */
  rerouted_from: string | null;
  /** This run hit its rate limit and was re-queued as that run. */
  rerouted_to: string | null;
  /** The run is stopped at an action that needs an answer (`hub runs approve`). Absent from older servers. */
  awaiting_approval?: boolean;
  /**
   * needs_input/blocked: who should answer. "requester" (the dispatching agent) by default; "owner" when a
   * person dispatched it or it wakes the owner (notify "telegram:dm"). Null for other states. Absent from older servers.
   */
  question_for?: "requester" | "owner" | null;
  /** needs_input/blocked that is no longer open: when, how and by which run. Absent from older servers. */
  resolved_at?: number | null;
  /** "answered" (a reply in its thread succeeded), "replied" (a reply was sent; its own end is what's open now), "redispatched" (the same prompt on the same target succeeded later) or "expired". */
  resolution?: "answered" | "replied" | "redispatched" | "expired" | null;
  resolved_by?: string | null;
}

export interface RunDetail extends RunSummary {
  prompt: string;
  claimed_at: number | null;
  cancel_requested_at: number | null;
  timeout_seconds: number;
  cwd: string | null;
  branch: string | null;
  session_native_id: string | null;
  exit_code: number | null;
  error_kind: string | null;
  final_text: string | null;
  /** needs_input: what the run is asking. blocked: what is missing. */
  question: string | null;
  usage: Record<string, number> | null;
  /** The target's `note` from hub.yaml, e.g. a sandbox caveat. */
  note: string | null;
  /** Runs that replied to this one, oldest first. */
  replies: string[];
  /** pending (until the run ends and the wake-up is sent) · claimed · done · failed. */
  notify_state: string | null;
  notify_error: string | null;
  /** Why the run went where it did, or a warning at creation (its target was offline or down, a near-limit pool, the same prompt already running). */
  route_note: string | null;
  /** Only in the answer to a dispatch with `join_active`: this run was already there, and no new one was started. */
  joined?: boolean;
  /** How the model was chosen, e.g. "model gate: worker (jev 84%)", "named", "tier top (--tier)". */
  model_note: string | null;
  /** The requested path/mode settings (null: a plain run in a scratch dir). */
  access: RunAccess | null;
  /** What the node resolved and enforced before starting the model. */
  preflight: Preflight | null;
  /** How busy the machine was when the run started, this run included (null: not started, or older). */
  load?: MachineLoad | null;
  /** Actions the harness refused during the run. */
  denials: RunDenial[];
  /** What an edit run in a git folder committed and left uncommitted. Null: not such a run, still going, or its node didn't say. */
  changes?: RunChanges | null;
  /** What its tool calls came to. Null: still going, a harness that doesn't say (OpenClaw), or an older node. */
  work?: RunWork | null;
  /** It counts as succeeded, but its message should be read before that is relied on: why. Absent from older servers. */
  caution?: string | null;
  /** Mode "ask": the action the run is waiting on, or the last one it asked about. Absent from older servers. */
  approval?: RunApproval | null;
  /** Mode "ask": the answered ones before it, oldest first. */
  approvals?: RunApproval[];
  /** The dropped run this one starts again (hub runs relaunch). */
  relaunch_of?: string | null;
  /** GET /v1/runs/:id: set when the run was dropped for waiting too long. */
  dropped?: DroppedRun | null;
}

export interface RunListResponse {
  runs: RunSummary[];
  /** Dropped runs waiting for the owner (hub runs dropped). Absent from older servers. */
  dropped_waiting?: number;
}

/** A run its machine didn't start in time (rules.queue_expiry_hours), kept until a person starts it again or dismisses it. */
export interface DroppedRun {
  id: string;
  title: string;
  /** "node:harness" */
  target: string;
  requester: string;
  created_at: number;
  dropped_at: number;
  reason: string;
  /** When the owner was told on Telegram; null: not yet, or no channel. */
  notified_at: number | null;
  resolution: "relaunched" | "dismissed" | null;
  resolved_at: number | null;
  /** The node it was settled from. */
  resolved_by: string | null;
  relaunch_id: string | null;
  /** Another run with the same prompt, sent since, if there is one: the work may be done already. */
  sent_again: string | null;
  /** For a reply: a later turn its thread has had since, if any: the message may be out of date. */
  thread_went_on: string | null;
}

/** GET /v1/runs/dropped[?all=1] */
export interface DroppedRunsResponse {
  dropped: DroppedRun[];
}

/** POST /v1/runs/:id/relaunch; /dismiss takes only `by_person`. Both are refused without it. */
export interface RelaunchRunRequest {
  by_person: boolean;
  /** "node:harness"; default: where it was going. */
  to?: string;
  /** The folder to work in, when the one it named isn't on that machine. */
  path?: string;
}

/** What a node's agent needs to execute a claimed run. */
export interface JobSpec {
  id: string;
  requester: string;
  harness: Harness;
  model: string | null;
  /** Reasoning effort (absent from servers before the model gate: the harness default). */
  effort?: string | null;
  profile: RunProfile;
  title: string;
  prompt: string;
  timeout_seconds: number;
  repo: string | null;
  /** The repo's path on this node, and its policy (only when `repo` is set). */
  repo_path: string | null;
  repo_policy: "worktree" | "readonly" | null;
  created_at: number;
  /** Set for a reply: continue this session in the thread's existing workdir. */
  resume?: JobResume | null;
  /** Path, mode and permission settings (servers older than `--path` never send it). */
  access?: JobAccess | null;
}

export interface JobResume {
  /** The harness's own id: claude session uuid, codex thread id, or the OpenClaw helper reference. */
  native_id: string;
  /** The run whose workdir the thread uses (the first run of the thread). */
  workdir_id: string;
}

/** GET /v1/jobs/claim */
export interface ClaimResponse {
  job: JobSpec | null;
  /** Deterministic skill job, sent only to agents advertising skills=1. */
  skill_operation?: import("./skill-ops.ts").SkillOperationSpec | null;
  /** A raw transcript this node should send back (servers before raw fetch never set it). */
  fetch?: FetchSpec | null;
  /** A finished run's wake-up this node delivers (it has the OpenClaw gateway). */
  notify?: NotifySpec | null;
}

/** A wake-up for the agent that asked for a run: sent into its OpenClaw Telegram topic. */
export interface NotifySpec {
  run_id: string;
  kind: "openclaw";
  /** The Telegram topic id, or "dm" for a note to the bot DM ("telegram:dm"). */
  topic: string;
  state: TerminalRunState;
  /** "node:harness" the run went to. */
  target: string;
  title: string;
  requester: string;
  /** The start of the final text (redacted), the question, or the error. */
  excerpt: string | null;
  question: string | null;
  error: string | null;
  session_id: string | null;
  /** The run the agent dispatched, when that one hit its rate limit and this one replaced it. */
  rerouted_from?: string | null;
  /** A weekly review's three-line summary (runs tagged "review"): posted as it is, in the DM or the topic's note. */
  summary?: string | null;
  /** The weekly review only: the unfinished work, ready to post under the note. Never given to an agent. */
  unfinished?: string | null;
  /** What an edit run left in its git folder, in words. */
  changes?: string | null;
  /** What its tool calls came to, in words. */
  work?: string | null;
  /** Why a succeeded run's message should be read before that is relied on. */
  caution?: string | null;
}

/** What `hub unfinished` lists: work that stopped before it was done. Hub only shows it; nothing acts on it. */
export type UnfinishedKind = "question" | "blocked" | "uncommitted" | "pull_request";

export interface UnfinishedItem {
  kind: UnfinishedKind;
  /** The run (a thread's first one for uncommitted), or "owner/repo#number". */
  id: string;
  title: string;
  /** "node:harness"; null for a pull request. */
  target: string | null;
  repo: string | null;
  /** The question is for the owner, not for the agent that sent the job. */
  for_owner: boolean;
  /** Since when it has been like this. */
  since: number;
  /** It wasn't there yet when the last weekly message went out. */
  is_new: boolean;
  /** The question, what is missing, or what isn't committed. */
  detail: string | null;
  /** When its folder was last looked at (uncommitted only). */
  checked_at?: number | null;
  url?: string;
  draft?: boolean;
}

/** GET /v1/unfinished */
export interface UnfinishedResponse {
  now: number;
  /** Items newer than this are new: the last weekly message, or 7 days ago when there was none. */
  new_since: number;
  /** Most urgent kind first, newest first within a kind. */
  items: UnfinishedItem[];
  /** Questions nobody answered in time (rules.question_expiry_days) since `new_since`: no longer listed. */
  expired: number;
  /** Jobs dropped for waiting too long, waiting for the owner (hub runs dropped). */
  dropped: number;
  /** Run folders nobody could say this about: not looked at yet (error null), or unreadable. */
  unchecked_folders: { id: string; node: string; error: string | null }[];
  pull_requests: {
    /** hub.yaml has `github:`. */
    configured: boolean;
    checked_at: number | null;
    error: string | null;
    /** Open ones that no cloud agent opened: counted, not listed. */
    others: number;
  };
  /** What the weekly Telegram message says about all this. */
  message: string;
}

/** GET /v1/work/folders: this node's run folders whose uncommitted edits the hub wants looked at. */
export interface WorkFoldersResponse {
  /** `common_dir`: the repository's shared .git dir, as the node itself reported it before the run. */
  folders: { id: string; common_dir: string }[];
}

/** POST /v1/work/folders */
export interface WorkFoldersReport {
  folders: { id: string; uncommitted: number | null; error?: string }[];
}

/** POST /v1/runs/:id/notified */
export interface RunNotifiedRequest {
  ok: boolean;
  error?: string;
}

/** GET /v1/jobs/claim: a session transcript the owning node reads and returns. */
export interface FetchSpec {
  id: string;
  session_id: string;
  harness: Harness;
  native_id: string;
  /** Where the node's ingester read it: a JSONL path, or `<openclaw db>#<session key>`. */
  raw_ref: string;
}

/** POST /v1/fetches/:id/finish */
export interface RawFetchFinishRequest {
  content?: string;
  /** Size of the original before any truncation. */
  bytes?: number;
  truncated?: boolean;
  error?: string;
}

/** POST /v1/sessions/:id/raw, GET /v1/fetches/:id */
export interface RawFetchResponse {
  id: string;
  session_id: string;
  node: string;
  state: "queued" | "claimed" | "done" | "failed";
  created_at: number;
  finished_at: number | null;
  bytes: number | null;
  truncated: boolean;
  error: string | null;
  content?: string;
}

/** POST /v1/runs/:id/start */
export interface RunStartRequest {
  cwd?: string;
  branch?: string;
  session_native_id?: string;
  preflight?: Preflight;
}

/** POST /v1/runs/:id/progress */
export interface RunProgressRequest {
  activity?: string;
  session_native_id?: string;
  /** What the harness itself calls the run, when that isn't the session id (the OpenClaw helper reference). */
  harness_ref?: string;
  /**
   * Mode "ask": the action the run is waiting on, sent with every report until the reply carries its
   * answer; null once the run has moved on. The hub keeps the clock: it refuses what nobody answered.
   */
  approval?: (Pick<RunApproval, "id" | "tool" | "input"> & { reason?: string | null }) | null;
  /** With `approval: null`: the question the node stopped waiting on without hearing the hub's answer, so it was refused there. */
  approval_gave_up?: string;
}

/** POST /v1/runs/:id/finish */
export interface RunFinishRequest {
  state: TerminalRunState;
  exit_code?: number | null;
  final_text?: string;
  error?: string;
  error_kind?: string;
  question?: string;
  session_native_id?: string;
  /** The exact model that ran (a Codex family alias resolved on the node, or what Claude reported). */
  model_resolved?: string;
  harness_ref?: string;
  usage?: Record<string, number>;
  cwd?: string;
  branch?: string;
  /** The last usage-limit reading the harness streamed during the run (claude). */
  rate_limit?: RunRateLimitWire;
  /** A preflight that stopped the run (or a --check run's result). */
  preflight?: Preflight;
  denials?: RunDenial[];
  /** An edit run in a git folder: what it left there. */
  changes?: RunChanges;
  work?: RunWork;
}

export interface RunRateLimitWire {
  /** The harness's own word: claude "allowed" · "allowed_warning" · "rejected". */
  status: string;
  /** Epoch ms when the limit that applies resets. */
  resets_at?: number;
  windows?: QuotaWindowWire[];
}

export type QuotaState = "ok" | "near" | "limited";

export interface QuotaPoolStatus {
  pool: string;
  state: QuotaState;
  /** limited: epoch ms when it is expected to clear (null = unknown). */
  until: number | null;
  /** Why it is limited: a run that hit the limit, a manual `hub quota set`, or a full window. */
  reason: string | null;
  windows: (QuotaWindowWire & { observed_at: number; source: string })[];
  /** Targets drawing on this pool. */
  targets: string[];
}

export interface QuotaResponse {
  pools: QuotaPoolStatus[];
  near_pct: number;
}

/** `hub quota set|clear <pool>`. */
export interface QuotaSetRequest {
  state: "limited" | "ok";
  /** limited: epoch ms; default one hour from now. */
  until?: number;
  reason?: string;
}

/** How busy a computer is. Hub's jobs come from its own records, the rest from the machine's last reading (null: none under 15 s old). */
export interface MachineLoad {
  /** The computer (nodes.<node>.physical_host, else the node). */
  host: string;
  hub_jobs: number;
  /** rules.host_run_capacity; null: no cap. */
  slots: number | null;
  /** Agent sessions at work that aren't Hub's. */
  other_sessions: number | null;
  cpu: number | null;
  memory_gib: number | null;
  memory_use: number | null;
  free_memory_gib: number | null;
  free_disk_gib: number | null;
  /** The system disk has under 10 GiB or 10% left, whichever is less. */
  disk_low: boolean | null;
}

export interface TargetInfo {
  target: string;
  enabled: boolean;
  node_online: boolean;
  default_model: string | null;
  /** When set, the only models it accepts. */
  models: string[] | null;
  /** The model gate's choices (null: no gate; default_model or the harness default). */
  tiers: { top: string[]; worker: string[] | null; worker_effort?: string } | null;
  /** Effort for runs that name none (null: the harness's own default). */
  default_effort: string | null;
  max_profile: RunProfile;
  timeout_minutes: number;
  /** The most --timeout may ask for. */
  max_timeout_minutes: number;
  note: string | null;
  pool: string;
  pool_state: QuotaState;
  pool_until: number | null;
  fallback: string[];
  /** The asking node may dispatch here (rules.dispatch_matrix). */
  allowed: boolean;
  /** Its computer now (absent from older servers). */
  load?: MachineLoad;
}

export interface TargetsResponse {
  targets: TargetInfo[];
  /** The Claude or Codex target with the most room now, for work that fits any of them; null: none can take a job. */
  suggested?: { target: string; reason: string } | null;
  /** hub.yaml repos for `--repo`, and the nodes that have them (absent: none, or an older server). */
  repos?: { name: string; policy: "worktree" | "readonly" | "forbidden"; nodes: string[] }[];
  services?: {target:string; kind:"service"}[];
}

/** POST /v1/notes: something about the hub worth fixing, as it happened (`hub note`). */
export interface Note {
  id: string;
  created_at: number;
  node: string;
  run_id: string | null;
  text: string;
}

/** A run worth a look in a usage report: it didn't end well, asked a question, or its wake-up failed. */
export interface ReportRun {
  id: string;
  target: string;
  requester: string;
  state: RunState;
  title: string;
  created_at: number;
  /** Why it's listed, e.g. "crashed", "needs_input", "notify failed". */
  why: string;
  error_kind: string | null;
  /** The error, the run's question, or the notify error (shortened). */
  detail: string | null;
  tags: string[];
}

export interface LookupStats {
  count: number;
  empty: number;
  failed: number;
  uncited: number;
  median_ms: number | null;
  p90_ms: number | null;
}

/** GET /v1/report: how the hub was used over a window, for `hub report` and the weekly review. */
export interface UsageReport {
  since: number;
  until: number;
  include_tests: boolean;
  runs: {
    total: number;
    /** Runs tagged "test" (smoke tests, experiments) or "review" (the weekly review's own) left out; 0 with include_tests. */
    left_out: number;
    by_state: Record<string, number>;
    by_target: {
      target: string;
      runs: number;
      succeeded: number;
      /** failed, crashed or timed out. */
      failed: number;
      /** Queued to started, in seconds. */
      wait_median_s: number | null;
      run_median_s: number | null;
      run_p90_s: number | null;
    }[];
    by_requester: Record<string, number>;
    /** Replies (`hub runs reply`) and how many threads got one. */
    replies: number;
    threads_replied: number;
    errors: { kind: string; count: number; examples: { run_id: string; error: string }[] }[];
    /** Runs re-queued from another (rate limit, missing model), with why. */
    reroutes: { run_id: string; from: string; note: string | null }[];
    notify: { sent: number; failed: number };
    /** Worst first; at most 40. */
    problems: ReportRun[];
    /** How many of each kind the list above leaves out. Absent from older servers. */
    problems_left_out?: Record<string, number>;
    /** needs_input/blocked runs in the window, and how many are still open (not answered, redispatched or expired). Absent from older servers. */
    questions?: { needs_input: number; blocked: number; open: number; resolved: number; expired: number };
    /**
     * Succeeded runs whose short final message reads like a blocker ("blocked", "unable to", "denied",
     * "nothing done"): likely did nothing. Counted only; their state is unchanged.
     */
    hollow_successes?: { count: number; examples: { run_id: string; text: string }[] };
  };
  routing: {
    /** `hub d` without --to. */
    decisions: number;
    /** `hub route` dry runs. */
    dry_runs: number;
    /** The classifier ran it on its own (or was asked and its pick was taken). */
    followed: number;
    /** Someone picked a different target than the classifier's. */
    overridden: number;
    /** Asked, and no run came of it. */
    dropped: number;
    errors: { decision_id: string; error: string }[];
    latency_median_ms: number | null;
    cost: number;
    /** Overrides and followed picks whose run then failed: the labelled cases a router test set needs. */
    cases: {
      decision_id: string;
      task: string;
      picked: string | null;
      confidence: number | null;
      action: string;
      chosen: string | null;
      run_id: string | null;
      run_state: string | null;
    }[];
  };
  model_gate: {
    decisions: number;
    top: number;
    worker: number;
    errors: number;
    /** Runs the gate sent to the worker tier that then failed. */
    worker_failed: string[];
  };
  lookups: {
    /** empty: a search with no results, an ask with no matches. uncited: an ask whose answer cited nothing. */
    search: LookupStats;
    ask: LookupStats;
    /** The latest searches and asks that found nothing, newest first (at most 15). */
    empty_queries: { ts: number; kind: string; node: string; query: string }[];
  };
  notes: Note[];
}

/** Lifecycle of a dispatched turn, not proof that the broader task is done. */
export interface WorkLifecycle {
  state: RunState | "unknown";
  last_reported_state: RunState | null;
  provenance: "hub_run" | "unverified";
  run_id: string | null;
  observed_at: number | null;
  lease_until: number | null;
  stale: boolean;
  awaiting_approval: boolean;
}
export interface WorkFreshness {
  node_last_seen_at: number | null;
  node_online: boolean;
  node_revoked: boolean;
  source_state: SourceState | null;
  source_last_ingest_at: number | null;
  discovery_observed_at: number | null;
}
export interface SessionInventoryEntry {
  session_id: string;
  node: string;
  harness: Harness;
  native_id: string;
  kind: SessionKind;
  title: string | null;
  cwd: string | null;
  repo: string | null;
  last_event_at: number | null;
  last_discovered_at: number | null;
  last_ingested_at: number | null;
  events_count: number;
  lifecycle: WorkLifecycle;
  freshness: WorkFreshness;
  history: { session_id: string; path: string };
}
export interface InventoryCoverage {
  node: string;
  harness: Harness;
  scope: string;
  state: "indexed_only" | "partial" | "complete";
  observed_at: number | null;
  stale: boolean;
  progress: DiscoveryProgress | null;
  source_state: SourceState | null;
  last_ingest_at: number | null;
}
export interface SessionInventoryResponse {
  now: number;
  sessions: SessionInventoryEntry[];
  next_cursor: string | null;
  /** Counts across this filtered traversal's insertion high-water, not just its page. */
  groups: { node: string; sessions: number }[];
  coverage: InventoryCoverage[];
}
export type WorkReference =
  | { session_id: string; run_id?: never }
  | { run_id: string; session_id?: never };
export interface WorkStatus {
  reference: WorkReference;
  found: boolean;
  node: string | null;
  session_id: string | null;
  lifecycle: WorkLifecycle;
  session: SessionInventoryEntry | null;
  freshness: WorkFreshness;
  change_token: string;
}
export interface WorkStatusRequest {
  refs: WorkReference[];
}
export interface WorkStatusResponse {
  now: number;
  statuses: WorkStatus[];
}
