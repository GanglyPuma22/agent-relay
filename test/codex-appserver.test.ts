import { codexParser } from "../src/agent/exec/parsers.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryInbox, startsWithDenied, describeQuestion, type HookAnswer, type HookQuestion } from "../src/agent/exec/approvals.ts";
import { CodexAppServerSession, JsonRpc, RpcError, type SessionOptions } from "../src/agent/exec/codex-appserver.ts";

const THREAD = "01a00000-d4d3-776f-83ab-aa26e7e0b09b";
const TURN = "01a00000-a4e4-7d9d-b22e-6fe2bc43ae9e";
const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

describe("JsonRpc", () => {
  test("requests are matched to responses by id; errors reject; notifications and server requests are routed", async () => {
    const sent: any[] = [];
    const notes: [string, unknown][] = [];
    const rpc = new JsonRpc((l) => sent.push(JSON.parse(l)), {
      notification: (m, p) => void notes.push([m, p]),
      request: async (m, p) => {
        if (m === "boom") throw new RpcError(-32000, "no");
        return { echo: p };
      },
    });
    const a = rpc.request("a", { x: 1 });
    const b = rpc.request("b", {});
    expect(sent.map((s) => [s.id, s.method])).toEqual([[1, "a"], [2, "b"]]);
    rpc.feed(JSON.stringify({ id: 2, error: { code: -32600, message: "bad" } }));
    rpc.feed(JSON.stringify({ id: 1, result: { ok: true } }));
    expect(await a).toEqual({ ok: true });
    await expect(b).rejects.toMatchObject({ code: -32600, message: "bad" });

    rpc.feed(JSON.stringify({ method: "thread/started", params: { n: 1 } }));
    rpc.feed(JSON.stringify({ id: 7, method: "ping", params: { q: 1 } }));
    rpc.feed(JSON.stringify({ id: 8, method: "boom", params: {} }));
    await tick();
    expect(notes).toEqual([["thread/started", { n: 1 }]]);
    expect(sent.slice(2)).toEqual([{ id: 7, result: { echo: { q: 1 } } }, { id: 8, error: { code: -32000, message: "no" } }]);
  });

  test("a line that isn't a message is counted and dropped; a closed connection fails what is waiting", async () => {
    const rpc = new JsonRpc(() => {}, { notification: () => {}, request: async () => ({}) });
    rpc.feed("not json");
    rpc.feed("[1,2]");
    rpc.feed('{"nothing":true}');
    rpc.feed("");
    expect(rpc.badLines).toBe(3);
    const p = rpc.request("slow", {}, 0);
    rpc.close("gone");
    await expect(p).rejects.toThrow("gone");
    await expect(rpc.request("later", {})).rejects.toThrow("gone");
  });

  test("a request nobody answers times out", async () => {
    const rpc = new JsonRpc(() => {}, { notification: () => {}, request: async () => ({}) });
    await expect(rpc.request("slow", {}, 20)).rejects.toThrow("slow got no answer");
  });
});

/** A server that lives in the test: it answers the client's requests and says what the script tells it to. */
class FakeServer {
  readonly received: any[] = [];
  ended = false;
  session!: CodexAppServerSession;
  private readonly waiting = new Map<number, (r: any) => void>();
  private nextId = 50;
  constructor(private readonly onTurn: (s: FakeServer) => Promise<void> | void, private readonly over: Record<string, (p: any) => any> = {}) {}

  io = {
    write: (line: string) => {
      const m = JSON.parse(line);
      this.received.push(m);
      if (m.method && m.id !== undefined) {
        const handler = this.over[m.method];
        const reply = handler ? handler(m.params) : m.method === "thread/start" || m.method === "thread/resume" ? { thread: { id: m.params.threadId ?? THREAD }, approvalPolicy: "on-request", approvalsReviewer: "user" } : m.method === "turn/start" ? { turn: { id: TURN } } : {};
        setTimeout(() => {
          if (reply instanceof Error) this.push({ id: m.id, error: { code: -32000, message: reply.message } });
          else if (reply !== undefined) this.push({ id: m.id, result: reply });
          if (m.method === "turn/start" && reply !== undefined && !(reply instanceof Error)) {
            this.push({ method: "turn/started", params: { threadId: THREAD, turn: { id: TURN } } });
            void this.onTurn(this);
          }
        }, 0);
      } else if (m.id !== undefined) this.waiting.get(m.id)?.(m), this.waiting.delete(m.id);
    },
    end: () => {
      this.ended = true;
    },
  };

  push(m: unknown) {
    this.session.feed(JSON.stringify(m));
  }
  note(method: string, params: Record<string, unknown>) {
    this.push({ method, params: { threadId: THREAD, turnId: TURN, ...params } });
  }
  async ask(method: string, params: Record<string, unknown>): Promise<any> {
    const id = this.nextId++;
    this.push({ id, method, params: { threadId: THREAD, turnId: TURN, ...params } });
    return new Promise((r) => this.waiting.set(id, r));
  }
  methods(): string[] {
    return this.received.filter((m) => m.method).map((m) => m.method);
  }
}

function drive(server: FakeServer, over: Partial<SessionOptions> = {}, job: Partial<Parameters<CodexAppServerSession["run"]>[0]> = {}) {
  const events: any[] = [];
  const questions: HookQuestion[] = [];
  const sessions: string[] = [];
  server.session = new CodexAppServerSession({
    io: server.io,
    onEvent: (l) => events.push(JSON.parse(l)),
    onSession: (id) => sessions.push(id),
    onApproval: async (q) => {
      questions.push(q);
      return answers.shift() ?? { behavior: "deny" };
    },
    ...over,
  });
  const answers: HookAnswer[] = [];
  const done = server.session.run({ cwd: "/w", prompt: "do it", sandbox: "workspace-write", model: "gpt-6-luna", effort: "low", ...job });
  return { done, events, questions, sessions, answers };
}

const cmdItem = (id: string, command: string, extra: Record<string, unknown> = {}) => ({ type: "commandExecution", id, command, cwd: "/w", status: "inProgress", ...extra });
const usage = (last: number[], total: number[]) => ({
  tokenUsage: {
    last: { inputTokens: last[0], cachedInputTokens: last[1], outputTokens: last[2] },
    total: { inputTokens: total[0], cachedInputTokens: total[1], outputTokens: total[2] },
  },
});

describe("CodexAppServerSession", () => {
  test("a turn with one allowed and one declined approval: the handshake, the questions, the decisions, the final message, the usage", async () => {
    const server = new FakeServer(async (s) => {
      s.note("item/started", { item: cmdItem("c1", "/bin/bash -lc 'touch /tmp/x'") });
      const first = await s.ask("item/commandExecution/requestApproval", { itemId: "c1", kind: "command", command: "/bin/bash -lc 'touch /tmp/x'", cwd: "/w", reason: "to make the file", commandActions: [{ type: "unknown", command: "touch /tmp/x" }] });
      s.note("item/completed", { item: cmdItem("c1", "/bin/bash -lc 'touch /tmp/x'", { status: "completed", exitCode: 0 }) });
      s.note("thread/tokenUsage/updated", usage([100, 40, 5], [100, 40, 5]));
      const second = await s.ask("item/commandExecution/requestApproval", { itemId: "c2", command: "/bin/bash -lc 'curl x'", reason: null });
      s.note("item/completed", { item: cmdItem("c2", "/bin/bash -lc 'curl x'", { status: "declined" }) });
      s.note("thread/tokenUsage/updated", usage([120, 100, 7], [220, 140, 12]));
      s.note("item/completed", { item: { type: "agentMessage", id: "m1", text: "working", phase: "commentary" } });
      s.note("item/completed", { item: { type: "agentMessage", id: "m2", text: "All done.", phase: "final_answer" } });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [{ type: "agentMessage", id: "m2", text: "All done.", phase: "final_answer" }], error: null } });
      (server as any).decisions = [first, second];
    });
    const run = drive(server);
    run.answers.push({ behavior: "allow" }, { behavior: "deny", message: "no" });
    const out = await run.done;

    expect(out).toMatchObject({ status: "completed", ok: true, finalText: "All done.", threadId: THREAD, usage: { input_tokens: 220, cached_input_tokens: 140, output_tokens: 12 } });
    expect(server.ended).toBe(true);
    expect((server as any).decisions.map((d: any) => d.result)).toEqual([{ decision: "accept" }, { decision: "decline" }]);
    expect(run.sessions).toEqual([THREAD]);

    // The handshake and what the thread is started with: the requester is the reviewer, the sandbox is hub's.
    expect(server.methods()).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    const [init, , start, turn] = server.received;
    expect(init.params.clientInfo.name).toBe("hub");
    expect(init.params.capabilities.optOutNotificationMethods).toContain("item/agentMessage/delta");
    expect(start.params).toEqual({ cwd: "/w", sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user", model: "gpt-6-luna", config: { model_reasoning_effort: "low" }, ephemeral: false });
    expect(turn.params).toMatchObject({ threadId: THREAD, input: [{ type: "text", text: "do it" }], effort: "low" });

    // The questions: a command, always one that leaves the sandbox, with the model's reason and the parsed form.
    expect(run.questions).toHaveLength(2);
    expect(run.questions[0]).toMatchObject({
      tool: "Bash",
      input: { command: "/bin/bash -lc 'touch /tmp/x'", description: "to make the file", dangerouslyDisableSandbox: true, parsed: ["touch /tmp/x"] },
    });
    // What the supervisor's parser reads: exec-style events.
    expect(run.events.map((e) => e.type)).toEqual(["thread.started", "turn.started", "item.started", "item.completed", "item.completed", "item.completed", "item.completed", "turn.completed"]);
    expect(run.events[0]).toEqual({ type: "thread.started", thread_id: THREAD });
    expect(run.events.find((e) => e.type === "item.started")!.item).toMatchObject({ type: "command_execution", command: "/bin/bash -lc 'touch /tmp/x'" });
    expect(run.events.at(-1)).toEqual({ type: "turn.completed", usage: { input_tokens: 220, cached_input_tokens: 140, output_tokens: 12 } });
  });

  test("tool calls other than commands, and a warning that commands can't run, reach the run's counts", async () => {
    const server = new FakeServer(async (s) => {
      s.note("warning", { threadId: THREAD, message: "Code Mode is unavailable because the host is gone. Code mode will fail closed; install it." });
      s.note("item/completed", { item: { type: "mcpToolCall", id: "t1", server: "hub", tool: "search", status: "failed", result: null, error: { message: "no server" } } });
      s.note("item/completed", { item: { type: "mcpToolCall", id: "t2", server: "hub", tool: "search", status: "failed", result: { content: [] }, error: null } });
      s.note("item/completed", { item: { type: "webSearch", id: "t3", query: "q" } });
      s.note("item/completed", { item: cmdItem("c1", "x", { status: "failed", exitCode: -1, aggregatedOutput: "no host" }) });
      s.note("item/completed", { item: { type: "agentMessage", id: "m", text: "done", phase: "final_answer" } });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [], error: null } });
    });
    const run = drive(server);
    await run.done;
    const parser = codexParser();
    for (const e of run.events) parser.push(JSON.stringify(e));
    expect(parser.observe()).toMatchObject({ ok: true, finalText: "done", work: { ran: 2, refused: 0, failed: 2, no_commands: true, problem: "the host is gone" } });
  });

  test("a reply resumes the thread; usage is the sum of the turn's requests, not the thread's total", async () => {
    const server = new FakeServer(async (s) => {
      s.note("thread/tokenUsage/updated", usage([30, 20, 2], [9030, 8000, 300]));
      s.note("item/completed", { item: { type: "agentMessage", id: "m", text: "again", phase: "final_answer" } });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [], error: null } });
    });
    const out = await drive(server, {}, { resumeThreadId: THREAD, effort: undefined, model: undefined }).done;
    expect(server.methods()).toContain("thread/resume");
    const resume = server.received.find((m) => m.method === "thread/resume");
    expect(resume.params).toMatchObject({ threadId: THREAD, approvalsReviewer: "user" });
    expect(resume.params.ephemeral).toBeUndefined();
    expect(out).toMatchObject({ status: "completed", threadId: THREAD, finalText: "again", usage: { input_tokens: 30, cached_input_tokens: 20, output_tokens: 2 } });
  });

  test("a patch outside the sandbox is declined and never shown: one file, a move, several files, a folder grant", async () => {
    const server = new FakeServer(async (s) => {
      const add = { path: "/tmp/a.txt", kind: { type: "add" }, diff: "hi\n" };
      const move = { path: "/w/b.txt", kind: { type: "update", move_path: "/home/u/.ssh/authorized_keys" }, diff: "@@\n" };
      s.note("item/started", { item: { type: "fileChange", id: "p1", changes: [add], status: "inProgress" } });
      (server as any).one = await s.ask("item/fileChange/requestApproval", { itemId: "p1", reason: null, grantRoot: null });
      s.note("item/started", { item: { type: "fileChange", id: "p2", changes: [move], status: "inProgress" } });
      (server as any).two = await s.ask("item/fileChange/requestApproval", { itemId: "p2" });
      s.note("item/started", { item: { type: "fileChange", id: "p3", changes: [add, move], status: "inProgress" } });
      (server as any).three = await s.ask("item/fileChange/requestApproval", { itemId: "p3" });
      (server as any).four = await s.ask("item/fileChange/requestApproval", { itemId: "never-seen", grantRoot: "/tmp" });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [], error: null } });
    });
    const run = drive(server);
    // Even if the relay said yes, the session doesn't ask it to say anything about a patch.
    run.answers.push({ behavior: "allow" }, { behavior: "allow" }, { behavior: "allow" }, { behavior: "allow" });
    await run.done;
    const why = "a file change outside the sandbox isn't put to the requester (what Codex applies can't be pinned to what was shown); if the task needs it, ask to run the exact command that makes the change";
    expect(run.questions).toHaveLength(4);
    for (const q of run.questions) expect(q).toMatchObject({ tool: "Edit", input: { unsupported: why } });
    for (const k of ["one", "two", "three", "four"]) expect((server as any)[k].result).toEqual({ decision: "decline" });
    // The relay refuses it as it does any unsupported request.
    const ctx = { profile: "edit" as const, deny: [], sandboxed: true, codex: true, paths: { cwd: "/w", protected: [], readonly: [] } };
    for (const q of run.questions) expect(describeQuestion(q, ctx)).toEqual({ refuse: why });
  });

  test("input to a running command, a network host and a command-less request are refused without being shown", async () => {
    const server = new FakeServer(async (s) => {
      await s.ask("item/commandExecution/requestApproval", { kind: "writeStdin", command: null });
      await s.ask("item/commandExecution/requestApproval", { command: "curl x", networkApprovalContext: { host: "example.com", protocol: "https" } });
      await s.ask("item/commandExecution/requestApproval", { command: null });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [], error: null } });
    });
    const run = drive(server);
    await run.done;
    const ctx = { profile: "edit" as const, deny: [], sandboxed: true, codex: true };
    expect(run.questions.map((q) => describeQuestion(q, ctx))).toEqual([
      { refuse: expect.stringContaining("already running") },
      { refuse: expect.stringContaining("network host") },
      { refuse: "no command to show the requester (hub)" },
    ]);
  });

  test("requests hub doesn't take get an error back; unknown notifications and malformed lines change nothing", async () => {
    let answer: any;
    const server = new FakeServer(async (s) => {
      s.session.feed("{ this is not json");
      s.note("warning", { message: "something" });
      s.note("item/started", { item: { type: "somethingNew", id: "z" } });
      answer = await s.ask("item/tool/requestUserInput", { questions: [] });
      s.note("item/completed", { item: { type: "agentMessage", id: "m", text: "fine", phase: "final_answer" } });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [], error: null } });
    });
    const out = await drive(server).done;
    expect(answer.error).toMatchObject({ code: -32601 });
    expect(out).toMatchObject({ status: "completed", ok: true, finalText: "fine", badLines: 1 });
  });

  test("a failed turn: the error is classified like exec's, the turn is not ok", async () => {
    const message = JSON.stringify({ type: "error", status: 429, error: { message: "You've hit your usage limit." } });
    const server = new FakeServer(async (s) => {
      s.note("error", { error: { message, codexErrorInfo: "other" }, willRetry: false });
      s.note("turn/completed", { turn: { id: TURN, status: "failed", items: [], error: { message } } });
    });
    const out = await drive(server).done;
    expect(out).toMatchObject({ status: "failed", ok: false, error: "You've hit your usage limit.", errorKind: "rate_limit" });
    expect(server.ended).toBe(true);
  });

  test("a thread that comes back with another reviewer, or none named, isn't used: nothing would reach the requester", async () => {
    for (const reply of [{ thread: { id: THREAD }, approvalPolicy: "on-request", approvalsReviewer: "auto_review" }, { thread: { id: THREAD } }, { thread: { id: THREAD }, approvalPolicy: "never", approvalsReviewer: "user" }]) {
      const server = new FakeServer(() => {}, { "thread/start": () => reply });
      const out = await drive(server).done;
      expect(out.status).toBe("failed");
      expect(out.error).toContain("would not ask hub");
      expect(server.methods()).not.toContain("turn/start");
    }
  });

  test("a request the server refuses ends the run as a failure with its message", async () => {
    const server = new FakeServer(() => {}, { "thread/start": () => new Error("model gpt-x is not available") });
    const out = await drive(server).done;
    expect(out).toMatchObject({ status: "failed", ok: false, error: "model gpt-x is not available" });
  });

  test("a server that never answers the handshake fails the run instead of hanging it", async () => {
    const server = new FakeServer(() => {}, { initialize: () => undefined });
    const out = await drive(server, { requestTimeoutMs: 30 }).done;
    expect(out).toMatchObject({ status: "failed", error: expect.stringContaining("initialize got no answer") });
  });

  test("the server going away mid-turn ends the run as server_gone, not a hang and not a success", async () => {
    const server = new FakeServer(async (s) => {
      s.note("item/started", { item: cmdItem("c1", "sleep 5") });
      setTimeout(() => s.session.serverGone(), 10);
    });
    const out = await drive(server).done;
    expect(out).toMatchObject({ status: "server_gone" });
    expect(out.ok).toBeUndefined();
    // Gone before the handshake ended: the same.
    const early = new FakeServer(() => {}, { initialize: () => undefined });
    const run = drive(early, { requestTimeoutMs: 5000 });
    setTimeout(() => early.session.serverGone(), 10);
    expect(await run.done).toMatchObject({ status: "server_gone" });
  });

  test("cancel mid-turn interrupts the turn and ends as interrupted; a server that ignores it is given up on after the grace", async () => {
    const polite = new FakeServer(() => {}, { "turn/interrupt": () => ({}) });
    const ac = new AbortController();
    const run = drive(polite, { signal: ac.signal, graceMs: 2000 });
    await tick(30);
    ac.abort();
    await tick(10);
    polite.note("turn/completed", { turn: { id: TURN, status: "interrupted", items: [], error: null } });
    const out = await run.done;
    expect(out.status).toBe("interrupted");
    expect(polite.received.find((m) => m.method === "turn/interrupt")!.params).toEqual({ threadId: THREAD, turnId: TURN });
    expect(polite.ended).toBe(true);

    const deaf = new FakeServer(() => {}, { "turn/interrupt": () => undefined });
    const ac2 = new AbortController();
    const run2 = drive(deaf, { signal: ac2.signal, graceMs: 30 });
    await tick(30);
    const t0 = Date.now();
    ac2.abort();
    expect((await run2.done).status).toBe("interrupted");
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test("a timeout is a cancel as far as the session goes: aborted before the turn started never starts one", async () => {
    const ac = new AbortController();
    ac.abort();
    const server = new FakeServer(() => {});
    const out = await drive(server, { signal: ac.signal }).done;
    expect(out.status).toBe("interrupted");
    expect(server.methods()).not.toContain("turn/start");
  });
});

describe("MemoryInbox", () => {
  test("questions come out oldest first, one answer each; close refuses what is left", async () => {
    const inbox = new MemoryInbox();
    const a = inbox.ask({ tool: "Bash", input: { command: "one" }, at: 1 });
    const b = inbox.ask({ tool: "Bash", input: { command: "two" }, at: 2 });
    const first = inbox.next()!;
    expect(first.question.input.command).toBe("one");
    expect(inbox.next()!.name).toBe(first.name);
    inbox.answer(first.name, { behavior: "allow" });
    inbox.answer(first.name, { behavior: "deny" }); // a second answer changes nothing
    expect(await a).toEqual({ behavior: "allow" });
    expect(inbox.next()!.question.input.command).toBe("two");
    inbox.close("done");
    expect(await b).toEqual({ behavior: "deny", message: "done", final: true });
    expect(inbox.next()).toBeUndefined();
  });
});

describe("denied commands on Codex", () => {
  const deny = ["Bash(git push*)", "Bash(gh api*)", "Bash(git stash drop*)", "Bash(git push .*)"];
  test("the plain form is matched from the start of the command, also inside a shell wrapper", () => {
    expect(startsWithDenied("git push origin x", deny)).toBe("git push");
    expect(startsWithDenied("/bin/bash -lc 'git push origin x'", deny)).toBe("git push");
    expect(startsWithDenied('bash -lc "gh api user"', deny)).toBe("gh api");
    expect(startsWithDenied("  git stash drop", deny)).toBe("git stash drop");
    expect(startsWithDenied("git status", deny)).toBeUndefined();
    expect(startsWithDenied("echo git push", deny)).toBeUndefined();
    // Codex's own parse of a wrapper it showed in a form the unwrapping doesn't undo.
    expect(startsWithDenied("/bin/bash -lc \"cd x && 'git' push\"", deny, ["git push origin x"])).toBe("git push");
  });

  test("describeQuestion refuses the plain form and the rewording on a Codex question, and only the rewording on Claude's", () => {
    const q = (command: string): HookQuestion => ({ tool: "Bash", input: { command, cwd: "/w", dangerouslyDisableSandbox: true }, at: 1 });
    const codex = { profile: "edit" as const, deny, sandboxed: true, codex: true };
    const claude = { profile: "edit" as const, deny, sandboxed: true };
    expect(describeQuestion(q("git push origin x"), codex)).toEqual({ refuse: "hub denies `git push` in this run whoever asks" });
    expect(describeQuestion(q("/bin/bash -lc 'git push origin x'"), codex)).toEqual({ refuse: "hub denies `git push` in this run whoever asks" });
    expect(describeQuestion(q("git -C . push"), codex)).toEqual({ refuse: expect.stringContaining("reads as another way to say it") });
    expect(describeQuestion(q("git -C . push"), claude)).toEqual({ refuse: expect.stringContaining("reads as another way to say it") });
    // Claude's own rules stop the plain form before a question exists; the relay doesn't check it.
    expect(describeQuestion(q("git push origin x"), claude)).toEqual({ refuse: expect.stringContaining("reads as another way") });
    expect(describeQuestion(q("make docs"), codex)).toMatchObject({ tool: "Bash", reason: "runs outside the sandbox: as the user, with the network; in /w" });
  });
});

describe("codex ask: where a command runs and which places it may name", () => {
  const codex = { profile: "edit" as const, deny: [], sandboxed: true, codex: true };
  const cmd = (input: Record<string, unknown>): HookQuestion => ({ tool: "Bash", input: { command: "make docs", dangerouslyDisableSandbox: true, ...input }, at: 1 });

  test("the question says which folder the command runs in; Claude's questions don't", () => {
    expect(describeQuestion(cmd({ cwd: "/w/sub", description: "build" }), codex)).toMatchObject({
      reason: "runs outside the sandbox: as the user, with the network; the agent's note: build; in /w/sub",
    });
    expect(describeQuestion(cmd({}), { profile: "edit", deny: [], sandboxed: true })).toMatchObject({ tool: "Bash", reason: "runs outside the sandbox: as the user, with the network" });
  });

  test("a missing, too long or hidden-character folder is refused without asking", () => {
    const why = "the folder the command would run in can't be shown whole (hub)";
    expect(describeQuestion(cmd({}), codex)).toEqual({ refuse: why });
    expect(describeQuestion(cmd({ cwd: "/w/" + "a".repeat(300) }), codex)).toEqual({ refuse: why });
    expect(describeQuestion(cmd({ cwd: "/w/\u202esub" }), codex)).toEqual({ refuse: why });
    expect(describeQuestion(cmd({ cwd: "/w\n; in /safe" }), codex)).toEqual({ refuse: why });
  });

  test("the command question carries Codex's cwd", async () => {
    const server = new FakeServer(async (s) => {
      await s.ask("item/commandExecution/requestApproval", { itemId: "c1", command: "make docs", cwd: "/w/sub", reason: null });
      s.note("turn/completed", { turn: { id: TURN, status: "completed", items: [], error: null } });
    });
    const run = drive(server);
    run.answers.push({ behavior: "allow" });
    await run.done;
    expect(run.questions[0]).toMatchObject({ tool: "Bash", input: { command: "make docs", cwd: "/w/sub" } });
  });

  describe("commands and protected places", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-patch-")));
    const keys = join(root, "home", ".ssh");
    const original = join(root, "original");
    const work = join(root, "work");
    for (const d of [keys, original, work, join(root, "other")]) mkdirSync(d, { recursive: true });
    symlinkSync(keys, join(work, "link"));
    const paths = { cwd: work, protected: [keys], readonly: [original] };
    const ctx = { ...codex, paths };

    test("a command that names a protected place is refused without asking", () => {
      const c = (command: string): HookQuestion => ({ tool: "Bash", input: { command, cwd: work }, at: 1 });
      expect(describeQuestion(c(`/bin/bash -lc 'echo x > ${join(keys, "config")}'`), ctx)).toEqual({ refuse: expect.stringContaining("names a protected or read-only place") });
      expect(describeQuestion(c(`git -C ${original} reset --hard`), ctx)).toEqual({ refuse: expect.stringContaining("read-only place") });
      expect(describeQuestion(c("curl https://example.com"), ctx)).toMatchObject({ tool: "Bash" });
      // Run from inside one, it needn't name it.
      const from = (cwd: string): HookQuestion => ({ tool: "Bash", input: { command: "rm README.md", cwd }, at: 1 });
      expect(describeQuestion(from(original), ctx)).toEqual({ refuse: expect.stringContaining("from inside a protected or read-only place") });
      expect(describeQuestion(from(join(work, "link")), ctx)).toEqual({ refuse: expect.stringContaining("from inside a protected or read-only place") });
      expect(describeQuestion(from(work), ctx)).toMatchObject({ tool: "Bash" });
    });

    test("Claude's file-tool questions are unchanged: whole change shown, the Claude reason, no path check", () => {
      const edit: HookQuestion = { tool: "Edit", input: { file_path: join(keys, "config"), old_string: "a", new_string: "b" }, at: 1 };
      expect(describeQuestion(edit, { profile: "edit", deny: [], sandboxed: true, paths })).toEqual({
        tool: "Edit",
        input: `${join(keys, "config")}\n${JSON.stringify({ old_string: "a", new_string: "b" })}`,
        reason: "a file the run can't change by itself (outside its folder, or one Claude guards)",
      });
      expect(describeQuestion(edit, { profile: "read", deny: [], sandboxed: true })).toEqual({ refuse: expect.stringContaining("read run") });
    });
  });
});
