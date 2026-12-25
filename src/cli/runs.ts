import { parseArgs } from "node:util";
import {
  TERMINAL_RUN_STATES,
  type ApproveRunRequest,
  type ReplyRunRequest,
  type RunDetail,
  type RunListResponse,
  type RunState,
  type RunLogResponse,
  type RunSummary,
  type SessionEventOut,
  type TerminalRunState,
} from "../shared/api.ts";
import { changesText } from "../shared/changes.ts";
import { workText } from "../shared/work.ts";
import { SHOW_MAX_CONTEXT } from "../shared/limits.ts";
import { api, HubClientError } from "../shared/client.ts";
import { readStdinText } from "../shared/stdin.ts";
import { cleanCmd } from "./clean.ts";
import { dispatchedByPerson } from "./delegate.ts";
import { dismissCmd, droppedCmd, formatDroppedDetail, relaunchCmd } from "./dropped.ts";
import { formatLocalTime } from "./search.ts";
import { SEND_TIMEOUT_MS } from "./send.ts";

const USAGE = `usage: hub runs [list] [--all | --state <state|open>] [--node <name>] [--limit N] [--json]
       hub runs show <id> [--json]
       hub runs log <id> [--tail N] [--full] [--json]
       hub runs wait <id> [--timeout <minutes>] [--json]
       hub runs cancel <id> [--json]
       hub runs approve <id> <question> [--deny] [--message "<why>"] [--wait] [--json]
       hub runs reply <id> ["<message>" | -] [--model <m>] [--effort <level>] [--title <t>] [--timeout <minutes>] [--notify openclaw:<topic>|telegram:dm]
                      [--allow-command "<pattern>"]... [--auto | --ask] [--allow-host <domain>]... [--wait] [--json]
       hub runs dropped [--all] [--json]
       hub runs relaunch <id> [--to <node>[:<harness>]] [--path <folder>] [--yes] [--json]
       hub runs dismiss <id>... [--json]
       hub runs clean [--older-than <age> | --delete <plan> | --history] [--json]`;

const LIST_USAGE = "usage: hub runs [list] [--all | --state <state|open>] [--node <name>] [--limit N] [--json]";
const SHOW_USAGE = "usage: hub runs show <id> [--json]";
const LOG_USAGE =
  "usage: hub runs log <id> [--tail N] [--full] [--json]\n" +
  "  what the run did: its last N steps (default 30) from the indexed session, tool calls and results included";
const WAIT_USAGE =
  "usage: hub runs wait <id> [--timeout <minutes>] [--json]\n" +
  "  waits until the run ends, or (exit 5) until it stops at an action that needs an answer: hub runs approve\n" +
  "  --timeout ran out and the run is still going: exit 6 (nothing is cancelled; wait again)";
const CANCEL_USAGE = "usage: hub runs cancel <id> [--json]";
const APPROVE_USAGE =
  'usage: hub runs approve <id> <question> [--deny] [--message "<why>"] [--wait] [--json]\n' +
  "  answers the action a run in ask mode is waiting on: allow it (default) or refuse it with --deny.\n" +
  "  <question> is the id shown with it (a1, a2, ...): an answer is for the question you read, and is\n" +
  "  refused if the run has moved on to another one.\n" +
  "  Only the machine that dispatched the run can answer. Nobody answering in time counts as a refusal.\n" +
  "  --message   with --deny: the reason, which the run is told\n" +
  "  --wait      then wait for the run again (to its end, or exit 5 at its next question)";
const REPLY_USAGE =
  'usage: hub runs reply <id> ["<message>" | -] [--model <m>] [--effort <level>] [--title <t>] [--timeout <minutes>] [--notify openclaw:<topic>|telegram:dm]\n' +
  '                      [--allow-command "<pattern>"]... [--auto | --ask] [--allow-host <domain>]... [--wait] [--json]\n' +
  "  continues the run's session (same machine, harness, profile and folder) with a new message\n" +
  "  the reply keeps the run's access and can add to it, so a refused step doesn't mean starting over:\n" +
  '  --allow-command <p> one more command pattern that runs unattended, e.g. "systemctl --user status hub-agent" (claude)\n' +
  "  --auto              edit runs: from now on the harness's reviewer answers what would be refused\n" +
  "                      (Claude's auto mode; Codex's approval review, which can let a command out of its sandbox)\n" +
  "  --ask               from now on the run stops at such an action and you answer it: hub runs approve (claude; codex where the node allows it)\n" +
  "  --allow-host <d>    sandboxed Claude edit runs: one more domain the run may reach";

const RUN_ID_RE = /^r[a-z0-9]{6}$/;
const KNOWN_SUBCOMMANDS = new Set(["list", "show", "log", "wait", "cancel", "approve", "reply", "dropped", "relaunch", "dismiss", "clean"]);

/** exit code for `--wait`/`runs wait`: 0 succeeded, 3 needs_input or blocked, 1 otherwise. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Exit 5: the run is stopped at an action that needs an answer (`hub runs approve`). */
export const EXIT_AWAITING_APPROVAL = 5;
/** Exit 6: `runs wait --timeout` ran out with the run still going, so a loop can tell that from a run that failed (1). */
export const EXIT_STILL_GOING = 6;

export class StillGoingError extends Error {}

/** A question that is the owner's to answer (on Telegram) isn't one a caller can answer, so it stops no wait. */
function askedForCaller(run: { awaiting_approval?: boolean; approval?: { for?: string } | null }): boolean {
  return Boolean(run.awaiting_approval) && run.approval?.for !== "owner";
}

export function exitCodeFor(run: { state: RunState; awaiting_approval?: boolean; approval?: { for?: string } | null }): number {
  if (run.state === "succeeded") return 0;
  if (run.state === "needs_input" || run.state === "blocked") return 3;
  if (askedForCaller(run) && !TERMINAL_RUN_STATES.includes(run.state as TerminalRunState)) return EXIT_AWAITING_APPROVAL;
  return 1;
}

/** "45s" / "12m" / "3h" / "2d" — a compact time-since for list rows. */
export function formatAge(createdAt: number, now: number = Date.now()): string {
  const totalSeconds = Math.max(0, Math.floor((now - createdAt) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h`;
  const totalDays = Math.floor(totalHours / 24);
  return `${totalDays}d`;
}

/** "1m 12s" / "12s" — a compact duration for `runs show`. */
function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function printRunList(runs: RunSummary[], usingDefaultFilter: boolean): void {
  if (runs.length === 0) {
    console.log(usingDefaultFilter ? "no active runs" : "no runs");
    return;
  }
  for (const r of runs) {
    const state = r.stale
      ? `${r.state} (stale)`
      : r.awaiting_approval
        ? `${r.state} (needs approval)`
        : r.resolution
          ? `${r.state} (${r.resolution})`
          : r.question_for === "owner"
            ? `${r.state} (for owner)`
            : r.state;
    const model = r.model_resolved ?? r.model ?? "-";
    console.log(`${r.id}  ${state}  ${r.target_node}:${r.harness}  ${model}  ${formatAge(r.created_at)}  ${r.title}`);
    if (r.state === "running" && r.activity) {
      console.log(`    … ${r.activity}`);
    }
  }
}

/** `hub runs [list] [--all | --state <state>] [--node <name>] [--limit N] [--json]` */
async function listCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(LIST_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      all: { type: "boolean", default: false },
      state: { type: "string" },
      node: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length > 0) {
    console.error(LIST_USAGE);
    return 2;
  }
  const usingDefaultFilter = !values.all && values.state === undefined;
  const state = values.all ? "all" : (values.state ?? "active");
  const limit = values.limit !== undefined ? Number(values.limit) : 20;
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error(`invalid --limit: "${values.limit}"`);
    return 2;
  }

  const query = new URLSearchParams();
  query.set("state", state);
  if (values.node) query.set("node", values.node);
  query.set("limit", String(limit));

  try {
    const res = await api<RunListResponse>("GET", `/v1/runs?${query.toString()}`);
    if (values.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    printRunList(res.runs, usingDefaultFilter);
    if (usingDefaultFilter && res.dropped_waiting) console.log(`${res.dropped_waiting} dropped, waiting for your decision: hub runs dropped`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** Why a run was re-queued as another: its model was unavailable, or it hit its rate limit. */
function requeueReason(run: { error_kind?: string | null; model?: string | null }): string {
  return run.error_kind === "model" ? `its model${run.model ? ` ${run.model}` : ""} was unavailable` : "hit its rate limit";
}

/** The human view of a run, shared by `runs show`, `runs wait`, and `hub d --wait`. */
export function formatRunDetail(run: RunDetail): string[] {
  const lines: string[] = [];
  const staleSuffix = run.stale ? " (stale: its node stopped reporting)" : "";
  const waiting = run.awaiting_approval && run.approval ? run.approval : null;
  lines.push(`run ${run.id} · ${run.state}${waiting ? " · needs approval" : ""}${staleSuffix}`);
  const effort = run.effort ? ` · effort ${run.effort}` : "";
  const tier = run.tier ? ` (${run.tier} tier)` : "";
  const ran = run.model_resolved && run.model_resolved !== run.model ? ` → ${run.model_resolved}` : "";
  lines.push(`  target:    ${run.target_node}:${run.harness} · ${run.model ?? "default model"}${ran}${tier}${effort} · ${run.profile}`);
  if (run.model_note) lines.push(`  model:     ${run.model_note}`);
  lines.push(`  requested: by ${run.requester} at ${formatLocalTime(run.created_at)}`);
  if (run.tags?.length) lines.push(`  tags:      ${run.tags.join(", ")}`);

  if (run.started_at !== null || run.finished_at !== null) {
    const parts: string[] = [];
    if (run.started_at !== null) parts.push(formatLocalTime(run.started_at));
    if (run.finished_at !== null) {
      parts.push(run.started_at !== null ? `→ ${formatLocalTime(run.finished_at)}` : formatLocalTime(run.finished_at));
      if (run.started_at !== null) parts.push(`(${formatDuration(run.finished_at - run.started_at)})`);
    }
    lines.push(`  started / finished: ${parts.join(" ")}`);
  }

  if (run.note) lines.push(`  note:      ${run.note}`);
  if (run.repo) lines.push(`  repo:      ${run.repo}`);
  if (run.cwd) lines.push(`  cwd:       ${run.cwd}`);
  if (run.branch) lines.push(`  branch:    ${run.branch}`);

  if (run.session_id) lines.push(`  session:   hub show ${run.session_id}`);
  else if (run.session_native_id) lines.push(`  native id: ${run.session_native_id}`);
  if (run.notify) lines.push(`  notify:    ${run.notify}${run.notify_state ? ` (${run.notify_state}${run.notify_error ? `: ${run.notify_error}` : ""})` : ""}`);
  if (run.parent_id) lines.push(`  reply to:  ${run.parent_id}`);
  if (run.route_note) lines.push(`  routing:   ${run.route_note}`);
  if (run.relaunch_of) lines.push(`  again:     ${run.relaunch_of}, which was dropped`);
  if (run.rerouted_from) lines.push(`  replaces:  ${run.rerouted_from}`);
  if (run.rerouted_to) lines.push(`  moved to:  ${run.rerouted_to} (${requeueReason(run)}; hub runs wait ${run.rerouted_to})`);
  if (run.replies?.length) lines.push(`  replies:   ${run.replies.join(", ")}`);

  const pf = run.preflight;
  if (pf && !run.access?.check && pf.ok) {
    const orig = pf.target && pf.strategy === "worktree" ? ` · original ${pf.target.real_path} untouched` : "";
    lines.push(`  access:    ${pf.strategy} · ${run.access?.mode ?? "allowlist"} · writes ${pf.isolation.writes}${orig}`);
    if (pf.base) lines.push(`  base:      ${pf.base.spec} = ${pf.base.commit.slice(0, 10)}`);
  }
  if (run.caution) lines.push(`  check:     ${run.caution}`);
  if (run.work) lines.push(`  did:       ${workText(run.work)}`);
  if (run.changes) lines.push(`  left:      ${changesText(run.changes)}`);
  // A thread continues from its latest turn.
  const continuable = TERMINAL_RUN_STATES.includes(run.state as TerminalRunState) && Boolean(run.session_native_id) && !run.replies?.length && !run.rerouted_to;
  if (run.denials?.length) {
    lines.push(`  refused:   ${run.denials.length} action${run.denials.length === 1 ? "" : "s"}`);
    for (const d of run.denials.slice(0, 10)) lines.push(`    - ${d.tool}${d.input ? ` ${d.input}` : ""}: ${d.message}`);
    if (continuable && run.harness === "claude") lines.push(`    allow one and go on: hub runs reply ${run.id} --allow-command "<command>" "..."`);
  }
  const answered = [...(run.approvals ?? []), ...(run.approval && !waiting ? [run.approval] : [])];
  if (answered.length) {
    lines.push(`  answered:  ${answered.length} approval${answered.length === 1 ? "" : "s"}`);
    for (const a of answered.slice(-10)) {
      const how = a.decision === "allow" ? "allowed" : "refused";
      lines.push(`    - ${how} by ${a.decided_by ?? "?"}: ${a.tool} ${oneLine(a.input, 200)}${a.message ? ` (${a.message})` : ""}`);
    }
  }
  if (run.error) lines.push(`  error:     ${run.error}${run.error_kind ? ` [${run.error_kind}]` : ""}`);
  lines.push(...formatDroppedDetail(run));
  if ((run.state === "needs_input" || run.state === "blocked") && run.question) {
    lines.push(`  ${run.state === "blocked" ? "missing: " : "question:"}  ${run.question}`);
    if (run.question_for) lines.push(`  for:       ${run.question_for === "owner" ? "the owner" : `the requester (${run.requester})`}`);
    if (run.resolution) {
      const by = run.resolved_by ? ` by ${run.resolved_by}` : "";
      lines.push(`  resolved:  ${run.resolution}${by}${run.resolved_at ? ` at ${formatLocalTime(run.resolved_at)}` : ""}`);
    }
  }
  if (waiting) {
    const forOwner = waiting.for === "owner";
    lines.push(
      forOwner
        ? `  waiting:   for the owner on Telegram (${waiting.id}, refused by itself at ${formatLocalTime(waiting.expires_at)}); no agent can answer it`
        : `  waiting:   may it run this? (${waiting.id}, refused by itself at ${formatLocalTime(waiting.expires_at)})`,
    );
    lines.push(`    ${waiting.tool}: ${waiting.input.split("\n").join("\n    ")}`);
    if (waiting.reason) lines.push(`    about: ${waiting.reason}`);
    if (!forOwner) lines.push(`  allow: hub runs approve ${run.id} ${waiting.id}    refuse: hub runs approve ${run.id} ${waiting.id} --deny`);
  }

  if (run.usage) {
    const bits: string[] = [];
    if (typeof run.usage.input_tokens === "number") bits.push(`in ${run.usage.input_tokens}`);
    if (typeof run.usage.output_tokens === "number") bits.push(`out ${run.usage.output_tokens}`);
    if (typeof run.usage.cost_usd === "number") bits.push(`$${run.usage.cost_usd.toFixed(4)}`);
    if (bits.length > 0) lines.push(`  usage:     ${bits.join(" · ")}`);
  }

  if (run.final_text) {
    lines.push("");
    lines.push(run.final_text);
  }
  if (continuable) {
    lines.push("");
    lines.push(`${run.state === "needs_input" ? "answer" : run.state === "blocked" ? "retry once fixed" : "continue"}: hub runs reply ${run.id} "..."`);
  }
  return lines;
}

/** `hub runs show <id> [--json]` */
async function showCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(SHOW_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: { json: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (!id || !RUN_ID_RE.test(id)) {
    console.error(id ? `invalid run id: "${id}"` : SHOW_USAGE);
    return 2;
  }
  try {
    const run = await api<RunDetail>("GET", `/v1/runs/${encodeURIComponent(id)}`);
    if (values.json) {
      console.log(JSON.stringify(run, null, 2));
      return 0;
    }
    for (const line of formatRunDetail(run)) console.log(line);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One step, compact: the tool and its command, the start of a result, the start of a message. */
export function formatStep(e: SessionEventOut): string[] {
  const d = new Date(e.ts);
  const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  const lines = e.text.split(/\r?\n/).filter((l) => l.trim());
  if (e.role === "tool_call") {
    let detail = lines.join(" ");
    try {
      const input = JSON.parse(e.text) as Record<string, unknown>;
      const main = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query;
      if (typeof main === "string") detail = main.replace(/\s+/g, " ");
    } catch {
      // The index keeps a tool call's first 512 characters, so a long one is cut-off JSON.
      const m = /^\{"(?:command|file_path|path|pattern|url|query)":"((?:[^"\\]|\\.)*)/.exec(e.text);
      if (m) detail = m[1]!.replace(/\\(["\\/])/g, "$1").replace(/\\[nt]/g, " ").replace(/\s+/g, " ");
    }
    return [`${time}  ${e.tool_name ?? "tool"}: ${clip(detail, 240)}`];
  }
  if (e.role === "tool_result") {
    const shown = lines.slice(0, 4).map((l) => `          ${clip(l, 200)}`);
    if (lines.length > 4) shown.push(`          … ${lines.length - 4} more lines`);
    return shown.length ? shown : ["          (no output)"];
  }
  const shown = lines.slice(0, e.role === "user" ? 1 : 3).map((l, i) => (i === 0 ? `${time}  ${e.role}: ${clip(l, 200)}` : `          ${clip(l, 200)}`));
  return shown.length ? shown : [`${time}  ${e.role}`];
}

async function logCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(LOG_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: { tail: { type: "string" }, full: { type: "boolean", default: false }, json: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (!id || !RUN_ID_RE.test(id)) {
    console.error(id ? `invalid run id: "${id}"` : LOG_USAGE);
    return 2;
  }
  const tail = values.tail === undefined ? 30 : Number(values.tail);
  if (!Number.isInteger(tail) || tail < 1 || tail > SHOW_MAX_CONTEXT) {
    console.error(`--tail must be 1-${SHOW_MAX_CONTEXT}`);
    return 2;
  }
  try {
    const log = await api<RunLogResponse>("GET", `/v1/runs/${encodeURIComponent(id)}/log?tail=${tail}`);
    if (values.json) {
      console.log(JSON.stringify(log, null, 2));
      return 0;
    }
    const running = !TERMINAL_RUN_STATES.includes(log.state as TerminalRunState);
    if (!log.session_id) {
      console.log(`run ${log.run_id} · ${log.state} · no session yet (it hasn't started one, or its node hasn't reported it)`);
      return 0;
    }
    console.log(`run ${log.run_id} · ${log.state} · session ${log.session_id}`);
    if (log.events.length === 0) {
      console.log("(no steps indexed yet: the node sends its transcript every few seconds)");
      return 0;
    }
    if (log.earlier > 0) console.log(`(${log.earlier} earlier steps; --tail ${SHOW_MAX_CONTEXT} for more, or hub show ${log.session_id})`);
    for (const e of log.events) {
      if (values.full) {
        console.log(`--- seq=${e.seq}  ${formatLocalTime(e.ts)}  ${e.tool_name ? `${e.role}:${e.tool_name}` : e.role} ---`);
        console.log(e.text, "\n");
      } else {
        for (const line of formatStep(e)) console.log(line);
      }
    }
    if (running) console.log("(still running; the newest steps reach the hub a few seconds late)");
    if (!values.full) console.log(`\nwhole steps: hub runs log ${log.run_id} --full · the session: hub show ${log.session_id}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/**
 * Long-polls a run to completion. Re-issues GET /v1/runs/<id>?wait=25 until a
 * terminal state or the overall `timeoutMinutes` elapses (then throws). A
 * transient network failure (HubClientError with no `status`) is retried
 * with backoff 2s -> 30s and given up on after 5 consecutive minutes of
 * failures; a HubClientError that has a `status` (the server answered) is
 * rethrown immediately.
 */
export async function waitForRun(
  id: string,
  opts: { timeoutMinutes?: number; onActivity?: (text: string) => void } = {},
): Promise<RunDetail> {
  let hops = 0;
  const deadline = opts.timeoutMinutes !== undefined ? Date.now() + opts.timeoutMinutes * 60_000 : undefined;
  let lastActivity: string | null = null;
  let failingSince: number | null = null;
  let backoffMs = 2000;

  for (;;) {
    let run: RunDetail;
    try {
      run = await api<RunDetail>("GET", `/v1/runs/${encodeURIComponent(id)}?wait=25&until=approval`, undefined, { timeoutMs: 40_000 });
    } catch (err) {
      if (err instanceof HubClientError && err.status !== undefined) throw err;
      const now = Date.now();
      if (failingSince === null) failingSince = now;
      if (now - failingSince > 5 * 60_000) throw err;
      await Bun.sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30_000);
      continue;
    }
    failingSince = null;
    backoffMs = 2000;

    if (run.activity !== lastActivity) {
      lastActivity = run.activity;
      if (run.activity) opts.onActivity?.(run.activity);
    }
    // A run that hit its rate limit (or whose model was unavailable) was re-queued: the answer comes from that one.
    if (TERMINAL_RUN_STATES.includes(run.state as TerminalRunState) && run.rerouted_to && hops < 5) {
      hops++;
      opts.onActivity?.(`${run.id} ${requeueReason(run)}; following its re-queued run ${run.rerouted_to}`);
      id = run.rerouted_to;
      lastActivity = null;
      continue;
    }
    if (TERMINAL_RUN_STATES.includes(run.state as TerminalRunState)) return run;
    // Stopped at an action that needs an answer: the caller is the one to give it.
    if (askedForCaller(run)) return run;
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new StillGoingError(`still ${run.state} after ${opts.timeoutMinutes} min`);
    }
  }
}

/** `hub runs wait <id> [--timeout <minutes>] [--json]` */
async function waitCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(WAIT_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      timeout: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (!id || !RUN_ID_RE.test(id)) {
    console.error(id ? `invalid run id: "${id}"` : WAIT_USAGE);
    return 2;
  }
  let timeoutMinutes: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMinutes = Number(values.timeout);
    if (!Number.isInteger(timeoutMinutes) || timeoutMinutes <= 0) {
      console.error(`invalid --timeout: "${values.timeout}"`);
      return 2;
    }
  }
  try {
    const run = await waitForRun(id, { timeoutMinutes, onActivity: (text) => console.error(`… ${text}`) });
    if (values.json) console.log(JSON.stringify(run, null, 2));
    else for (const line of formatRunDetail(run)) console.log(line);
    return exitCodeFor(run);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return err instanceof StillGoingError ? EXIT_STILL_GOING : 1;
  }
}

/** `hub runs approve <id> <question> [--deny] [--message "<why>"] [--wait] [--json]` */
async function approveCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(APPROVE_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      deny: { type: "boolean", default: false },
      message: { type: "string" },
      wait: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const [id, question] = positionals;
  if (!id || !RUN_ID_RE.test(id)) {
    console.error(id ? `invalid run id: "${id}"` : APPROVE_USAGE);
    return 2;
  }
  // Named by the caller, never looked up here: the answer is for the question that was read.
  if (!question || !/^a[0-9]{1,6}$/.test(question) || positionals.length > 2) {
    console.error(question && positionals.length === 2 ? `invalid question id: "${question}" (a1, a2, ...: hub runs show ${id})` : APPROVE_USAGE);
    return 2;
  }
  // An allow carries nothing to the run but the allow, so a note with it would go nowhere.
  if (values.message !== undefined && !values.deny) {
    console.error("--message goes with --deny: it is the reason the run is given for the refusal");
    return 2;
  }
  try {
    const req: ApproveRunRequest = { approval_id: question, decision: values.deny ? "deny" : "allow", message: values.message };
    let run = await api<RunDetail>("POST", `/v1/runs/${encodeURIComponent(id)}/approve`, req);
    const a = run.approval;
    if (!values.json && a) console.error(`${values.deny ? "refused" : "allowed"}: ${a.tool} ${oneLine(a.input, 200)}`);
    if (values.wait) {
      run = await waitForRun(id, { onActivity: (text) => console.error(`… ${text}`) });
    }
    if (values.json) console.log(JSON.stringify(run, null, 2));
    else if (values.wait) for (const line of formatRunDetail(run)) console.log(line);
    return values.wait ? exitCodeFor(run) : 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** `hub runs cancel <id> [--json]` */
async function cancelCmd(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(CANCEL_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: { json: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const id = positionals[0];
  if (!id || !RUN_ID_RE.test(id)) {
    console.error(id ? `invalid run id: "${id}"` : CANCEL_USAGE);
    return 2;
  }
  try {
    const run = await api<RunDetail>("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`);
    if (values.json) {
      console.log(JSON.stringify(run, null, 2));
      return 0;
    }
    if (run.state === "cancelled") console.log(`run ${run.id}: cancelled`);
    else if (run.state === "running") console.log(`run ${run.id}: cancel requested; it stops within ~15 s`);
    else console.log(`run ${run.id} already ${run.state}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export interface ReplyDeps {
  readStdin?: () => Promise<string>;
  isStdinTTY?: boolean;
}

/** `hub runs reply <id> ["<message>" | -] [options]` */
export async function replyCmd(args: string[], deps: ReplyDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(REPLY_USAGE);
    return 0;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      model: { type: "string" },
      effort: { type: "string" },
      title: { type: "string" },
      timeout: { type: "string" },
      notify: { type: "string" },
      auto: { type: "boolean", default: false },
      ask: { type: "boolean", default: false },
      "allow-command": { type: "string", multiple: true },
      "allow-host": { type: "string", multiple: true },
      wait: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const [id, ...words] = positionals;
  if (!id || !RUN_ID_RE.test(id)) {
    console.error(id ? `invalid run id: "${id}"` : REPLY_USAGE);
    return 2;
  }
  if (values.auto && values.ask) {
    console.error("--auto and --ask are two answers to the same question: pick one");
    return 2;
  }
  let timeoutMinutes: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMinutes = Number(values.timeout);
    if (!Number.isInteger(timeoutMinutes) || timeoutMinutes <= 0) {
      console.error(`invalid --timeout: "${values.timeout}"`);
      return 2;
    }
  }
  const isStdinTTY = deps.isStdinTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = deps.readStdin ?? readStdinText;
  const fromStdin = (words.length === 1 && words[0] === "-") || (words.length === 0 && !isStdinTTY);
  const prompt = (fromStdin ? await readStdin() : words.join(" ")).trim();
  if (!prompt) {
    console.error(REPLY_USAGE);
    return 2;
  }
  const req: ReplyRunRequest = {
    prompt,
    ...(dispatchedByPerson(process.env, isStdinTTY && Boolean(process.stdout.isTTY)) ? { by_person: true } : {}),
    model: values.model,
    effort: values.effort,
    title: values.title,
    timeout_minutes: timeoutMinutes,
    notify: values.notify,
    ...(values.auto ? { mode: "auto" as const } : values.ask ? { mode: "ask" as const } : {}),
    ...(values["allow-command"]?.length ? { allow_commands: values["allow-command"] } : {}),
    ...(values["allow-host"]?.length ? { allow_hosts: values["allow-host"].flatMap((h) => h.split(",")).map((h) => h.trim()).filter(Boolean) } : {}),
  };
  try {
    const created = await api<RunDetail>("POST", `/v1/runs/${encodeURIComponent(id)}/reply`, req, { timeoutMs: SEND_TIMEOUT_MS });
    if (values.wait) console.error(`run ${created.id} (a reply to ${id}); if this wait is cut off: hub runs wait ${created.id}`);
    if (created.route_note && (values.wait || !values.json)) console.error(`note: ${created.route_note}`);
    if (values.wait) {
      const waited = await waitForRun(created.id, { onActivity: (text) => console.error(`… ${text}`) });
      if (values.json) console.log(JSON.stringify(waited, null, 2));
      else for (const line of formatRunDetail(waited)) console.log(line);
      return exitCodeFor(waited);
    }
    if (values.json) {
      console.log(JSON.stringify(created, null, 2));
      return 0;
    }
    console.log(`run ${created.id} queued as a reply to ${id} → ${created.target_node}:${created.harness} (${created.model ?? "default model"}, ${created.profile})`);
    console.log(`  hub runs wait ${created.id}    hub runs show ${created.id}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** `hub runs [list|show|log|wait|cancel|reply|dropped|relaunch|dismiss|clean]` */
export async function run(args: string[], deps: ReplyDeps = {}): Promise<number> {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  const [first, ...rest] = args;
  if (!first || first.startsWith("-")) return listCmd(args);
  if (!KNOWN_SUBCOMMANDS.has(first)) {
    console.error(USAGE);
    return 2;
  }
  if (first === "list") return listCmd(rest);
  if (first === "show") return showCmd(rest);
  if (first === "log") return logCmd(rest);
  if (first === "wait") return waitCmd(rest);
  if (first === "approve") return approveCmd(rest);
  if (first === "reply") return replyCmd(rest, deps);
  if (first === "dropped") return droppedCmd(rest);
  if (first === "relaunch") return relaunchCmd(rest);
  if (first === "dismiss") return dismissCmd(rest);
  if (first === "clean") return cleanCmd(rest);
  return cancelCmd(rest);
}
