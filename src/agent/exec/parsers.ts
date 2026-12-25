/**
 * Incremental parsers that turn one stdout line at a time from a headless
 * `claude -p --output-format stream-json --verbose` or `codex exec --json`
 * run into a running RunObservation. See ./types.ts for the contract. Both
 * parsers are defensive by construction: push() never throws, and every
 * bounded string (`error`, `activity`) is collapsed to one line and capped
 * before it's stored, so a malformed or huge line can't leak into the
 * observation.
 */
import type { QuotaWindowWire, RunWork } from "../../shared/api.ts";
import { REFUSED_TAIL } from "./approvals.ts";
import { DEFERRED_TOOLS, type RunErrorKind, type RunObservation, type RunUsage, type StreamParser } from "./types.ts";
import { antigravityErrorHint } from "../../config/antigravity-models.ts";

const ERROR_MAX_CHARS = 500;
const ACTIVITY_MAX_CHARS = 200;

/** Collapses whitespace/newlines to single spaces, then truncates with "…" if needed. */
function boundLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** The first non-blank line of `text` (trimmed); "" if `text` has no non-blank line. */
function firstNonEmptyLine(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** A refusal, in the words of a permission system or an OS sandbox. */
const REFUSED = /permission|denied|not allowed|requires approval|operation not permitted|read-only file system|sandbox/i;
/** A tool that never got to its work: the machine or the harness is broken, not the command. */
const COULD_NOT_START = /\bspawn\b[^\n]*\b(?:ENOENT|EACCES|EPERM|UNKNOWN)\b|\bNo such tool available\b|\bNo suitable shell found\b|\bsandbox\b[^\n]{0,60}\b(?:unavailable|not available|could not start)\b|\bfailed to (?:start|spawn)\b/i;
/** `text`: a tool's error. Under "Exit code N" stands a command's own output, where only the sandbox's own launcher speaks for the machine. */
const couldNotStart = (text: string) => /^(?:Exit code \d+\s+)?bwrap: /.test(text) || (!/^Exit code \d+/.test(text) && COULD_NOT_START.test(text));
/** Calls that keep the agent's own books: they do none of the job. */
const BOOKKEEPING = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList", "ToolSearch"]);

/** Far more than is kept: secrets are taken out before it is cut to size (supervisor.ts), and half of one isn't recognised. */
const PROBLEM_MAX_CHARS = 4000;

type CallEnd = "ran" | "refused" | "failed";

/** Counts how each tool call ended; the last word on a call counts. */
class WorkCount {
  private readonly ends = new Map<string, CallEnd>();
  private problem: string | undefined;
  private noCommands = false;

  add(id: string | undefined, end: CallEnd, why?: string): void {
    this.ends.set(id ?? `#${this.ends.size}`, end);
    if (end !== "ran" && why) this.problem ??= boundLine(why, PROBLEM_MAX_CHARS) || undefined;
  }

  /** The harness said it can't run commands. */
  cannotRun(why: string): void {
    this.noCommands = true;
    this.problem ??= boundLine(why, PROBLEM_MAX_CHARS);
  }

  /** Undefined while no call has ended and nothing was said about them. */
  value(): RunWork | undefined {
    if (!this.ends.size && !this.noCommands) return undefined;
    const n = (end: CallEnd) => [...this.ends.values()].filter((e) => e === end).length;
    const [ran, refused, failed] = [n("ran"), n("refused"), n("failed")];
    return { ran, refused, failed, ...(this.noCommands ? { no_commands: true } : {}), ...(this.problem && (refused || failed || this.noCommands) ? { problem: this.problem } : {}) };
  }
}

function cloneObservation(obs: RunObservation): RunObservation {
  return {
    ...obs,
    work: obs.work ? { ...obs.work } : undefined,
    usage: obs.usage ? { ...obs.usage } : undefined,
    rateLimit: obs.rateLimit
      ? { ...obs.rateLimit, windows: obs.rateLimit.windows?.map((w) => ({ ...w })) }
      : undefined,
  };
}

/** Parses one line of stdout as a JSON object; returns undefined for anything else (including arrays). */
function parseLine(line: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  return isPlainObject(parsed) ? parsed : undefined;
}

// ---------------------------------------------------------------------------
// claude
// ---------------------------------------------------------------------------

/** `tool_use` block -> the bit of `input` worth showing next to the tool name, per tool. */
function claudeToolDetail(name: string, input: unknown): string | undefined {
  const args = isPlainObject(input) ? input : {};
  if (name === "Bash") return typeof args.command === "string" ? args.command : undefined;
  if (name === "Write" || name === "Edit" || name === "Read" || name === "NotebookEdit") {
    return typeof args.file_path === "string" ? args.file_path : undefined;
  }
  if (name === "Grep" || name === "Glob") {
    return typeof args.pattern === "string" ? args.pattern : undefined;
  }
  return undefined;
}

/** task_notification statuses that mean a background task is over. */
const TASK_ENDED = new Set(["completed", "failed", "stopped", "killed", "cancelled"]);

/** Builds a `StreamParser` for `claude -p --output-format stream-json --verbose` stdout. */
export function claudeParser(): StreamParser {
  const obs: RunObservation = { lines: 0, badLines: 0 };
  // The `error` field on an assistant line (e.g. "model_not_found") — only
  // used as an errorKind hint if the terminal `result` line doesn't already
  // give us an api_error_status to classify by.
  let rememberedError: string | undefined;
  // tool_use id -> what was attempted, so a refusal can say what it refused.
  const attempts = new Map<string, { tool: string; input: string }>();
  const denials: NonNullable<RunObservation["denials"]> = [];
  const deniedIds = new Set<string>();
  const work = new WorkCount();
  const addDenial = (id: string | undefined, tool: string, input: string, message: string, end: CallEnd | null = "refused") => {
    if (end) work.add(id, end, message);
    if (id && deniedIds.has(id)) return;
    if (id) deniedIds.add(id);
    if (denials.length < 50) denials.push({ tool, input: boundLine(input, 300) ?? "", message: boundLine(message, 500) ?? "" });
    obs.denials = denials.map((d) => ({ ...d }));
  };

  function setActivity(raw: string): void {
    const bounded = boundLine(raw, ACTIVITY_MAX_CHARS);
    if (bounded) obs.activity = bounded;
  }

  // Work the agent put off past its turn, by tool_use id: calls this turn to a tool that acts after
  // the turn (unless they errored), and background tasks (system task_started with is_backgrounded)
  // with no task_notification yet. What each tool call was, to name a background task.
  const toolDesc = new Map<string, string>();
  const deferredCalls = new Map<string, string>();
  const background = new Map<string, string>();

  function trackTool(raw: Record<string, unknown>, name: string, detail: string | undefined): void {
    if (typeof raw.id !== "string") return;
    const desc = detail ? `${name}: ${detail}` : name;
    toolDesc.set(raw.id, desc);
    if (DEFERRED_TOOLS.includes(name)) deferredCalls.set(raw.id, desc);
  }

  function handleSystem(obj: Record<string, unknown>): void {
    if (obj.subtype === "init" && typeof obj.model === "string") obs.model = obj.model;
    const id = typeof obj.tool_use_id === "string" ? obj.tool_use_id : typeof obj.task_id === "string" ? obj.task_id : undefined;
    if (!id) return;
    if (obj.subtype === "permission_denied") {
      // An answer through the --ask hook: its reason is the requester's or hub's, minus the line meant
      // for the model. Other refusals keep the wording of their tool result (handleUser).
      const why = obj.decision_reason_type === "hook" && typeof obj.decision_reason === "string" ? obj.decision_reason : undefined;
      const a = attempts.get(id);
      const said = why?.endsWith(REFUSED_TAIL) ? why.slice(0, -REFUSED_TAIL.length).trim() : why;
      if (said) addDenial(id, a?.tool ?? (typeof obj.tool_name === "string" ? obj.tool_name : "?"), a?.input ?? "", firstNonEmptyLine(said) ?? said);
      return;
    }
    if (obj.subtype === "task_started" && obj.is_backgrounded === true) {
      background.set(id, toolDesc.get(id) ?? (typeof obj.description === "string" ? obj.description : "a background task"));
    } else if (obj.subtype === "task_notification" && typeof obj.status === "string" && TASK_ENDED.has(obj.status)) {
      background.delete(id);
    }
  }

  function handleAssistant(obj: Record<string, unknown>): void {
    if (typeof obj.error === "string") rememberedError = obj.error;
    const message = obj.message;
    if (!isPlainObject(message) || !Array.isArray(message.content)) return;
    for (const raw of message.content) {
      if (!isPlainObject(raw)) continue;
      if (raw.type === "tool_use") {
        obs.worked = true;
        const name = typeof raw.name === "string" ? raw.name : "";
        const detail = claudeToolDetail(name, raw.input);
        setActivity(detail ? `${name}: ${detail}` : name);
        trackTool(raw, name, detail);
        if (typeof raw.id === "string") attempts.set(raw.id, { tool: name, input: detail ?? "" });
      } else if (raw.type === "text") {
        const line = firstNonEmptyLine(typeof raw.text === "string" ? raw.text : "");
        if (line) setActivity(line);
        // Not a sub-agent's.
        if (line && !obj.parent_tool_use_id) obs.lastText = (raw.text as string).trim();
      }
      // "thinking" blocks (and anything else) don't move the needle.
    }
  }

  function handleRateLimit(obj: Record<string, unknown>): void {
    const info = obj.rate_limit_info;
    if (!isPlainObject(info) || typeof info.status !== "string") return;
    const rateLimit: NonNullable<RunObservation["rateLimit"]> = { status: info.status };
    const resetsAt = numberOrUndefined(info.resetsAt);
    // Epoch seconds on the wire.
    if (resetsAt !== undefined && resetsAt > 0) rateLimit.resets_at = resetsAt * 1000;
    if (typeof info.rateLimitType === "string") rateLimit.window = info.rateLimitType;
    // The account-wide windows; model-specific ones (seven_day_opus...) aren't pools of their own.
    const windows: QuotaWindowWire[] = [];
    if (isPlainObject(info.unifiedWindows)) {
      for (const [key, name] of [["five_hour", "5h"], ["seven_day", "7d"]] as const) {
        const w = info.unifiedWindows[key];
        const utilization = isPlainObject(w) ? numberOrUndefined(w.utilization) : undefined;
        if (!isPlainObject(w) || utilization === undefined || !Number.isFinite(utilization)) continue;
        const at = numberOrUndefined(w.resetsAt);
        windows.push({ window: name, used_pct: Math.min(100, Math.max(0, utilization * 100)), resets_at: at !== undefined && at > 0 ? at * 1000 : null });
      }
    }
    if (windows.length) rateLimit.windows = windows;
    obs.rateLimit = rateLimit;
  }

  function claudeErrorKind(apiErrorStatus: unknown, resultText: string): RunErrorKind {
    const status = numberOrUndefined(apiErrorStatus);
    if (status === 429) return "rate_limit";
    if (status === 401 || status === 403) return "auth";
    if (status === 404) return "model";
    if (rememberedError) {
      const lower = rememberedError.toLowerCase();
      if (lower.includes("rate_limit")) return "rate_limit";
      if (lower.includes("auth") || lower.includes("login")) return "auth";
      if (lower.includes("model")) return "model";
    }
    if (/not logged in|\/login|authenticat/i.test(resultText)) return "auth";
    if (/rate limit|usage limit/i.test(resultText)) return "rate_limit";
    return "other";
  }

  // `usage`/`total_cost_usd` are populated on every `result` line, win or lose.
  function buildUsage(obj: Record<string, unknown>): RunUsage | undefined {
    const usage: RunUsage = {};
    const u = obj.usage;
    if (isPlainObject(u)) {
      const input = numberOrUndefined(u.input_tokens);
      const cacheCreation = numberOrUndefined(u.cache_creation_input_tokens);
      if (input !== undefined && cacheCreation !== undefined) usage.input_tokens = input + cacheCreation;
      else if (input !== undefined) usage.input_tokens = input;
      else if (cacheCreation !== undefined) usage.input_tokens = cacheCreation;

      const cachedRead = numberOrUndefined(u.cache_read_input_tokens);
      if (cachedRead !== undefined) usage.cached_input_tokens = cachedRead;

      const output = numberOrUndefined(u.output_tokens);
      if (output !== undefined) usage.output_tokens = output;
    }
    const cost = numberOrUndefined(obj.total_cost_usd);
    if (cost !== undefined) usage.cost_usd = cost;
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  /**
   * Refusals, from the tool results: Claude's permission denials ("requires
   * approval", "denied") and the OS sandbox's ("Operation not permitted",
   * "Read-only file system").
   */
  function handleUser(obj: Record<string, unknown>): void {
    const message = obj.message;
    if (!isPlainObject(message) || !Array.isArray(message.content)) return;
    for (const raw of message.content) {
      if (!isPlainObject(raw) || raw.type !== "tool_result") continue;
      const id = typeof raw.tool_use_id === "string" ? raw.tool_use_id : undefined;
      const a = id ? attempts.get(id) : undefined;
      if (raw.is_error !== true) {
        if (!a || !BOOKKEEPING.has(a.tool)) work.add(id, "ran");
        continue;
      }
      // A deferred tool that errored (refused, say) left nothing behind.
      if (typeof raw.tool_use_id === "string") deferredCalls.delete(raw.tool_use_id);
      const text =
        typeof raw.content === "string"
          ? raw.content
          : Array.isArray(raw.content)
            ? raw.content.map((c) => (isPlainObject(c) && typeof c.text === "string" ? c.text : "")).join(" ")
            : "";
      // A command that ran and failed ("Exit code 1") has run, even when what stopped it was a permission.
      const ran = /^Exit code \d+/.test(text);
      const refused = REFUSED.test(text);
      const end = a && BOOKKEEPING.has(a.tool) ? null : couldNotStart(text) ? "failed" : ran || !refused ? "ran" : "refused";
      if (refused) addDenial(id, a?.tool ?? "?", a?.input ?? "", firstNonEmptyLine(text) ?? text, end);
      else if (end) work.add(id, end, text);
    }
  }

  // Success/failure is judged by `is_error`, NOT `subtype` — a failed run can
  // still carry `subtype:"success"` (see the bad-model fixture).
  function handleResult(obj: Record<string, unknown>): void {
    // A resumed session can open with an empty turn answering a background task's notice: not the run's outcome.
    if (isPlainObject(obj.origin) && obj.origin.kind === "task-notification") return;
    const ok = obj.is_error !== true;
    obs.deferred = undefined;
    obs.ok = ok;
    const resultText = typeof obj.result === "string" ? obj.result : "";
    // Claude's own list of what its permission system refused.
    if (Array.isArray(obj.permission_denials)) {
      for (const d of obj.permission_denials) {
        if (!isPlainObject(d)) continue;
        const id = typeof d.tool_use_id === "string" ? d.tool_use_id : undefined;
        const tool = typeof d.tool_name === "string" ? d.tool_name : "?";
        addDenial(id, tool, claudeToolDetail(tool, d.tool_input) ?? "", "denied by the run's permission rules", BOOKKEEPING.has(tool) ? null : "refused");
      }
    }
    if (ok) {
      if (typeof obj.result === "string") obs.finalText = obj.result;
      if (deferredCalls.size > 0) obs.deferred = [...deferredCalls.values()].join("; ");
      else if (background.size > 0) obs.deferred = `background: ${[...background.values()].join("; ")}`;
    } else {
      obs.error = boundLine(resultText, ERROR_MAX_CHARS);
      obs.errorKind = claudeErrorKind(obj.api_error_status, resultText);
    }
    const usage = buildUsage(obj);
    if (usage) obs.usage = usage;
    // The next turn starts fresh; a background task still running carries over.
    deferredCalls.clear();
  }

  return {
    push(line: string): void {
      const stripped = line.replace(/[\r\n]+$/, "");
      if (stripped.trim() === "") return;
      obs.lines++;
      const parsed = parseLine(stripped);
      if (!parsed) {
        obs.badLines++;
        return;
      }
      if (obs.sessionNativeId === undefined && typeof parsed.session_id === "string") {
        obs.sessionNativeId = parsed.session_id;
      }
      const type = parsed.type;
      if (type === "system") {
        handleSystem(parsed);
      } else if (type === "assistant") {
        handleAssistant(parsed);
      } else if (type === "rate_limit_event") {
        handleRateLimit(parsed);
      } else if (type === "user") {
        handleUser(parsed);
      } else if (type === "result") {
        handleResult(parsed);
      }
      // Everything else (user/tool_result echoes, other system subtypes,
      // unrecognized types) is ignored — the result/rate_limit/assistant
      // lines above are the only ones that carry observable state.
    },
    observe(): RunObservation {
      return cloneObservation({ ...obs, work: work.value() });
    },
  };
}

// ---------------------------------------------------------------------------
// codex
// ---------------------------------------------------------------------------

/**
 * A codex error `message` is sometimes itself a JSON-encoded API error body
 * (`{"status":400,"error":{"message":"..."}}`); sometimes it's a plain
 * string. Extracts the human text and, when present, the HTTP status.
 */
function extractCodexError(raw: string): { text: string; status?: number } {
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      const inner = parsed.error;
      const innerMessage = isPlainObject(inner) && typeof inner.message === "string" ? inner.message : undefined;
      const topMessage = typeof parsed.message === "string" ? parsed.message : undefined;
      const text = innerMessage ?? topMessage;
      const status = numberOrUndefined(parsed.status);
      if (text !== undefined) return { text, status };
    }
  } catch {
    // not JSON - the raw string is already the human text
  }
  return { text: raw };
}

function codexErrorKind(text: string, status: number | undefined): RunErrorKind {
  if (status === 429 || /rate limit|usage limit|too many requests/i.test(text)) return "rate_limit";
  if (status === 401 || status === 403 || /unauthori[sz]ed|not logged in|log ?in (required|again)|authenticat|invalid api key|token (expired|revoked)/i.test(text)) return "auth";
  if (/model/i.test(text) && (status === 400 || status === 404 || /not (supported|found)/i.test(text))) {
    return "model";
  }
  return "other";
}

/** Builds a `StreamParser` for `codex exec --json` stdout. */
export function codexParser(): StreamParser {
  const obs: RunObservation = { lines: 0, badLines: 0 };
  let lastAgentMessage: string | undefined;
  // Once a turn.failed is seen, no later turn.completed may flip ok back to true.
  let turnFailed = false;
  const work = new WorkCount();

  /** How a finished item ended. Codex gives a command that never started the exit code -1, or none. */
  function countItem(item: Record<string, unknown>): void {
    const id = typeof item.id === "string" ? item.id : undefined;
    const declined = item.status === "declined";
    const failed = item.status === "failed";
    const err = isPlainObject(item.error) ? item.error.message : undefined;
    switch (item.type) {
      case "command_execution": {
        const why = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
        const started = typeof item.exit_code === "number" && item.exit_code !== -1;
        work.add(id, declined ? "refused" : failed && !started ? "failed" : "ran", firstNonEmptyLine(why));
        break;
      }
      case "mcp_tool_call":
        // A tool that ran and answered with an error is "failed" too, with no `error` of its own.
        work.add(id, declined || (typeof err === "string" && /\b(rejected|declined|cancell?ed|denied)\b/i.test(err)) ? "refused" : failed && typeof err === "string" ? "failed" : "ran", typeof err === "string" ? err : undefined);
        break;
      case "file_change":
      case "collab_tool_call":
        work.add(id, declined ? "refused" : failed ? "failed" : "ran", item.type === "file_change" ? "an edit couldn't be applied" : "a call to another agent failed");
        break;
      case "web_search":
        work.add(id, "ran");
        break;
      default:
        break; // messages, reasoning, its to-do list, warnings
    }
  }

  function setActivity(raw: string): void {
    const bounded = boundLine(raw, ACTIVITY_MAX_CHARS);
    if (bounded) obs.activity = bounded;
  }

  function applyError(text: string, status: number | undefined): void {
    obs.error = boundLine(text, ERROR_MAX_CHARS);
    obs.errorKind = codexErrorKind(text, status);
  }

  function handleItem(item: unknown, phase: "started" | "completed"): void {
    if (!isPlainObject(item)) return;
    if (item.type !== "error") obs.worked = true;
    if (phase === "completed") countItem(item);
    if (item.type === "command_execution" && typeof item.command === "string") {
      setActivity(`$ ${item.command}`);
    } else if (phase === "completed" && item.type === "agent_message") {
      const text = typeof item.text === "string" ? item.text : "";
      lastAgentMessage = text;
      const line = firstNonEmptyLine(text);
      if (line) setActivity(line);
    } else if (phase === "completed" && item.type === "error") {
      // Non-fatal: codex has been seen to log one of these ahead of the
      // real turn.failed. It's surfaced as progress text only.
      const message = typeof item.message === "string" ? item.message : "";
      setActivity(`warning: ${message}`);
      // Codex says so at the start when its command runner is missing. "Falling back" is the other case: commands still work.
      const cannot = /^Code Mode is unavailable because (.*?)\. Code mode will fail closed/is.exec(message);
      if (cannot) work.cannotRun(cannot[1]!);
    }
  }

  function handleTurnCompleted(obj: Record<string, unknown>): void {
    if (!turnFailed) obs.ok = true;
    if (lastAgentMessage !== undefined) obs.finalText = lastAgentMessage;
    const u = obj.usage;
    if (isPlainObject(u)) {
      const usage: RunUsage = {};
      const input = numberOrUndefined(u.input_tokens);
      if (input !== undefined) usage.input_tokens = input;
      const cached = numberOrUndefined(u.cached_input_tokens);
      if (cached !== undefined) usage.cached_input_tokens = cached;
      const output = numberOrUndefined(u.output_tokens);
      if (output !== undefined) usage.output_tokens = output;
      if (Object.keys(usage).length > 0) obs.usage = usage;
    }
  }

  function handleTurnFailed(obj: Record<string, unknown>): void {
    turnFailed = true;
    obs.ok = false;
    const err = obj.error;
    const message = isPlainObject(err) && typeof err.message === "string" ? err.message : "";
    const { text, status } = extractCodexError(message);
    applyError(text, status);
  }

  return {
    push(line: string): void {
      const stripped = line.replace(/[\r\n]+$/, "");
      if (stripped.trim() === "") return;
      obs.lines++;
      const parsed = parseLine(stripped);
      if (!parsed) {
        obs.badLines++;
        return;
      }
      const type = parsed.type;
      if (type === "thread.started") {
        if (obs.sessionNativeId === undefined && typeof parsed.thread_id === "string") {
          obs.sessionNativeId = parsed.thread_id;
        }
      } else if (type === "item.started") {
        handleItem(parsed.item, "started");
      } else if (type === "item.completed") {
        handleItem(parsed.item, "completed");
      } else if (type === "turn.completed") {
        handleTurnCompleted(parsed);
      } else if (type === "turn.failed") {
        handleTurnFailed(parsed);
      } else if (type === "error") {
        // A stream-level error not (yet) tied to a turn.failed: remember it
        // — `ok` is left untouched, so the caller can still decide based on
        // the process exit code if the stream ends here.
        const message = typeof parsed.message === "string" ? parsed.message : "";
        const { text, status } = extractCodexError(message);
        applyError(text, status);
      }
      // "turn.started" and any other/unrecognized type are ignored.
    },
    observe(): RunObservation {
      return cloneObservation({ ...obs, work: work.value() });
    },
  };
}

/** `agy --input-format stream-json --output-format stream-json`. Only result is authoritative. */
export function antigravityParser(): StreamParser {
  const obs: RunObservation = { lines: 0, badLines: 0 };
  const completed = new Set<number>();
  const work = new WorkCount();
  const usage: RunUsage = {};
  const denials: NonNullable<RunObservation["denials"]> = [];
  let failed = false;
  function addUsage(raw: unknown, sum: boolean): void {
    if (!isPlainObject(raw)) return;
    for (const [wire, key] of [["input_tokens", "input_tokens"], ["output_tokens", "output_tokens"], ["cache_read_tokens", "cached_input_tokens"]] as const) {
      const n = raw[wire];
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) usage[key] = (sum ? usage[key] ?? 0 : 0) + n;
    }
    if (Object.keys(usage).length) obs.usage = { ...usage };
  }
  return {
    push(line: string): void {
      if (!line.trim()) return;
      obs.lines++;
      const obj = parseLine(line);
      if (!obj) { obs.badLines++; return; }
      if (typeof obj.conversation_id === "string" && obj.conversation_id) obs.sessionNativeId = obj.conversation_id;
      if (obj.event === "init" && isPlainObject(obj.init) && typeof obj.init.model === "string") obs.model = obj.init.model;
      if (obj.event === "step_update" && isPlainObject(obj.step_update)) {
        const step = obj.step_update;
        if (step.step_type === "tool") {
          obs.worked = true;
          const info = isPlainObject(step.tool_info) ? step.tool_info : {};
          const tool = typeof step.tool_name === "string" ? step.tool_name : typeof info.name === "string" ? info.name : "tool";
          const args = isPlainObject(info.parameters) ? info.parameters : {};
          const input = [args.CommandLine, args.TargetFile, args.AbsolutePath, args.DirectoryPath, args.SearchPath].find((v) => typeof v === "string") as string | undefined;
          obs.activity = boundLine(`${tool}${input ? `: ${input}` : ""}`, ACTIVITY_MAX_CHARS);
          const error = isPlainObject(info.error) ? info.error.message : info.error;
          const message = typeof error === "string" ? error : typeof info.output === "string" ? info.output : "";
          const refused = /permission|denied|not allowed|requires approval/i.test(message);
          if (step.state === "DONE" || step.state === "ERROR") {
            const id = typeof step.step_index === "number" ? `step ${step.step_index}` : undefined;
            // What a call that worked printed is its result, whatever it says.
            const bad = step.state === "ERROR" || typeof error === "string";
            work.add(id, !bad ? "ran" : couldNotStart(message) ? "failed" : refused ? "refused" : "ran", firstNonEmptyLine(message));
          }
          if (refused && denials.length < 50) {
            const denial = { tool, input: boundLine(input ?? "", 300) ?? "", message: boundLine(message, 500) ?? "" };
            if (!denials.some((d) => d.tool === denial.tool && d.input === denial.input && d.message === denial.message)) denials.push(denial);
            obs.denials = denials.map((d) => ({ ...d }));
          }
        } else if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
          const text = firstNonEmptyLine(step.text_delta);
          if (text) obs.activity = boundLine(text, ACTIVITY_MAX_CHARS);
        }
        // Results on resumed conversations have cumulative counters. Completed steps measure this process's turn.
        if (step.state === "DONE" && typeof step.step_index === "number" && !completed.has(step.step_index) && isPlainObject(step.usage)) {
          completed.add(step.step_index);
          addUsage(step.usage, true);
        }
      }
      const result = obj.event === "result" && isPlainObject(obj.result) ? obj.result : typeof obj.status === "string" ? obj : undefined;
      if (!result || failed) return;
      if (typeof result.conversation_id === "string" && result.conversation_id) obs.sessionNativeId = result.conversation_id;
      if (!completed.size) addUsage(result.usage, false);
      if (typeof result.response === "string") obs.finalText = result.response;
      if (result.status === "SUCCESS" && !failed) obs.ok = true;
      else if (result.status === "WAITING" && !failed) {
        obs.ok = true;
        obs.needsInput = obs.finalText || "Antigravity is waiting for input";
      } else {
        failed = true;
        obs.ok = false;
        const error = typeof result.error === "string" ? result.error : `Antigravity ended with status ${String(result.status)}`;
        const hint = antigravityErrorHint(error);
        obs.error = boundLine(hint ? `${error} (${hint})` : error, ERROR_MAX_CHARS);
        obs.errorKind = /invalid model|unknown model|model .*not (recognized|found|supported)/i.test(error) ? "model" : codexErrorKind(error, undefined);
      }
    },
    observe(): RunObservation { return { ...cloneObservation({ ...obs, work: work.value() }), denials: obs.denials?.map((d) => ({ ...d })) }; },
  };
}
