/**
 * `hub _supervise <id>`: runs one dispatched job to its end and makes sure
 * the hub hears how it ended. It runs detached from the agent (its own
 * systemd unit on Linux, a detached windowless process on Windows), so an
 * agent restart mid-run doesn't lose the outcome.
 *
 * The order is what makes it crash safe: the outcome goes to exit.json
 * before any report is attempted, and `reported` is only written once the
 * hub has it. Whatever this process doesn't finish, the agent's reconciler
 * (jobs.ts) does: it re-sends an unreported exit.json, and turns a spool
 * whose supervisor died without one into `crashed`.
 */
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { appendFileSync, createWriteStream, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { RunApproval, RunChanges, RunDetail, RunFinishRequest, RunProgressRequest, RunStartRequest, RunWork } from "../../shared/api.ts";
import { api, HubClientError } from "../../shared/client.ts";
import { CLAUDE_TOKEN_ENV, takeClaudeToken, usableClaudeToken } from "../../shared/claude-token.ts";
import { configDir } from "../../shared/paths.ts";
import { redactText } from "../redact.ts";
import { ApprovalInbox, approvalsDir, describeQuestion, MemoryInbox, type HookQuestion, type QuestionContext, type QuestionSource } from "./approvals.ts";
import { CodexAppServerSession } from "./codex-appserver.ts";
import {
  buildInvocation,
  expandPath,
  isModelFamily,
  BLOCKED_MARKER,
  NEEDS_INPUT_MARKER,
  parseFinalMarker,
  resolveCodexFamily,
  resolveHarnessBin,
  runEnv,
  runInstructions,
} from "./harness.ts";
import { DelegatedSessionsClient, DelegatedSessionsError } from "./openclaw.ts";
import { antigravityWorkspaceProblem } from "./antigravity.ts";
import { antigravityParser, claudeParser, codexParser } from "./parsers.ts";
import { killTree, processStartToken } from "./procs.ts";
import { ALIVE_EVERY_MS, SETUP_BUSY_MS, Spool, type ExitRecord, type SpoolSpec } from "./spool.ts";
import type { RunErrorKind } from "./types.ts";
import { hideHubTokens } from "../../shared/hub-token.ts";
import { changesEnd, changesStart, type ChangesStart, type Git } from "./changes.ts";
import { codexAskProblems, defaultGit, describePreflight, preparePreflight, type HarnessPlan } from "./preflight.ts";
import { hideInSession } from "./transcript.ts";
import { prepareWorkdir, workRoot } from "./workdir.ts";
import { nothingRan } from "./work.ts";

export interface RunReporter {
  start(id: string, body: RunStartRequest): Promise<RunDetail>;
  progress(id: string, body: RunProgressRequest): Promise<RunDetail>;
  finish(id: string, body: RunFinishRequest): Promise<RunDetail>;
}

export function apiReporter(serverUrl: string, token: string): RunReporter {
  const opts = { serverUrl, token, timeoutMs: 20_000 };
  return {
    start: (id, body) => api<RunDetail>("POST", `/v1/runs/${id}/start`, body, opts),
    progress: (id, body) => api<RunDetail>("POST", `/v1/runs/${id}/progress`, body, opts),
    finish: (id, body) => api<RunDetail>("POST", `/v1/runs/${id}/finish`, body, opts),
  };
}

/** The subset of DelegatedSessionsClient a run uses; tests pass a fake. */
export type OpenClawClient = Pick<DelegatedSessionsClient, "dispatch" | "followUp" | "check" | "cancel">;

export interface SuperviseOptions {
  dataDir: string;
  id: string;
  reporter: RunReporter;
  now?: () => number;
  /** How often the supervisor checks for cancel/timeout while a CLI harness runs. */
  pollMs?: number;
  /** How often an OpenClaw run's state is checked. */
  openclawPollMs?: number;
  /** How long finish is retried here before it's left to the agent's reconciler. */
  reportDeadlineMs?: number;
  openclaw?: (cfg: { node: string; script: string }) => OpenClawClient;
  /** Scratch/worktree root; defaults to ~/hub-work. */
  workRoot?: string;
  /** Resolves when the supervisor is told to stop (SIGTERM). */
  stopSignal?: AbortSignal;
}

const PROGRESS_MIN_GAP_MS = 5_000;
const PROGRESS_KEEPALIVE_MS = 30_000;
/** While a run waits on an approval, how often its report asks the hub for the answer. */
const APPROVAL_POLL_MS = 2_000;
/** The hub refuses what nobody answered; this much later the node stops waiting on the hub itself. */
const APPROVAL_GRACE_MS = 120_000;
const DEFAULT_APPROVAL_TIMEOUT_S = 600;
const DEFAULT_HELPER = "~/.openclaw/workspace/codex-skills/openclaw-delegated-sessions/server/openclaw-delegated-sessions.mjs";
const DEFAULT_HELPER_DB = "~/.openclaw/state/codex-delegated-sessions/index.sqlite";

type Reply = "ok" | "cancelled" | "finished" | "gone" | "rejected" | "auth" | "retry";

function replyOf(err: unknown): Reply {
  if (!(err instanceof HubClientError) || err.status === undefined) return "retry";
  if (err.status === 409) return err.code === "cancelled" ? "cancelled" : "finished";
  if (err.status === 404) return "gone";
  if (err.status === 401) return "auth";
  if (err.status === 400) return "rejected";
  return "retry";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function lastLines(text: string, n: number): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-n)
    .join(" / ");
}

function finishBody(exit: ExitRecord): RunFinishRequest {
  const { finished_at: _, ...body } = exit;
  return body as RunFinishRequest;
}

/**
 * Sends the outcome until the hub has it (or can never take it), retrying
 * with backoff until `deadlineMs`. True once nothing is left to report.
 */
export async function reportFinish(
  spool: Spool,
  exit: ExitRecord,
  reporter: RunReporter,
  log: (msg: string) => void,
  deadlineMs: number,
  now: () => number = Date.now,
): Promise<boolean> {
  const until = now() + deadlineMs;
  let delay = 2_000;
  let body = finishBody(exit);
  for (;;) {
    let reply: Reply = "ok";
    let why = "";
    try {
      await reporter.finish(spool.id, body);
    } catch (err) {
      reply = replyOf(err);
      why = (err as Error).message;
    }
    if (reply === "rejected" && body.state !== "failed") {
      log(`hub rejected the outcome (${why}); reporting a plain failure instead`);
      // An older hub doesn't know "blocked": keep what was missing in the error so it isn't lost.
      const missing = body.state === "blocked" && body.question ? ` (blocked: ${body.question})` : "";
      body = { state: "failed", error: oneLine(`the node's report was rejected: ${why}${missing}`, 500) };
      continue;
    }
    if (reply !== "retry" && reply !== "auth") {
      if (reply !== "ok") log(`finish: ${reply} (${why}); nothing more to report`);
      else log(`reported ${exit.state}`);
      spool.writeAtomic("reported", String(now()));
      return true;
    }
    if (reply === "auth" || now() + delay > until) {
      log(`finish not delivered yet (${why}); the agent will retry`);
      return false;
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 60_000);
  }
}

interface Ctx {
  spool: Spool;
  spec: SpoolSpec;
  o: SuperviseOptions;
  now: () => number;
  log: (msg: string) => void;
  redact: (text: string | undefined) => string | undefined;
}

/** Tells the hub the run started. Retries network failures for a while, then goes ahead regardless. */
async function reportStart(c: Ctx, body: RunStartRequest): Promise<Reply> {
  const until = c.now() + 120_000;
  let delay = 2_000;
  for (;;) {
    try {
      await c.o.reporter.start(c.spool.id, body);
      return "ok";
    } catch (err) {
      const reply = replyOf(err);
      if (reply !== "retry") {
        c.log(`start: ${reply} (${(err as Error).message})`);
        return reply;
      }
      if (c.now() + delay > until) {
        c.log(`start not delivered (${(err as Error).message}); running anyway`);
        return "ok";
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

type AskedApproval = NonNullable<RunProgressRequest["approval"]>;

/** Throttled progress reports; also how a supervisor whose agent is down still hears about cancels. */
class Progress {
  private lastAt = 0;
  private lastActivity: string | undefined;
  private lastSession: string | undefined;
  private inFlight = false;
  cancelRequested = false;
  /** Sent with every progress report once known (the OpenClaw helper reference). */
  harnessRef: string | undefined;
  /**
   * Mode "ask": the question the run is waiting on, sent with every report until `answer` has the
   * hub's reply. null = tell the hub the run moved on (once); undefined = nothing to say.
   */
  approval: AskedApproval | null | undefined;
  private gaveUp: string | undefined;
  private heardId: string | undefined;
  private heardAt = 0;
  /** The hub's answer to `approval`, or why it can't take the question. */
  answer: { id: string; decision: "allow" | "deny"; message: string | null; by: string | null } | undefined;

  constructor(private readonly c: Ctx) {}

  maybeSend(activity: string | undefined, sessionNativeId: string | undefined): void {
    const t = this.c.now();
    const changed = activity !== this.lastActivity && t - this.lastAt >= PROGRESS_MIN_GAP_MS;
    const newSession = sessionNativeId !== undefined && sessionNativeId !== this.lastSession;
    const asking = this.approval !== undefined && t - this.lastAt >= APPROVAL_POLL_MS;
    if (this.inFlight || !(changed || newSession || asking || t - this.lastAt >= PROGRESS_KEEPALIVE_MS)) return;
    this.inFlight = true;
    this.lastAt = t;
    this.lastActivity = activity;
    const body: RunProgressRequest = {};
    const a = this.c.redact(activity);
    if (a) body.activity = a;
    if (sessionNativeId) body.session_native_id = sessionNativeId;
    if (this.harnessRef) body.harness_ref = this.harnessRef;
    const asked = this.approval;
    if (asked !== undefined) body.approval = asked;
    if (asked === null && this.gaveUp) body.approval_gave_up = this.gaveUp;
    this.c.o.reporter
      .progress(this.c.spool.id, body)
      .then((d) => {
        if (sessionNativeId) this.lastSession = sessionNativeId;
        if (d.cancel_requested_at) this.cancelRequested = true;
        if (asked === null && this.approval === null) this.approval = this.gaveUp = undefined;
        const got = asked && d.approval?.id === asked.id ? d.approval : undefined;
        if (got && this.heardId !== got.id) [this.heardId, this.heardAt] = [got.id, this.c.now()];
        if (got?.decision) this.answer = { id: got.id, decision: got.decision, message: got.message, by: got.decided_by };
      })
      .catch((err) => {
        const reply = replyOf(err);
        if (reply === "finished") this.cancelRequested = true;
        // A hub that won't take the question won't answer it either.
        if (reply === "rejected" && asked) this.answer = { id: asked.id, decision: "deny", message: `the hub didn't take the question (${(err as Error).message})`, by: null };
      })
      .finally(() => {
        this.inFlight = false;
      });
  }

  /** When the hub first said it has question `id`: its own deadline for the answer runs from about then. */
  heardSince(id: string): number | undefined {
    return this.heardId === id ? this.heardAt : undefined;
  }

  /**
   * Puts `a` to the hub with the next report, which goes out at once. null: the run moved on;
   * `gaveUp` names the question it stopped waiting on without the hub's answer.
   */
  ask(a: AskedApproval | null, gaveUp?: string): void {
    this.approval = a;
    this.gaveUp = a === null ? gaveUp : undefined;
    this.answer = undefined;
    this.lastAt = 0;
  }
}

/** What a question shows of the action, for the log and for a refusal's record. */
function shownOf(q: HookQuestion): string {
  const i = q.input;
  return typeof i.command === "string" ? i.command : typeof i.file_path === "string" ? i.file_path : JSON.stringify(i);
}

/**
 * Mode "ask": takes a run's questions one at a time (Claude's hook leaves them in the spool, Codex's
 * app-server asks in memory), puts each to the hub through the progress reports and hands the answer
 * back to whoever asked (approvals.ts).
 */
class ApprovalRelay {
  private count = 0;
  private current: { id: string; name: string; since: number; shown: string; tool: string; input: string; question: HookQuestion } | undefined;
  private lastError: string | undefined;

  constructor(
    private readonly c: Ctx,
    private readonly progress: Progress,
    private readonly ctx: QuestionContext,
    /** rules.approvals.timeout_minutes, as the job carries it: how long the hub waits for an answer. */
    private readonly timeoutMs: number,
    private readonly inbox: QuestionSource = new ApprovalInbox(approvalsDir(c.spool.dir)),
    /**
     * Told of every refusal. Claude's stream reports its hook's refusals itself; a source that
     * doesn't (Codex) has them recorded here.
     */
    private readonly refused?: (tool: string, input: string, message: string) => void,
  ) {}

  /**
   * One step. An answer that can't be written down (a full disk) is tried again on the next step:
   * until then the hook keeps waiting, and what it never hears it refuses.
   */
  tick(): void {
    try {
      this.step();
      this.lastError = undefined;
    } catch (err) {
      const why = (err as Error).message;
      if (why !== this.lastError) this.c.log(`approvals: ${why}`);
      this.lastError = why;
    }
  }

  private step(): void {
    const cur = this.current;
    if (cur) {
      const got = this.progress.answer?.id === cur.id ? this.progress.answer : undefined;
      // The requester's time to answer starts when the hub takes the question, which can be well
      // after it was asked here (the hub was unreachable); the wait here starts over from then.
      const from = this.progress.heardSince(cur.id) ?? cur.since;
      const lost = !got && this.c.now() - from > this.timeoutMs + APPROVAL_GRACE_MS;
      if (!got && !lost) return;
      // Looked at again as it is now: what a path leads to may have changed while the requester decided.
      const now = got?.decision === "allow" ? describeQuestion(cur.question, this.ctx) : undefined;
      const moved = now && "refuse" in now ? now.refuse : undefined;
      const allow = got?.decision === "allow" && !moved;
      const who = got?.by && got.by !== "hub" ? `by ${got.by}` : "by hub";
      const message = allow ? undefined : moved ? `Refused: ${moved}.` : lost ? "The hub couldn't be reached for an answer." : `Refused${got?.message ? `: ${got.message}` : " by the requester (hub)"}.`;
      this.inbox.answer(cur.name, { behavior: allow ? "allow" : "deny", message });
      if (!allow) this.refused?.(cur.tool, cur.input, message!);
      this.c.log(`approval ${cur.id} ${allow ? "allowed" : "refused"} ${lost ? "(no answer from the hub)" : who}: ${cur.shown}`);
      this.current = undefined;
      this.progress.ask(null, lost ? cur.id : undefined);
    }
    for (;;) {
      const next = this.inbox.next();
      if (!next) return;
      let d = describeQuestion(next.question, this.ctx);
      // Secrets never leave the node, and the requester can't allow what they can't read whole.
      if (!("refuse" in d) && this.c.redact(d.input) !== d.input) {
        d = {
          refuse:
            "part of it reads as a secret (a key, a token, a password), which hub hides before anything leaves this machine, and the requester can't allow what they can't read whole; ask again with the secret left out of the command (an environment variable, or a file the command reads)",
          final: false,
        };
      }
      // Codex's command runs in the folder it names, which the requester reads in the reason: one that
      // redaction would change can't be shown whole either.
      const where = this.ctx.codex ? next.question.input.cwd : undefined;
      if (!("refuse" in d) && typeof where === "string" && this.c.redact(where) !== where) {
        d = { refuse: "the folder the command would run in can't be shown whole (hub)" };
      }
      if ("refuse" in d) {
        this.inbox.answer(next.name, { behavior: "deny", message: `Refused: ${d.refuse}.`, final: d.final });
        this.refused?.(next.question.tool, shownOf(next.question), `Refused: ${d.refuse}.`);
        this.c.log(`approval refused without asking (${next.question.tool}): ${d.refuse}`);
        continue;
      }
      const id = `a${++this.count}`;
      this.current = { id, name: next.name, since: this.c.now(), shown: oneLine(`${d.tool} ${d.input}`, 200), tool: d.tool, input: d.input, question: next.question };
      this.c.log(`approval ${id} asked: ${this.current.shown}`);
      this.progress.ask({ id, tool: d.tool, input: d.input, reason: d.reason ? (this.c.redact(d.reason) ?? d.reason) : null });
      return;
    }
  }
}

type StopReason = "cancel" | "timeout" | "stopped";

function stopReasonOf(c: Ctx, startedAt: number, progress: Progress): StopReason | undefined {
  if (c.o.stopSignal?.aborted) return "stopped";
  if (c.spool.has("cancel") || progress.cancelRequested) return "cancel";
  if (c.now() - startedAt > c.spec.job.timeout_seconds * 1000) return "timeout";
  return undefined;
}

function stoppedExit(c: Ctx, reason: StopReason): Pick<ExitRecord, "state" | "error"> {
  if (reason === "cancel") return { state: "cancelled", error: "cancelled on request" };
  if (reason === "timeout") {
    const secs = c.spec.job.timeout_seconds;
    return { state: "timed_out", error: `timed out after ${secs < 120 ? `${secs}s` : `${Math.round(secs / 60)} min`}` };
  }
  return { state: "crashed", error: "the run was stopped on the node (supervisor got a stop signal)" };
}

function resolveBin(c: Ctx): { bin?: string; searched: string[] } {
  const cfg = (c.spec.harness_config ?? {}) as { bin?: unknown };
  return resolveHarnessBin(c.spec.job.harness as "claude" | "codex" | "antigravity", typeof cfg.bin === "string" ? cfg.bin : undefined, process.env, c.spec.run_path);
}

/** What the model is told about its access (the enforcement itself is the plan's). */
function accessNote(pf: import("../../shared/api.ts").Preflight): string {
  const lines = ["What this run may touch (set by hub; refusals are final, so don't retry them — list them in your final message):"];
  if (pf.strategy === "worktree") {
    const edit = pf.harness.profile === "edit";
    lines.push(`- You ${edit ? "work in" : "read"} ${pf.cwd}, a new git worktree on branch ${pf.branch}${pf.base ? ` from ${pf.base.spec} (${pf.base.commit.slice(0, 10)})` : ""}${edit ? "" : "; this is a read-only run"}.`);
    if (pf.target) lines.push(`- The original checkout ${pf.target.real_path} is read-only for you (use git -C or file reads; never cd into it); its uncommitted work and stashes are not yours to touch.`);
  } else if (pf.strategy === "in_place") {
    lines.push(`- You edit ${pf.cwd} directly (no isolated copy): keep changes minimal and reversible.`);
  } else if (pf.strategy === "read_in_place") {
    lines.push(`- You read ${pf.cwd} in place; this is a read-only run.`);
  }
  if (pf.access.read.length) lines.push(`- Readable: ${pf.access.read.join(", ")}.`);
  if (pf.access.commands.length) lines.push(`- Commands that run unattended: ${pf.access.commands.join("; ")}.`);
  if (pf.access.network) lines.push(`- Network: ${pf.access.network}.`);
  if (pf.harness.profile === "research") {
    lines.push(
      '- Hub\'s conversation index (every machine\'s Claude, Codex and OpenClaw sessions): `hub search "<query>" --json` (--limit, --since, --machine, --harness, --repo), `hub show <session_id>@<seq> --context <n> --json`, `hub ask "<question>" --json`. Bound the output with --limit and --context rather than a pipe: a command the output is piped into must be allowed too. Every other hub command is refused, and so are show --raw and --out.',
    );
  }
  lines.push("- Keys, SSH, logins and hub's own files are off limits.");
  // What turns a refusal into something the requester can act on (hub runs reply --allow-command / --auto).
  if (pf.harness.name === "claude" && pf.harness.mode === "ask") {
    lines.push(
      "- An action that isn't allowed above is put to the requester, who allows or refuses it; that can take minutes, and a refusal is final. Ask only for what the task needs, one exact command at a time, never a chain or a script that hides what runs.",
    );
  } else if (pf.harness.name === "codex" && pf.harness.mode === "ask") {
    lines.push(
      "- When the sandbox blocks a command the task needs, ask to run that exact command once, outside the sandbox: the requester answers (that can take minutes), and a refusal is final. Ask only for what the task needs, one command at a time, never a chain or a script that hides what runs. A file change outside your folder is never allowed as a patch: ask to run the exact command that makes it.",
    );
  } else if (pf.harness.name === "claude") {
    lines.push(
      `- If you can't finish without a refused command, end your final message with \`${NEEDS_INPUT_MARKER} allow <the exact command>\`: the requester can allow it and continue this session.`,
    );
  } else if (pf.harness.mode === "auto") {
    lines.push(
      "- When the sandbox blocks a command the task needs, ask for approval of that exact command once: a reviewer answers, and its refusal is final.",
      // Codex takes no deny list from hub, so this is the reviewer's instruction, not a wall.
      `- Not open to approval in this run, by its requester's terms: ${pf.access.network?.startsWith("unrestricted") ? "" : "git push and creating, editing or commenting on pull requests; "}merging, releases, \`gh api\`, \`gh auth\`, \`gh secret\`, changing a repository's settings; dropping or popping stashes, deleting or moving branches, \`git update-ref\`, \`git gc\`, removing worktrees; sudo${
        // The user's own checkout, uncommitted work and all: what could throw that work away.
        pf.strategy === "in_place" ? "; and here, in the user's own checkout, git reset, checkout, switch, restore, clean, stash, rebase, merge, cherry-pick, rm, mv, pull and am" : ""
      }. Don't ask for these, and a reviewer must refuse them.`,
    );
  } else {
    lines.push(`- What the sandbox blocks can't be approved in this run. If you can't finish without it, end your final message with \`${BLOCKED_MARKER} <what was blocked>\`.`);
  }
  return lines.join("\n");
}

async function runCli(
  c: Ctx,
  cwd: string,
  sessionId: string | undefined,
  plan?: HarnessPlan,
  note?: string,
): Promise<Omit<ExitRecord, "finished_at">> {
  const harness = c.spec.job.harness as "claude" | "codex" | "antigravity";
  const resolved = resolveBin(c);
  if (!resolved.bin) {
    return { state: "failed", error: `${harness} CLI not found on this node (looked in: ${resolved.searched.join(", ")})`, error_kind: "other" };
  }
  // A Codex family alias ("sol") becomes the newest model of that family this node's Codex serves.
  let job = c.spec.job;
  let modelResolved: string | undefined;
  if (harness === "codex" && isModelFamily(job.model)) {
    const family = resolveCodexFamily(resolved.bin, job.model, undefined, c.spec.run_path);
    if (!family.model) return { state: "failed", error: `model "${job.model}": ${family.error}`, error_kind: family.kind ?? "model" };
    c.log(`model family ${job.model} → ${family.model}`);
    modelResolved = family.model;
    job = { ...job, model: family.model };
  }
  const claudeToken = harness === "claude" ? usableClaudeToken(c.now(), (m) => c.log(m))?.token : undefined;
  const inv = buildInvocation(job, { bin: resolved.bin, cwd, spoolDir: c.spool.dir, sessionId: sessionId ?? "", plan, accessNote: note, pathPrepend: c.spec.run_path, claudeToken });
  c.log(`starting ${resolved.bin} profile=${job.profile} model=${job.model ?? "(default)"} cwd=${cwd}`);
  const parser = harness === "claude" ? claudeParser() : harness === "antigravity" ? antigravityParser() : codexParser();

  const child = spawn(inv.argv[0]!, inv.argv.slice(1), {
    cwd,
    env: inv.env,
    stdio: ["pipe", "pipe", "pipe"],
    // Its own process group on Linux, so a kill takes everything it started.
    detached: platform() !== "win32",
    windowsHide: true,
  });
  const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (child.pid) {
    c.spool.writeAtomic("child.pid", String(child.pid));
    const token = processStartToken(child.pid);
    if (token) c.spool.writeAtomic("child.start", token);
  }
  child.stdin?.on("error", () => {}); // EPIPE when it exits without reading
  const events = createWriteStream(c.spool.path("events.jsonl"), { flags: "a" });
  const stderrLog = createWriteStream(c.spool.path("stderr.log"), { flags: "a" });
  // A command Claude may run can print its environment: the token stays out of what's kept of the run.
  const secret = harness === "claude" ? inv.env[CLAUDE_TOKEN_ENV] : undefined;
  const hide = (text: string) => (secret ? text.replaceAll(secret, "[REDACTED:claude_token]") : text);
  let stderrClosed: Promise<void> = Promise.resolve();
  if (secret) {
    const errLines = createInterface({ input: child.stderr!, crlfDelay: Infinity });
    errLines.on("line", (l) => void (stderrLog.writableEnded || stderrLog.write(`${hide(l)}\n`)));
    stderrClosed = new Promise((resolve) => errLines.once("close", () => resolve()));
  } else child.stderr?.pipe(stderrLog);
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const stdoutClosed = new Promise<void>((resolve) => lines.once("close", () => resolve()));
  // Codex in mode "ask" is `codex app-server`: a session speaks JSON-RPC with it, and the events the session
  // reports (the lines `codex exec --json` would print) take the place of the process's own output.
  const appServer = inv.appServer;
  const questions = appServer ? new MemoryInbox() : undefined;
  const abort = new AbortController();
  let session: CodexAppServerSession | undefined;
  let serverDone = false;
  /** The app-server ended before the turn did: whatever it had said so far isn't a result. */
  let serverGone = false;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  // Once the child has exited its pid may be someone else's: no timer kills it after that.
  let childExited = false;
  void exited.then(() => {
    childExited = true;
  });
  const killLater = (ms: number) => setTimeout(() => child.pid && !childExited && void killTree(child.pid), ms);
  const event = (raw: string) => {
    const line = hide(raw);
    events.write(`${line}\n`);
    parser.push(line);
  };
  if (appServer) {
    session = new CodexAppServerSession({
      io: { write: (line) => child.stdin?.write(`${line}\n`), end: () => child.stdin?.end() },
      onEvent: event,
      onApproval: (q) => questions!.ask(q),
      signal: abort.signal,
    });
    lines.on("line", (line) => session!.feed(line));
    void stdoutClosed.then(() => session!.serverGone());
    void session.run(appServer).then((o) => {
      serverDone = true;
      serverGone = o.status === "server_gone";
      // It exits when its input closes; one that doesn't is stopped.
      clearTimeout(hardKill);
      hardKill = killLater(10_000);
    });
  } else {
    child.stdin?.end(inv.stdin);
    lines.on("line", event);
  }

  const startedAt = c.now();
  const progress = new Progress(c);
  // Refusals the run's stream doesn't report itself (Codex's declines): kept for the run's record.
  const refusals: NonNullable<ExitRecord["denials"]> = [];
  const relay = plan?.ask
    ? new ApprovalRelay(
        c,
        progress,
        // Codex's sandbox holds the commands that start inside it, except on Windows.
        appServer
          ? { profile: job.profile, deny: plan.deny, sandboxed: platform() !== "win32", codex: true, paths: { cwd, protected: plan.codexProtected, readonly: plan.codexReadonly } }
          : { profile: job.profile, deny: plan.deny, sandboxed: plan.sandbox?.enabled === true },
        (job.access?.approval_timeout_seconds ?? DEFAULT_APPROVAL_TIMEOUT_S) * 1000,
        questions,
        appServer
          ? (tool, input, message) => {
              if (refusals.length < 50) refusals.push({ tool, input: oneLine(c.redact(input) ?? "", 300), message: oneLine(c.redact(message) ?? "", 500) });
            }
          : undefined,
      )
    : undefined;
  let stop: StopReason | undefined;
  let done = false;
  void exited.then(() => {
    done = true;
  });
  while (!done) {
    // Once stopping, a plain sleep: an aborted signal would make this loop spin.
    await Promise.race([exited, sleep(c.o.pollMs ?? 1_000, stop ? undefined : c.o.stopSignal)]);
    if (done) break;
    if (!stop) {
      stop = stopReasonOf(c, startedAt, progress);
      if (stop) {
        c.log(`stopping the harness: ${stop}`);
        if (appServer) {
          // Interrupt the turn so Codex ends it properly (a reply can then continue the thread); a server that
          // doesn't go is killed.
          abort.abort();
          hardKill ??= killLater(15_000);
        } else if (child.pid) void killTree(child.pid);
      }
    }
    // A run that is being stopped takes no more answers: an allow mustn't start a command after the cancel.
    if (stop) questions?.close("the run was stopped");
    else relay?.tick();
    const seen = parser.observe();
    progress.maybeSend(seen.activity, seen.sessionNativeId);
  }
  const result = await exited;
  clearTimeout(hardKill);
  questions?.close("the run ended");
  if (session && !serverDone) session.serverGone();
  // A grandchild holding stdout open mustn't keep the run from ending.
  await Promise.race([stdoutClosed, sleep(5_000)]);
  if (platform() !== "win32" && child.pid) await killTree(child.pid, 2_000);
  await new Promise<void>((resolve) => events.end(() => resolve()));
  await Promise.race([stderrClosed, sleep(2_000)]);
  await new Promise<void>((resolve) => stderrLog.end(() => resolve()));

  const seen = parser.observe();
  const session_id = seen.sessionNativeId ?? sessionId;
  let finalText = seen.finalText;
  if (!finalText && harness === "codex") {
    try {
      finalText = readFileSync(c.spool.path("final.md"), "utf8").trim() || undefined;
    } catch {
      // no -o output
    }
  }
  const reportedModel = modelResolved ?? seen.model;
  // Secrets out first, then cut: half of one isn't recognised.
  const problem = c.redact(seen.work?.problem ?? undefined);
  const work: RunWork | undefined = seen.work && { ...seen.work, problem: problem ? oneLine(problem, 200) : null };
  const base = {
    exit_code: result.code,
    ...(reportedModel ? { model_resolved: reportedModel } : {}),
    session_native_id: session_id,
    usage: seen.usage,
    final_text: finalText,
    ...(work ? { work } : {}),
    ...(seen.denials?.length || refusals.length ? { denials: [...(seen.denials ?? []), ...refusals].slice(0, 50) } : {}),
    rate_limit: seen.rateLimit
      ? { status: seen.rateLimit.status, resets_at: seen.rateLimit.resets_at, windows: seen.rateLimit.windows }
      : undefined,
  };
  const how = result.signal ? `signal ${result.signal}` : `exit code ${result.code}`;
  c.log(`harness ended: ${how}; stream ok=${seen.ok} lines=${seen.lines} bad=${seen.badLines}`);

  if (result.error) return { ...base, state: "failed", error: `could not start ${basename(resolved.bin)}: ${result.error.message}`, error_kind: "other" };
  if (stop) return { ...base, ...stoppedExit(c, stop) };
  if (harness === "antigravity" && seen.ok === true && !seen.needsInput && result.code !== 0) {
    return { ...base, state: "failed", error: `Antigravity returned a result but ended with ${how}`, error_kind: "other" };
  }
  if (seen.ok === true) {
    if (seen.needsInput) return { ...base, state: "needs_input", question: seen.needsInput };
    const marked = parseFinalMarker(finalText);
    if (marked) return { ...base, ...marked };
    // Not a success: what it was waiting on stopped with the run. A reply resumes the session and workdir.
    if (seen.deferred) {
      c.log(`ended its turn waiting on deferred work: ${seen.deferred}`);
      return {
        ...base,
        state: "needs_input",
        question: `The agent ended its turn waiting on work it had put off (${oneLine(seen.deferred, 80)}), which stopped with the run. Reply to have it finish in the foreground.`,
      };
    }
    if (!finalText?.trim()) return { ...base, final_text: seen.lastText, ...emptyExit(harness, seen.worked, seen.lastText !== undefined) };
    return { ...base, ...endedNormally(c, finalText, work) };
  }
  if (seen.ok === false || seen.error) {
    // "model" re-runs on the tier's next model, so it only stands when nothing ran first.
    const kind = seen.errorKind === "model" && seen.worked ? "other" : seen.errorKind;
    return { ...base, state: "failed", error: seen.error ?? `${harness} reported a failure`, error_kind: kind ?? "other" };
  }
  if (result.code === 0 && finalText && !serverGone) return { ...base, ...(parseFinalMarker(finalText) ?? endedNormally(c, finalText, work)) };
  const stderrTail = lastLines(c.spool.tail("stderr.log", 4000), 3);
  return {
    ...base,
    state: "crashed",
    error: `${harness} ended (${how}) without a result${stderrTail ? `: ${stderrTail}` : ""}`,
  };
}

/** A run whose agent finished its turn and said something: a success, unless nothing it tried could run and it says so itself. */
function endedNormally(c: Ctx, finalText: string | undefined, work: RunWork | undefined): Pick<ExitRecord, "state" | "question"> {
  const missing = nothingRan(finalText, work);
  if (missing === undefined) return { state: "succeeded" };
  c.log(`the agent ended normally without the blocked line, but ${missing}`);
  return { state: "blocked", question: missing };
}

/** A run that ended cleanly but said nothing: nobody can tell what it did, so it isn't a success. `worked`: whether it used tools, when known. */
function emptyExit(who: string, worked: boolean | undefined, wrote = false): Pick<ExitRecord, "state" | "error" | "error_kind"> {
  const did = worked === false || (worked === undefined && who !== "OpenClaw") ? "and used no tools" : worked ? "after doing some work" : "that hub could read";
  return { state: "failed", error: `${who} ended without a final message, ${did}${wrote ? "; the last thing it wrote on the way is kept as its result" : ""}; see hub runs log before sending it again`, error_kind: "empty" };
}

function openclawErrorKind(code: string | null | undefined): RunErrorKind {
  const k = code ?? "";
  if (/RATE|429|QUOTA|LIMIT/i.test(k)) return "rate_limit";
  if (/AUTH|401|403|PERMISSION/i.test(k)) return "auth";
  if (/MODEL/i.test(k)) return "model";
  return "other";
}

/**
 * The OpenClaw session a delegated run landed in, as the ingester names it:
 * helper display number -> gateway session key (the helper's own store) ->
 * session_nodes.current_session_id (the agent db). Both opened read-only.
 */
export function openclawSessionId(displayNumber: string, helperDb: string, agentDb: string): string | undefined {
  try {
    const h = new Database(helperDb, { readonly: true });
    const key = h.query("SELECT gateway_session_key AS k FROM delegated_sessions WHERE display_number = ?").get(Number(displayNumber)) as
      | { k: string }
      | null;
    h.close();
    if (!key) return undefined;
    const a = new Database(agentDb, { readonly: true });
    const row = a.query("SELECT current_session_id AS id FROM session_nodes WHERE session_key = ?").get(`agent:main:${key.k}`) as
      | { id: string | null }
      | null;
    a.close();
    return row?.id ?? undefined;
  } catch {
    return undefined;
  }
}

async function runOpenClaw(c: Ctx): Promise<Omit<ExitRecord, "finished_at">> {
  const job = c.spec.job;
  const cfg = (c.spec.harness_config ?? {}) as { node_bin?: unknown; helper?: unknown; helper_db?: unknown; db?: unknown };
  if (typeof cfg.node_bin !== "string") {
    return { state: "failed", error: "the openclaw harness needs node_bin in hub.yaml", error_kind: "other" };
  }
  const nodeBin = expandPath(cfg.node_bin);
  const script = expandPath(typeof cfg.helper === "string" ? cfg.helper : DEFAULT_HELPER);
  const client =
    c.o.openclaw?.({ node: nodeBin, script }) ??
    new DelegatedSessionsClient({ node: nodeBin, script, pathPrefix: dirname(nodeBin), timeoutMs: 120_000 });

  let reference: string;
  const prompt = `${job.prompt}\n\n---\n${runInstructions(job.id)}`;
  try {
    ({ reference } = job.resume
      ? await client.followUp({ reference: job.resume.native_id, prompt, model: job.model ?? undefined, noMessageTool: true })
      : await client.dispatch({
          title: `hub ${job.id}: ${job.title}`,
          summary: job.title,
          keywords: ["hub", job.id],
          prompt,
          model: job.model ?? undefined,
          noMessageTool: true,
        }));
  } catch (err) {
    const code = err instanceof DelegatedSessionsError ? err.code : "HELPER_FAILED";
    const what = job.resume ? "follow-up" : "dispatch";
    return { state: "failed", error: oneLine(`OpenClaw ${what} failed: ${(err as Error).message}`, 500), error_kind: openclawErrorKind(code) };
  }
  const nativeId = `delegated#${reference}`;
  c.spool.writeAtomic("openclaw.ref", reference);
  c.log(`${job.resume ? "continued" : "dispatched to"} OpenClaw as ${nativeId}`);

  const startedAt = c.now();
  const progress = new Progress(c);
  progress.harnessRef = reference;
  progress.maybeSend(`OpenClaw delegated session #${reference}`, nativeId);
  let stop: StopReason | undefined;
  let stopAt = 0;
  let failures = 0;
  let pendingResult = 0;
  let last: Awaited<ReturnType<OpenClawClient["check"]>> | undefined;
  for (;;) {
    await sleep(c.o.openclawPollMs ?? 10_000, stop ? undefined : c.o.stopSignal);
    if (!stop) {
      stop = stopReasonOf(c, startedAt, progress);
      if (stop) {
        stopAt = c.now();
        c.log(`cancelling OpenClaw run: ${stop}`);
        await client.cancel(reference).catch((err) => c.log(`openclaw cancel failed: ${(err as Error).message}`));
        if (stop === "stopped") break;
      }
    }
    try {
      last = await client.check(reference);
      failures = 0;
    } catch (err) {
      failures++;
      c.log(`openclaw check failed (${failures}): ${(err as Error).message}`);
      const retryable = !(err instanceof DelegatedSessionsError) || err.retryable;
      if (!retryable || failures >= 12) {
        return { state: "failed", error: oneLine(`lost track of the OpenClaw run: ${(err as Error).message}`, 500), session_native_id: nativeId };
      }
      continue;
    }
    progress.maybeSend(`OpenClaw: ${last.state}`, nativeId);
    if (last.terminal) {
      // "completed" can land a moment before its transcript does.
      if (last.state === "completed" && last.finalText === undefined && pendingResult++ < 3) continue;
      break;
    }
    if (stop && c.now() - stopAt > 60_000) break;
  }

  if (last?.provider || last?.model) c.log(`OpenClaw ran ${last.provider ?? "?"}/${last.model ?? "?"}`);
  const sessionId =
    typeof cfg.db === "string"
      ? openclawSessionId(reference, expandPath(typeof cfg.helper_db === "string" ? cfg.helper_db : DEFAULT_HELPER_DB), expandPath(cfg.db))
      : undefined;
  if (sessionId) c.log(`OpenClaw session ${sessionId}`);
  const base = { session_native_id: sessionId ?? nativeId, harness_ref: reference, final_text: last?.finalText };
  if (stop) return { ...base, ...stoppedExit(c, stop) };
  if (last?.state === "completed") {
    const marked = parseFinalMarker(last.finalText);
    if (!marked && !last.finalText?.trim()) return { ...base, ...emptyExit("OpenClaw", undefined) };
    return marked ? { ...base, ...marked } : { ...base, state: "succeeded" };
  }
  if (last?.state === "cancelled") return { ...base, state: "cancelled", error: "cancelled in OpenClaw" };
  return {
    ...base,
    state: "failed",
    error: `OpenClaw run ${last?.state ?? "unknown"}${last?.lastErrorCode ? `: ${last.lastErrorCode}` : ""}`,
    error_kind: openclawErrorKind(last?.lastErrorCode),
  };
}

/** For a reply in a thread from before runs had access settings: it runs as it did, but hub's own files and logins stay closed to Claude's file tools. */
function protectedOnly(plan: HarnessPlan, profile: string): HarnessPlan {
  const read = plan.deny.filter((r) => r.startsWith("Read("));
  return { ...plan, addDirs: [], allow: [], deny: [...read, ...read.map((r) => r.replace("Read(", "Edit("))], permissionMode: profile === "edit" ? "acceptEdits" : "manual", sandbox: null, ask: false, askOutsideSandbox: false };
}

/** Takes the Claude token out of what Claude kept of a session nobody writes to now. */
async function cleanSession(c: Ctx, id: string): Promise<void> {
  const env = runEnv(c.spec.run_path);
  await hideInSession(id, env, (m) => c.log(m), usableClaudeToken(c.now())?.token ?? takeClaudeToken(env));
}

async function execute(c: Ctx): Promise<ExitRecord> {
  const job = c.spec.job;
  const finish = (e: Omit<ExitRecord, "finished_at">): ExitRecord => ({ ...e, finished_at: c.now() });
  if (c.o.stopSignal?.aborted) return finish(stoppedExit(c, "stopped"));

  let cwd: string | undefined;
  let branch: string | undefined;
  let prepared: ReturnType<typeof preparePreflight> | undefined;
  /** What an edit run finds in its git folder, to say afterwards what it left there. */
  let before: ChangesStart | null = null;
  let git: Git | undefined;
  // The hub refuses this; checked here too, since an OpenClaw run has no preflight to refuse it.
  if (job.harness === "openclaw" && job.profile === "research") {
    const reply = await reportStart(c, {});
    if (reply === "cancelled") return finish({ state: "cancelled", error: "cancelled before it started" });
    return finish({ state: "failed", error: "preflight: a research run is a claude run", error_kind: "preflight" });
  }
  if (job.harness !== "openclaw") {
    // Preflight: resolve and check the paths, record git state, set the workdir up, build the permission plan.
    const bin = resolveBin(c);
    // The run's own PATH (run_path included), so bwrap, socat and git are found where the run will find them.
    const env = runEnv(c.spec.run_path);
    // git blocks this process, so supervisor.alive stands still: say so, or a slow checkout reads as a dead supervisor.
    c.spool.writeAtomic("supervisor.busy", String(c.now() + SETUP_BUSY_MS));
    const setUp = () => {
      c.spool.writeAtomic("supervisor.alive", String(c.now()));
      c.spool.writeAtomic("supervisor.busy", "0");
    };
    prepared = preparePreflight(job, {
      workRoot: c.o.workRoot ?? workRoot(),
      harnessBin: bin.bin ?? null,
      harnessSearched: bin.searched,
      // Without Claude's token: a repo's git hooks get this environment.
      env: (takeClaudeToken(env), env),
      hubDirs: [configDir(), c.o.dataDir],
    });
    const pf = prepared.preflight;
    c.log(`preflight: ${pf.ok ? "ok" : pf.problems.map((p) => p.code).join(",")} strategy=${pf.strategy} writes=${pf.isolation.writes}`);
    if (!pf.ok || job.access?.check) {
      setUp();
      const reply = await reportStart(c, { preflight: pf });
      if (reply === "cancelled") return finish({ state: "cancelled", error: "cancelled before it started", preflight: pf });
      const summary = describePreflight(pf, { check: job.access?.check });
      if (!pf.ok) {
        const why = pf.problems.map((p) => `${p.code}: ${p.message}`).join("; ");
        return finish({ state: "failed", error: `preflight: ${why}`, error_kind: "preflight", final_text: summary, preflight: pf });
      }
      return finish({ state: "succeeded", final_text: summary, preflight: pf });
    }
    try {
      // hub.yaml repos keep their own workdir setup; --path runs, and any with --base, were set up by the preflight.
      ({ cwd, branch } = job.repo && !job.access?.base ? prepareWorkdir(job, c.o.workRoot, env) : { cwd: prepared.cwd, branch: prepared.branch });
    } catch (err) {
      setUp();
      c.log(`workdir: ${(err as Error).message}`);
      const reply = await reportStart(c, { preflight: pf });
      if (reply === "cancelled") return finish({ state: "cancelled", error: "cancelled before it started" });
      return finish({ state: "failed", error: (err as Error).message, error_kind: "other", preflight: pf });
    }
    if (cwd && job.profile === "edit") {
      git = (args, pinned) => defaultGit(args, undefined, { ...env, ...pinned });
      try {
        before = changesStart(git, join(c.o.workRoot ?? workRoot(), job.resume?.workdir_id ?? job.id), pf, { reply: Boolean(job.resume) });
      } catch (err) {
        c.log(`changes: ${(err as Error).message}`);
      }
    }
    setUp();
    if (!cwd) return finish({ state: "failed", error: "preflight left no working directory", error_kind: "preflight", preflight: pf });
    pf.cwd = cwd;
    if (job.harness === "antigravity") {
      const problem = antigravityWorkspaceProblem([cwd, ...(prepared.plan.antigravity?.reads ?? [])]);
      if (problem) {
        pf.ok = false;
        pf.problems.push({ code: "antigravity_policy", message: problem });
        await reportStart(c, { preflight: pf });
        return finish({ state: "failed", error: problem, error_kind: "preflight", preflight: pf });
      }
    }
    // A hub.yaml repo's worktree is made (or found again) only just above: what its .codex/ holds is
    // read here, where Codex is about to run, as the preflight does for the other runs.
    if (job.harness === "codex" && prepared.plan.ask && job.repo) {
      const problems = codexAskProblems(env.CODEX_HOME ?? join(homedir(), ".codex"), [cwd]);
      if (problems.length) {
        for (const message of problems) pf.problems.push({ code: "codex_rules", message });
        pf.ok = false;
        const reply = await reportStart(c, { preflight: pf });
        if (reply === "cancelled") return finish({ state: "cancelled", error: "cancelled before it started" });
        return finish({ state: "failed", error: `preflight: ${problems[0]}`, error_kind: "preflight", preflight: pf });
      }
    }
  }
  const sessionId = job.harness === "claude" ? (job.resume?.native_id ?? crypto.randomUUID()) : undefined;
  // The run it goes on from may have been cut off before its own cleaning up. Ahead of the report: its answer says whether the run was cancelled meanwhile.
  if (job.harness === "claude" && job.resume) await cleanSession(c, job.resume.native_id);
  const reply = await reportStart(c, {
    ...(cwd ? { cwd } : {}),
    ...(branch ? { branch } : {}),
    ...(sessionId ? { session_native_id: sessionId } : {}),
    ...(prepared ? { preflight: prepared.preflight } : {}),
  });
  if (reply === "cancelled") return finish({ state: "cancelled", error: "cancelled before it started", cwd, branch });
  if (reply === "finished" || reply === "gone" || reply === "auth") {
    return finish({ state: "cancelled", error: `not run: the hub answered ${reply}`, cwd, branch });
  }

  const out =
    job.harness === "openclaw"
      ? await runOpenClaw(c)
      : await runCli(c, cwd!, sessionId, (job.access || job.harness === "antigravity") ? prepared?.plan : job.harness === "claude" && prepared ? protectedOnly(prepared.plan, job.profile) : undefined, (job.access || job.harness === "antigravity") && prepared ? accessNote(prepared.preflight) : undefined);
  let changes: RunChanges | undefined;
  if (before && git && prepared) {
    try {
      // As for the setup: git blocks this process, and a big checkout takes a while.
      c.spool.writeAtomic("supervisor.busy", String(c.now() + SETUP_BUSY_MS));
      changes = changesEnd(git, prepared.preflight, before);
      c.spool.writeAtomic("supervisor.alive", String(c.now()));
      c.spool.writeAtomic("supervisor.busy", "0");
    } catch (err) {
      // The run's outcome matters more than this note about it.
      c.log(`changes: ${(err as Error).message}`);
    }
  }
  return finish({
    ...out,
    ...(changes ? { changes } : {}),
    cwd,
    branch,
    final_text: c.redact(out.final_text),
    error: c.redact(out.error),
    question: c.redact(out.question),
  });
}

/**
 * Runs the job in <dataDir>/runs/<id>/spec.json, records the outcome and
 * reports it. Returns the outcome, or undefined when there's no spec.
 */
export async function supervise(o: SuperviseOptions): Promise<ExitRecord | undefined> {
  const now = o.now ?? Date.now;
  const spool = new Spool(o.dataDir, o.id);
  const log = (msg: string) => {
    try {
      appendFileSync(spool.path("supervisor.log"), `${new Date(now()).toISOString()} ${msg}\n`);
    } catch {
      // spool dir gone; nothing useful to do
    }
  };
  const spec = spool.spec();
  if (!spec) {
    log("no spec.json; nothing to run");
    return undefined;
  }
  if (spool.has("reported")) return spool.exit();
  // The reconciler trusts supervisor.pid only while this keeps being rewritten (pids get reused).
  const beat = () => {
    try {
      spool.writeAtomic("supervisor.alive", String(now()));
    } catch {
      // spool dir gone
    }
  };
  beat();
  const beating = setInterval(beat, ALIVE_EVERY_MS);
  try {
    spool.writeAtomic("supervisor.pid", String(process.pid));
    return await superviseSpec(o, spool, spec, now, log);
  } finally {
    clearInterval(beating);
  }
}

async function superviseSpec(
  o: SuperviseOptions,
  spool: Spool,
  spec: SpoolSpec,
  now: () => number,
  log: (msg: string) => void,
): Promise<ExitRecord> {
  const extra = spec.redact_patterns ?? [];
  const c: Ctx = {
    spool,
    spec,
    o,
    now,
    log,
    redact: (text) => (text === undefined ? undefined : hideHubTokens(redactText(text, extra))),
  };

  let exit = spool.exit();
  if (!exit) {
    log(`supervising ${spec.job.harness} run (requested by ${spec.job.requester})`);
    try {
      exit = await execute(c);
    } catch (err) {
      log(`supervisor error: ${(err as Error).stack ?? err}`);
      exit = { state: "crashed", error: oneLine(`supervisor error: ${(err as Error).message}`, 500), finished_at: now() };
    }
    spool.writeAtomic("exit.json", JSON.stringify(exit, null, 2));
    log(`outcome: ${exit.state}${exit.error ? ` (${exit.error})` : ""}`);
    // Claude and all it started are gone. With the outcome written down, nothing is lost if this is cut off.
    if (spec.job.harness === "claude" && exit.session_native_id) await cleanSession(c, exit.session_native_id);
  }
  await reportFinish(spool, exit, o.reporter, log, o.reportDeadlineMs ?? 30 * 60_000, now);
  return exit;
}

