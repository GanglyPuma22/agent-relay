/**
 * Client for the "openclaw-delegated-sessions" stdio helper: for each
 * operation, spawn `<node> <script>` with one JSON request on stdin; it
 * prints one JSON response on stdout and exits (diagnostics go to stderr).
 * See the helper's own `references/protocol.md` for the full protocol; this
 * client only ever sends `dispatch`, `check`, `cancel`, and `doctor`.
 *
 * The default transport shells out via `Bun.spawn`; tests inject a fake
 * `SpawnImpl` so nothing here ever touches a real process or OpenClaw.
 */
import { takeClaudeToken } from "../../shared/claude-token.ts";
import { delimiter } from "node:path";

const PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 60_000;
const STDERR_TAIL_CHARS = 300;

/** Run states the helper's own service layer can report (see service.mjs `TERMINAL_RUN_STATES`). */
export type OpenClawState =
  | "preparing"
  | "accepted"
  | "running"
  | "unknown"
  | "completed"
  | "failed"
  | "cancelled"
  | "dispatch_failed";

const TERMINAL_STATES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "dispatch_failed"]);

const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/**
 * Raised for any helper interaction that didn't produce a usable protocol
 * result: a protocol-level error the helper itself returned (`code`/
 * `retryable` copied straight from its response), or a transport failure
 * (`code: "HELPER_FAILED"`) when the helper couldn't be reached or its
 * output couldn't be trusted. Also raised locally (`code:
 * "VALIDATION_FAILED"`, never retryable) when a caller-supplied value can't
 * be sent to the helper at all, so no process is spawned for it.
 */
export class DelegatedSessionsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "DelegatedSessionsError";
  }
}

export interface DelegatedSessionsOptions {
  /** Absolute path to the node binary used to run the helper script. */
  node: string;
  /** Absolute path to openclaw-delegated-sessions.mjs. */
  script: string;
  /** Prepended to the child's PATH (ahead of the parent's own PATH) so the helper can find the gateway's own `openclaw` CLI. */
  pathPrefix?: string;
  /** Per-call timeout; the child is killed if it runs longer. Default 60s. */
  timeoutMs?: number;
}

/** What a spawned child produced, whether or not it finished within the timeout. */
export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Injectable transport: given argv and per-call stdin/env/timeout, run the child and collect its output. */
export type SpawnImpl = (
  argv: string[],
  opts: { stdin: string; env: Record<string, string>; timeoutMs: number },
) => Promise<SpawnResult>;

/** A `check` result, normalized from the helper's session/run envelope. */
export interface OpenClawCheck {
  reference: string;
  /** Pass through unrecognized future states as-is rather than coercing them. */
  state: OpenClawState | string;
  /** True for completed | failed | cancelled | dispatch_failed. */
  terminal: boolean;
  lastErrorCode: string | null;
  /** Text blocks of `result.lastMessage` joined with "\n"; only set once a result is present. */
  finalText?: string;
  provider?: string;
  model?: string;
}

interface HelperErrorPayload {
  code: string;
  message: string;
  retryable: boolean;
  details?: unknown;
}

interface HelperResponse {
  protocolVersion: number;
  requestId: string;
  ok: boolean;
  operation?: string;
  result: unknown;
  error: HelperErrorPayload | null;
}

interface HelperCheckResult {
  displayNumber?: number | string;
  state: string;
  lastErrorCode: string | null;
  result: {
    messageCount?: number;
    lastMessage?: unknown;
    provider?: string;
    model?: string;
    timestamp?: number;
  } | null;
  resultPending?: boolean;
}

/**
 * Translate a hub-facing model choice into the helper's `dispatch`/
 * `follow_up` model-selection fields (see protocol.md "Model selection").
 * `undefined`/""/"default" and the two named shortcuts pass straight
 * through; anything containing "/" is an explicit `provider/model` pair,
 * split at the FIRST "/" (a model id may itself contain further "/"s);
 * any other bare word is rejected up front so the helper never has to.
 */
export function modelIntent(
  model: string | undefined,
): { requestedMode: "default" | "fast" | "deepseek"; provider?: string; model?: string } {
  if (model === undefined || model === "" || model === "default") return { requestedMode: "default" };
  if (model === "fast") return { requestedMode: "fast" };
  if (model === "deepseek") return { requestedMode: "deepseek" };

  const slash = model.indexOf("/");
  if (slash >= 0) {
    const provider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    if (!PROVIDER_PATTERN.test(provider) || !MODEL_PATTERN.test(modelId)) {
      throw new DelegatedSessionsError(
        "VALIDATION_FAILED",
        `invalid provider/model pair "${model}": provider must match ${PROVIDER_PATTERN} and model must match ${MODEL_PATTERN}`,
        false,
      );
    }
    return { requestedMode: "default", provider, model: modelId };
  }

  throw new DelegatedSessionsError(
    "VALIDATION_FAILED",
    `unrecognized model "${model}": use "default", "fast", "deepseek", or an explicit "provider/model" pair`,
    false,
  );
}

/** Trim and cut to 120 chars; never empty (falls back to "hub run"). */
function clampTitle(raw: string): string {
  const cut = raw.trim().slice(0, 120);
  return cut.length > 0 ? cut : "hub run";
}

/** Trim and cut to 500 chars; falls back to the (already-clamped) title if empty. */
function clampSummary(raw: string, title: string): string {
  const cut = raw.trim().slice(0, 500);
  return cut.length > 0 ? cut : title;
}

/** Trim, drop empties, cut each to 80 chars, keep at most 20. */
function clampKeywords(raw: string[]): string[] {
  const out: string[] = [];
  for (const keyword of raw) {
    const trimmed = keyword.trim();
    if (trimmed.length === 0) continue;
    out.push(trimmed.slice(0, 80));
    if (out.length === 20) break;
  }
  return out;
}

/** Last non-empty line of stdout, trimmed; the helper prints exactly one response line, but tolerate stray leading output. */
function lastNonEmptyLine(text: string): string | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/** At most the last STDERR_TAIL_CHARS of stderr, collapsed to a single line. */
function stderrTail(stderr: string): string {
  const clipped = stderr.length > STDERR_TAIL_CHARS ? stderr.slice(-STDERR_TAIL_CHARS) : stderr;
  return clipped.replace(/\s+/g, " ").trim();
}

/** `result.lastMessage` may be a plain string, or an array of blocks of which only `{type:"text"}` ones count. */
function extractFinalText(lastMessage: unknown): string | undefined {
  if (typeof lastMessage === "string") return lastMessage;
  if (!Array.isArray(lastMessage)) return undefined;
  const texts = lastMessage
    .filter((block): block is { type: string; text: string } => {
      return (
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      );
    })
    .map((block) => block.text);
  return texts.length > 0 ? texts.join("\n") : undefined;
}

/** Default transport: pipe stdin, collect stdout/stderr, kill the child if it outruns `timeoutMs`. */
export async function defaultSpawn(
  argv: string[],
  opts: { stdin: string; env: Record<string, string>; timeoutMs: number },
): Promise<SpawnResult> {
  const proc = Bun.spawn(argv, {
    env: opts.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // The timeout covers the whole call, stdin included, and doesn't wait on
  // pipes a stuck helper (or anything it started) may hold open.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, 2_000);
      resolve("timeout");
    }, opts.timeoutMs);
  });
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  const finished = (async (): Promise<SpawnResult> => {
    try {
      proc.stdin.write(opts.stdin);
      await proc.stdin.end();
    } catch {
      // it exited without reading its input; the exit code tells the rest
    }
    const [out, err, code] = await Promise.all([stdout, stderr, proc.exited]);
    return { code, stdout: out, stderr: err, timedOut: false };
  })();
  finished.catch(() => {});
  try {
    const first = await Promise.race([finished, deadline]);
    if (first !== "timeout") return first;
    const late = await Promise.race([finished.catch(() => undefined), Bun.sleep(3_000).then(() => undefined)]);
    return { code: late?.code ?? null, stdout: late?.stdout ?? "", stderr: late?.stderr ?? "", timedOut: true };
  } finally {
    clearTimeout(timer);
  }
}

/** Talks to one openclaw-delegated-sessions helper process per call; no state is kept between calls. */
export class DelegatedSessionsClient {
  constructor(
    private readonly opts: DelegatedSessionsOptions,
    private readonly spawnImpl: SpawnImpl = defaultSpawn,
  ) {}

  /**
   * Send one request, verify the response is actually an answer to it, and
   * return its `result` (or throw). Every failure mode short of a matched
   * `ok:true` response becomes a `DelegatedSessionsError`; the prompt is
   * never part of any thrown message (only the exit code and a bounded,
   * single-line stderr tail are).
   */
  private async call(operation: string, payload: Record<string, unknown>): Promise<unknown> {
    const requestId = crypto.randomUUID();
    const request = { protocolVersion: PROTOCOL_VERSION, requestId, operation, payload };

    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    takeClaudeToken(env);
    if (this.opts.pathPrefix) {
      env.PATH = `${this.opts.pathPrefix}${delimiter}${env.PATH ?? ""}`;
    }
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const spawned = await this.spawnImpl([this.opts.node, this.opts.script], {
      stdin: JSON.stringify(request),
      env,
      timeoutMs,
    });

    if (spawned.timedOut) {
      throw new DelegatedSessionsError(
        "HELPER_FAILED",
        `openclaw-delegated-sessions helper timed out after ${timeoutMs}ms (exit ${spawned.code}): ${stderrTail(spawned.stderr)}`,
        true,
      );
    }

    const line = lastNonEmptyLine(spawned.stdout);
    let parsed: HelperResponse | undefined;
    if (line !== undefined) {
      try {
        parsed = JSON.parse(line) as HelperResponse;
      } catch {
        parsed = undefined;
      }
    }

    if (parsed === undefined) {
      // A non-zero (or signal-killed) exit alongside unparseable stdout is a
      // process-level failure worth retrying; a clean exit that still didn't
      // produce JSON means the helper itself is broken, not transient.
      const retryable = spawned.code !== 0;
      throw new DelegatedSessionsError(
        "HELPER_FAILED",
        `openclaw-delegated-sessions helper produced no parseable response (exit ${spawned.code}): ${stderrTail(spawned.stderr)}`,
        retryable,
      );
    }

    if (parsed.protocolVersion !== PROTOCOL_VERSION || parsed.requestId !== requestId) {
      throw new DelegatedSessionsError(
        "HELPER_FAILED",
        `openclaw-delegated-sessions helper returned a mismatched response (exit ${spawned.code}): ${stderrTail(spawned.stderr)}`,
        false,
      );
    }

    if (!parsed.ok) {
      const error = parsed.error ?? { code: "INTERNAL_ERROR", message: "helper reported failure with no error detail", retryable: false };
      throw new DelegatedSessionsError(error.code, error.message, Boolean(error.retryable));
    }

    return parsed.result;
  }

  /**
   * Start a run. Inputs are clamped/sanitized to the helper's documented
   * limits so it never rejects them for length (the prompt is the one
   * exception: out-of-range prompts are rejected here rather than
   * truncated). `noMessageTool` maps to the helper's `smokeTest` flag,
   * which only removes the agent's messaging tool.
   */
  async dispatch(p: {
    title: string;
    summary: string;
    keywords: string[];
    prompt: string;
    model?: string;
    noMessageTool?: boolean;
  }): Promise<{ reference: string; state: string }> {
    if (p.prompt.length < 1 || p.prompt.length > 100_000) {
      throw new DelegatedSessionsError(
        "VALIDATION_FAILED",
        `prompt must be 1-100000 characters (got ${p.prompt.length})`,
        false,
      );
    }
    const mode = modelIntent(p.model);
    const title = clampTitle(p.title);

    const payload: Record<string, unknown> = {
      title,
      summary: clampSummary(p.summary, title),
      keywords: clampKeywords(p.keywords),
      prompt: p.prompt,
      requestedMode: mode.requestedMode,
    };
    if (mode.provider !== undefined && mode.model !== undefined) {
      payload.provider = mode.provider;
      payload.model = mode.model;
    }
    if (p.noMessageTool) payload.smokeTest = true;

    const result = (await this.call("dispatch", payload)) as { displayNumber: number | string; state: string };
    return { reference: String(result.displayNumber), state: result.state };
  }

  /**
   * A new turn in an existing delegated session (the helper's `follow_up`).
   * The reference stays the same; `check` then tracks the new turn.
   */
  async followUp(p: { reference: string; prompt: string; model?: string; noMessageTool?: boolean }): Promise<{ reference: string; state: string }> {
    if (p.prompt.length < 1 || p.prompt.length > 100_000) {
      throw new DelegatedSessionsError("VALIDATION_FAILED", `prompt must be 1-100000 characters (got ${p.prompt.length})`, false);
    }
    const mode = modelIntent(p.model);
    const payload: Record<string, unknown> = { reference: p.reference, prompt: p.prompt, requestedMode: mode.requestedMode };
    if (mode.provider !== undefined && mode.model !== undefined) {
      payload.provider = mode.provider;
      payload.model = mode.model;
    }
    if (p.noMessageTool) payload.smokeTest = true;
    const result = (await this.call("follow_up", payload)) as { displayNumber?: number | string; state?: string; ambiguous?: boolean };
    if (result.ambiguous) {
      throw new DelegatedSessionsError("AMBIGUOUS_REFERENCE", `OpenClaw reference ${p.reference} matches more than one session`, false);
    }
    return { reference: String(result.displayNumber ?? p.reference), state: String(result.state ?? "unknown") };
  }

  /** Poll a run's state; `finalText`/`provider`/`model` are only present once the helper reports a result. */
  async check(reference: string): Promise<OpenClawCheck> {
    const raw = (await this.call("check", { reference })) as HelperCheckResult;
    const out: OpenClawCheck = {
      reference,
      state: raw.state,
      terminal: TERMINAL_STATES.has(raw.state),
      lastErrorCode: raw.lastErrorCode ?? null,
    };
    if (raw.result) {
      const finalText = extractFinalText(raw.result.lastMessage);
      if (finalText !== undefined) out.finalText = finalText;
      if (typeof raw.result.provider === "string") out.provider = raw.result.provider;
      if (typeof raw.result.model === "string") out.model = raw.result.model;
    }
    return out;
  }

  /** Request cancellation of a run; throws if the helper couldn't confirm it. */
  async cancel(reference: string): Promise<void> {
    await this.call("cancel", { reference });
  }

  /** Transport/environment preflight (node version, database, gateway reachability). */
  async doctor(): Promise<Record<string, unknown>> {
    return (await this.call("doctor", {})) as Record<string, unknown>;
  }
}
