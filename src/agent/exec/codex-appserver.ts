/**
 * Mode "ask" on a Codex run: `codex app-server` instead of `codex exec`, because only the app-server
 * protocol lets Codex stop and put a question to the client that started it.
 *
 * The protocol is newline-delimited JSON-RPC over the server's stdio. The client says `initialize`,
 * starts or resumes a thread, starts a turn with the prompt, and then listens: notifications report
 * what the turn does, and a *request* from the server (`item/commandExecution/requestApproval`,
 * `item/fileChange/requestApproval`) waits for the client's reply. A decline lets the turn go on. Only commands are put to the
 * requester; every patch request is declined here (see patchQuestion).
 *
 * This file is the protocol only: a JSON-RPC client, and a session that runs one hub job through it.
 * What the session learns it reports as the events `codex exec --json` prints, so the supervisor's
 * parser, spool log and progress reports work unchanged, and what it is asked it hands to
 * `onApproval`, which is the relay's question source (supervisor.ts).
 *
 * Protocol types are minimal and local: only what is read is typed, and a notification this version
 * doesn't know is ignored.
 */
import type { RunUsage } from "./types.ts";
import type { HookAnswer, HookQuestion } from "./approvals.ts";
import { codexParser } from "./parsers.ts";
import type { RunObservation } from "./types.ts";

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A JSON-RPC error: the server's reply to a request, or one this client sends back for a request it won't take. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RpcHandlers {
  notification(method: string, params: Json): void;
  /** A request from the server; the result is the reply, a throw an error reply. */
  request(method: string, params: Json): Promise<unknown>;
}

/** JSON-RPC over lines: request ids, the pending map, notifications and requests from the server. */
export class JsonRpc {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> | undefined }>();
  private closed: Error | undefined;
  /** Lines that weren't a JSON-RPC message. */
  badLines = 0;

  constructor(
    private readonly write: (line: string) => void,
    private readonly handlers: RpcHandlers,
  ) {}

  private send(message: Json): void {
    this.write(JSON.stringify(message));
  }

  request(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer in ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve: (v) => resolve(isObj(v) ? v : {}), reject, timer });
      try {
        this.send({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params?: Json): void {
    this.send(params ? { method, params } : { method });
  }

  /** One line from the server. Anything that isn't a message is counted and dropped. */
  feed(line: string): void {
    if (!line.trim()) return;
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      this.badLines++;
      return;
    }
    if (!isObj(m)) {
      this.badLines++;
      return;
    }
    const method = str(m.method);
    const params = isObj(m.params) ? m.params : {};
    const id = m.id;
    if (method && id !== undefined && id !== null) {
      void this.answer(id, method, params);
    } else if (method) {
      try {
        this.handlers.notification(method, params);
      } catch {
        // a notification this client can't make sense of is not worth stopping for
      }
    } else if (typeof id === "number") {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (isObj(m.error)) p.reject(new RpcError(num(m.error.code), str(m.error.message) ?? "the server refused the request"));
      else p.resolve(m.result);
    } else {
      this.badLines++;
    }
  }

  private async answer(id: unknown, method: string, params: Json): Promise<void> {
    try {
      const result = await this.handlers.request(method, params);
      this.send({ id, result });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : -32603;
      try {
        this.send({ id, error: { code, message: (err as Error).message } });
      } catch {
        // the server is gone
      }
    }
  }

  /** The server is gone: every request still waiting fails. */
  close(why: string): void {
    this.closed = new Error(why);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(this.closed);
      this.pending.delete(id);
    }
  }
}

export interface AppServerIO {
  write(line: string): void;
  /** Ends the server's stdin: it exits when its input closes. */
  end(): void;
}

export interface CodexJob {
  cwd: string;
  prompt: string;
  sandbox: "read-only" | "workspace-write";
  model?: string;
  effort?: string;
  /** A reply: the thread to continue. */
  resumeThreadId?: string;
}

export interface SessionOptions {
  io: AppServerIO;
  /** What Codex does, as the lines `codex exec --json` would print (the supervisor's parser reads them). */
  onEvent?: (line: string) => void;
  onSession?: (threadId: string) => void;
  /** Codex asks to run something outside its sandbox. Resolves when the requester has answered. */
  onApproval: (q: HookQuestion) => Promise<HookAnswer>;
  /** Aborted: the turn is interrupted, and given `graceMs` to say so. */
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  graceMs?: number;
}

export interface AppServerOutcome {
  status: "completed" | "failed" | "interrupted" | "server_gone";
  threadId?: string;
  ok?: boolean;
  finalText?: string;
  usage?: RunUsage;
  error?: string;
  errorKind?: RunObservation["errorKind"];
  lines: number;
  badLines: number;
}

/** Notifications that carry no information the run uses, left out of the connection. */
const OPT_OUT = [
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "mcpServer/startupStatus/updated",
];

/** One hub job through `codex app-server`. Feed it the server's lines; `run` resolves when the turn is over. */
export class CodexAppServerSession {
  private readonly rpc: JsonRpc;
  private readonly parser = codexParser();
  private threadId: string | undefined;
  private turnId: string | undefined;
  private usage = { input: 0, cached: 0, output: 0 };
  private lastMessage: { text: string } | undefined;
  private emittedMessage: string | undefined;
  private over: ((o: AppServerOutcome["status"]) => void) | undefined;
  private aborted = false;
  private grace: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly o: SessionOptions) {
    this.rpc = new JsonRpc((line) => o.io.write(line), {
      notification: (m, p) => this.notification(m, p),
      request: (m, p) => this.serverRequest(m, p),
    });
  }

  feed(line: string): void {
    this.rpc.feed(line);
  }

  /** The server process ended (its stdout closed or it exited). */
  serverGone(): void {
    this.rpc.close("codex app-server ended before the turn did");
    this.over?.("server_gone");
  }

  private emit(event: Json): void {
    const line = JSON.stringify(event);
    this.parser.push(line);
    this.o.onEvent?.(line);
  }

  private outcome(status: AppServerOutcome["status"]): AppServerOutcome {
    const seen = this.parser.observe();
    return {
      status,
      threadId: this.threadId,
      ok: seen.ok,
      finalText: seen.finalText,
      usage: seen.usage,
      error: seen.error,
      errorKind: seen.errorKind,
      lines: seen.lines,
      badLines: this.rpc.badLines,
    };
  }

  async run(job: CodexJob): Promise<AppServerOutcome> {
    const ended = new Promise<AppServerOutcome["status"]>((resolve) => {
      this.over = resolve;
    });
    const onAbort = () => void this.abort();
    if (this.o.signal?.aborted) this.aborted = true;
    else this.o.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.start(job);
      // The turn is under way (or the abort came first): wait for how it ends.
      // Aborted before there was a turn to interrupt: there is nothing to wait for.
      if (this.aborted) this.turnId ? void this.abort() : this.over?.("interrupted");
      const status = await ended;
      return this.outcome(status);
    } catch (err) {
      const message = (err as Error).message;
      // The server went away, or a request failed: a failure the parser can classify, unless it just vanished.
      if (/ended before the turn did/.test(message)) return this.outcome("server_gone");
      this.emit({ type: "turn.failed", error: { message } });
      return this.outcome("failed");
    } finally {
      clearTimeout(this.grace);
      this.o.signal?.removeEventListener("abort", onAbort);
      this.o.io.end();
    }
  }

  private async start(job: CodexJob): Promise<void> {
    const t = this.o.requestTimeoutMs ?? 60_000;
    await this.rpc.request(
      "initialize",
      { clientInfo: { name: "hub", title: null, version: "1" }, capabilities: { optOutNotificationMethods: OPT_OUT } },
      t,
    );
    this.rpc.notify("initialized");
    const config = job.effort ? { model_reasoning_effort: job.effort } : null;
    const params: Json = {
      cwd: job.cwd,
      sandbox: job.sandbox,
      // The requester answers, not Codex's own reviewer (which the user's config may turn on).
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      ...(job.model ? { model: job.model } : {}),
      ...(config ? { config } : {}),
    };
    const res = job.resumeThreadId
      ? await this.rpc.request("thread/resume", { ...params, threadId: job.resumeThreadId }, t)
      : await this.rpc.request("thread/start", { ...params, ephemeral: false }, t);
    // What the thread really runs with: a server that ignored either setting would let Codex's own
    // reviewer (or nobody) answer, and no question would reach hub. Nothing is started then.
    if (res.approvalPolicy !== "on-request" || res.approvalsReviewer !== "user") {
      throw new Error(`codex app-server started the thread with approvals ${JSON.stringify(res.approvalPolicy ?? null)} reviewed by ${JSON.stringify(res.approvalsReviewer ?? null)}, so it would not ask hub; the run was not started`);
    }
    const thread = isObj(res.thread) ? res.thread : {};
    this.threadId = str(thread.id) ?? job.resumeThreadId;
    if (!this.threadId) throw new Error("codex app-server started no thread");
    this.emit({ type: "thread.started", thread_id: this.threadId });
    this.o.onSession?.(this.threadId);
    if (this.aborted) return;
    const turn = await this.rpc.request(
      "turn/start",
      { threadId: this.threadId, input: [{ type: "text", text: job.prompt, text_elements: [] }], ...(job.effort ? { effort: job.effort } : {}) },
      t,
    );
    if (!this.turnId && isObj(turn.turn)) this.turnId = str(turn.turn.id);
  }

  /** Interrupts the turn, and stops waiting for its end after the grace period. */
  private async abort(): Promise<void> {
    this.aborted = true;
    this.grace ??= setTimeout(() => this.over?.("interrupted"), this.o.graceMs ?? 10_000);
    // Before the turn has an id there is nothing to interrupt yet: `turn/started` asks again.
    if (!this.threadId) return void this.over?.("interrupted");
    if (!this.turnId) return;
    try {
      await this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, 5_000);
    } catch {
      // no active turn, or the server is gone: the grace timer or the server's exit ends the wait
    }
  }

  // ---- what the server tells us

  private mine(p: Json): boolean {
    const id = str(p.threadId);
    return !id || !this.threadId || id === this.threadId;
  }

  private notification(method: string, p: Json): void {
    if (!this.mine(p)) return;
    switch (method) {
      case "turn/started": {
        const turn = isObj(p.turn) ? p.turn : {};
        this.turnId ??= str(turn.id);
        this.emit({ type: "turn.started" });
        if (this.aborted) void this.abort();
        break;
      }
      case "item/started":
        this.item(p.item, "item.started");
        break;
      case "item/completed":
        this.item(p.item, "item.completed");
        break;
      case "thread/tokenUsage/updated": {
        // `last` is one model request; `total` is the thread, earlier turns of a reply included.
        const last = isObj(p.tokenUsage) && isObj(p.tokenUsage.last) ? p.tokenUsage.last : undefined;
        // Before this turn has an id, what arrives is the thread's earlier usage replayed by a resume.
        if (!last || !this.turnId || (str(p.turnId) && str(p.turnId) !== this.turnId)) break;
        this.usage.input += num(last.inputTokens);
        this.usage.cached += num(last.cachedInputTokens);
        this.usage.output += num(last.outputTokens);
        break;
      }
      case "error":
        // A failure that won't be retried; the turn's own end repeats it.
        if (p.willRetry !== true && isObj(p.error)) this.emit({ type: "error", message: str(p.error.message) ?? "codex reported an error" });
        break;
      case "warning":
        if (str(p.message)) this.emit({ type: "item.completed", item: { type: "error", message: str(p.message) } });
        break;
      case "turn/completed":
        this.turnCompleted(p);
        break;
      default:
        break; // anything else this version sends
    }
  }

  private item(raw: unknown, type: "item.started" | "item.completed"): void {
    if (!isObj(raw)) return;
    const id = str(raw.id);
    switch (raw.type) {
      case "commandExecution": {
        const command = str(raw.command);
        if (!command) return;
        this.emit({
          type,
          item: { type: "command_execution", id, command, status: str(raw.status), ...(raw.exitCode !== undefined && raw.exitCode !== null ? { exit_code: raw.exitCode } : {}), ...(raw.status === "failed" && typeof raw.aggregatedOutput === "string" ? { aggregated_output: raw.aggregatedOutput.slice(0, 500) } : {}) },
        });
        break;
      }
      case "agentMessage": {
        if (type !== "item.completed") return;
        const text = typeof raw.text === "string" ? raw.text : "";
        this.lastMessage = { text };
        this.emittedMessage = text;
        this.emit({ type, item: { type: "agent_message", id, text } });
        break;
      }
      case "fileChange": {
        const changes = (Array.isArray(raw.changes) ? raw.changes : []).filter(isObj).map((c) => ({ path: str(c.path) ?? "" }));
        this.emit({ type, item: { type: "file_change", id, changes, status: str(raw.status) } });
        break;
      }
      // Only that it was called and how it ended: they count as work done.
      case "mcpToolCall":
      case "collabAgentToolCall":
      case "dynamicToolCall":
        this.emit({ type, item: { type: raw.type === "collabAgentToolCall" ? "collab_tool_call" : "mcp_tool_call", id, tool: str(raw.tool), status: str(raw.status), ...(isObj(raw.error) ? { error: { message: str(raw.error.message) } } : {}) } });
        break;
      case "webSearch":
        this.emit({ type, item: { type: "web_search", id } });
        break;
      default:
        break; // user messages, reasoning
    }
  }

  private turnCompleted(p: Json): void {
    const turn = isObj(p.turn) ? p.turn : {};
    if (this.turnId && str(turn.id) && str(turn.id) !== this.turnId) return;
    const status = str(turn.status);
    if (status === "completed") {
      // The answer is the one marked final; a turn that ended on a note says that instead.
      const items = Array.isArray(turn.items) ? turn.items.filter(isObj) : [];
      const final = [...items].reverse().find((i) => i.type === "agentMessage" && i.phase === "final_answer");
      const text = typeof final?.text === "string" ? final.text : this.lastMessage?.text;
      if (text !== undefined && text !== this.emittedMessage) this.emit({ type: "item.completed", item: { type: "agent_message", text } });
      this.emit({
        type: "turn.completed",
        usage: { input_tokens: this.usage.input, cached_input_tokens: this.usage.cached, output_tokens: this.usage.output },
      });
      this.over?.("completed");
    } else {
      const err = isObj(turn.error) ? turn.error : {};
      this.emit({ type: "turn.failed", error: { message: str(err.message) ?? (status === "interrupted" ? "the turn was interrupted" : "the turn failed") } });
      this.over?.(status === "interrupted" ? "interrupted" : "failed");
    }
  }

  private async serverRequest(method: string, p: Json): Promise<unknown> {
    if (method === "item/commandExecution/requestApproval") return this.decision(await this.o.onApproval(this.commandQuestion(p)));
    if (method === "item/fileChange/requestApproval") {
      // The relay records the refusal; whatever it answers, a patch is declined.
      await this.o.onApproval(this.patchQuestion());
      return { decision: "decline" };
    }
    // Questions to the user, extra permissions, MCP forms, tool calls: nobody here to answer them.
    throw new RpcError(-32601, `hub doesn't take ${method}`);
  }

  private decision(a: HookAnswer): Json {
    return { decision: a.behavior === "allow" ? "accept" : "decline" };
  }

  private commandQuestion(p: Json): HookQuestion {
    const at = Date.now();
    const refuse = (why: string): HookQuestion => ({ tool: "Bash", input: { unsupported: why }, at });
    if (p.kind === "writeStdin") return refuse("input to a command that is already running can't be put to the requester");
    if (p.networkApprovalContext) return refuse("a request for a network host isn't put to the requester (hub)");
    const command = str(p.command);
    if (!command) return refuse("no command to show the requester (hub)");
    const parsed = (Array.isArray(p.commandActions) ? p.commandActions : []).filter(isObj).map((a) => str(a.command)).filter((c): c is string => !!c);
    // Under "on-request" Codex only asks for a command that would run outside its sandbox.
    return { tool: "Bash", input: { command, cwd: str(p.cwd), description: str(p.reason), dangerouslyDisableSandbox: true, parsed }, at };
  }

  /** A patch is never put to the requester: what Codex applies can't be pinned to what was shown. */
  private patchQuestion(): HookQuestion {
    return {
      tool: "Edit",
      input: { unsupported: "a file change outside the sandbox isn't put to the requester (what Codex applies can't be pinned to what was shown); if the task needs it, ask to run the exact command that makes the change" },
      at: Date.now(),
    };
  }
}
