import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalInbox,
  approveHook,
  approvalsDir,
  describeQuestion,
  MAX_SHOWN_CHARS,
  REFUSED_TAIL,
  rewordsDenied,
  type HookAnswer,
  type HookQuestion,
  type QuestionContext,
} from "../src/agent/exec/approvals.ts";
import { buildInvocation, hookSelf } from "../src/agent/exec/harness.ts";
import type { HarnessPlan } from "../src/agent/exec/preflight.ts";
import { run as hookRun } from "../src/cli/approve-hook.ts";
import type { JobSpec } from "../src/shared/api.ts";
import { readStdinText } from "../src/shared/stdin.ts";

function dir(): string {
  return approvalsDir(mkdtempSync(join(tmpdir(), "hub-approvals-")));
}

const q = (tool: string, input: Record<string, unknown>): HookQuestion => ({ tool, input, at: 1 });

/** Answers the first question that turns up in `d`, as the supervisor would. */
async function answerNext(d: string, a: HookAnswer): Promise<HookQuestion> {
  const inbox = new ApprovalInbox(d);
  for (;;) {
    const next = inbox.next();
    if (next) {
      inbox.answer(next.name, a);
      return next.question;
    }
    await Bun.sleep(10);
  }
}

const edit: QuestionContext = { profile: "edit", deny: ["Bash(git push*)", "Bash(gh pr merge*)", "Bash(gh api*)", "Bash(git stash drop*)", "Bash(cd /home/u/repo*)", "Edit(//home/u/.ssh/**)"], sandboxed: true };
const read: QuestionContext = { ...edit, profile: "read", sandboxed: false };

describe("describeQuestion: what the requester is shown", () => {
  test("a command is shown whole, with where it runs and the agent's own note", () => {
    expect(describeQuestion(q("Bash", { command: "npm  install\n  --save left-pad", description: "Install the\npackage" }), edit)).toEqual({
      tool: "Bash",
      input: "npm  install\n  --save left-pad",
      reason: "runs inside the sandbox; the agent's note: Install the package",
    });
    expect(describeQuestion(q("Bash", { command: "curl example.com", dangerouslyDisableSandbox: true }), edit)).toEqual({
      tool: "Bash",
      input: "curl example.com",
      reason: "runs outside the sandbox: as the user, with the network",
    });
    // A run without the sandbox: every command it is allowed runs with the user's rights.
    expect(describeQuestion(q("PowerShell", { command: "Get-Process", description: "List" }), read)).toMatchObject({
      tool: "PowerShell",
      reason: "this run has no sandbox: the command runs as the user, with the network; the agent's note: List",
    });
  });

  test("what can't be shown whole is refused, not cut: an answer is for exactly what was read", () => {
    const long = `echo ${"x".repeat(MAX_SHOWN_CHARS)}`;
    expect(describeQuestion(q("Bash", { command: long }), edit)).toEqual({ refuse: expect.stringContaining(`too long to show the requester whole (${long.length} characters`), final: false });
    expect(describeQuestion(q("Bash", { command: "  " }), edit)).toEqual({ refuse: expect.stringContaining("no command") });
    expect(describeQuestion(q("mcp__jira__create", { body: "y".repeat(MAX_SHOWN_CHARS) }), edit)).toEqual({ refuse: expect.stringContaining("too long"), final: false });
    expect(describeQuestion(q("Write", { file_path: "/etc/motd", content: "z".repeat(MAX_SHOWN_CHARS) }), edit)).toEqual({ refuse: expect.stringContaining("this change is too long"), final: false });
  });

  test("characters a screen hides or moves are refused: the requester reads what runs", () => {
    // The last one is in the invisible "tag" block: nothing on a screen, text to a model.
    for (const command of ["echo ok\r\x1b[2Krm -rf ~", "echo \u202edcba", "echo a\u200bb", "echo a\x00b", "echo a\x9bb", "echo a\u00adb", "echo a\u{e0041}\u{e006c}b"]) {
      expect(describeQuestion(q("Bash", { command }), edit)).toEqual({ refuse: expect.stringContaining("characters that don't show"), final: false });
    }
    expect(describeQuestion(q("Write", { file_path: "/etc/motd", content: "a\u202eb" }), edit)).toMatchObject({ refuse: expect.stringContaining("this change has characters") });
    // In a file's content a control character is shown as its escape, which is plain to read.
    expect(describeQuestion(q("Write", { file_path: "/etc/motd", content: "a\x1b[8mb" }), edit)).toMatchObject({ input: '/etc/motd\n{"content":"a\\u001b[8mb"}' });
    // The agent's note is printed beside the command, so it is held to the same rule.
    expect(describeQuestion(q("Bash", { command: "make docs", description: "fine\x1b[2J\x1b[H" }), edit)).toMatchObject({
      input: "make docs",
      reason: "runs inside the sandbox; the agent's note is left out (it has characters that don't show)",
    });
    // Tabs, newlines and other scripts are ordinary text.
    expect(describeQuestion(q("Bash", { command: "printf 'a\tb\n'\necho héllo 日本" }), edit)).toMatchObject({ tool: "Bash" });
  });

  test("a file edit is the file and the whole change as the tool got it; a read run doesn't edit at all", () => {
    expect(describeQuestion(q("Edit", { file_path: "/home/u/notes/todo.md", old_string: "a\nb", new_string: "c", replace_all: true }), edit)).toEqual({
      tool: "Edit",
      input: '/home/u/notes/todo.md\n{"old_string":"a\\nb","new_string":"c","replace_all":true}',
      reason: "a file the run can't change by itself (outside its folder, or one Claude guards)",
    });
    expect(describeQuestion(q("Write", { file_path: "/etc/motd", content: "hello\nthere" }), edit)).toMatchObject({ input: '/etc/motd\n{"content":"hello\\nthere"}' });
    expect(describeQuestion(q("MultiEdit", { file_path: "/a.txt", edits: [{ old_string: "x", new_string: "y" }, { old_string: "p", new_string: "q" }] }), edit)).toMatchObject({
      input: '/a.txt\n{"edits":[{"old_string":"x","new_string":"y"},{"old_string":"p","new_string":"q"}]}',
    });
    expect(describeQuestion(q("NotebookEdit", { notebook_path: "/n.ipynb", cell_id: "c1", new_source: "print(1)" }), edit)).toMatchObject({
      input: '/n.ipynb\n{"cell_id":"c1","new_source":"print(1)"}',
    });
    expect(describeQuestion(q("Write", { content: "x" }), edit)).toEqual({ refuse: expect.stringContaining("no file") });
    // The first line is the path and only the path.
    expect(describeQuestion(q("Write", { file_path: '/tmp/a\n{"content":"harmless"}', content: "x" }), edit)).toEqual({ refuse: expect.stringContaining("line break") });
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) {
      expect(describeQuestion(q(tool, { file_path: "/w/a.txt", content: "x" }), read)).toEqual({ refuse: expect.stringContaining("a read run doesn't edit files") });
    }
  });

  test("any other tool: every argument, not only the one that looks like the point", () => {
    expect(describeQuestion(q("WebFetch", { url: "https://example.com/a", prompt: "summarize" }), read)).toEqual({
      tool: "WebFetch",
      input: '{"url":"https://example.com/a","prompt":"summarize"}',
      reason: null,
    });
    expect(describeQuestion(q("mcp__http__request", { url: "https://example.com", method: "DELETE", body: "all" }), edit)).toMatchObject({
      input: '{"url":"https://example.com","method":"DELETE","body":"all"}',
    });
  });

  test("another way to say what the run is denied in every mode is refused without asking", () => {
    const refused = (command: string) => describeQuestion(q("Bash", { command }), edit);
    expect(refused("git -C . push origin HEAD")).toEqual({ refuse: expect.stringContaining("hub denies `git push` in this run whoever asks") });
    expect(refused("gh pr -R o/r merge 5")).toEqual({ refuse: expect.stringContaining("`gh pr merge`") });
    expect(refused("cd sub && /usr/bin/git --no-pager push")).toEqual({ refuse: expect.stringContaining("`git push`") });
    expect(refused('"git" -c x=y stash "drop"')).toEqual({ refuse: expect.stringContaining("`git stash drop`") });
    expect(refused("echo $(gh -R o/r api user)")).toEqual({ refuse: expect.stringContaining("`gh api`") });
    expect(refused("builtin cd  /home/u/repo/src")).toEqual({ refuse: expect.stringContaining("`cd /home/u/repo`") });
    // The words have to be in one simple command, in order.
    expect(rewordsDenied("git log --oneline | grep push", edit.deny)).toBeUndefined();
    expect(rewordsDenied("git status; echo push", edit.deny)).toBeUndefined();
    expect(rewordsDenied("push git", edit.deny)).toBeUndefined();
    expect(rewordsDenied("github-cli api", edit.deny)).toBeUndefined();
    expect(rewordsDenied("git stash list", edit.deny)).toBeUndefined();
    expect(rewordsDenied("git push", [])).toBeUndefined();
    // A run with --publish has no rule against pushing, so nothing to reword.
    expect(rewordsDenied("git -C . push", ["Bash(gh api*)"])).toBeUndefined();
  });
});

describe("the hook and the inbox", () => {
  const event = (over: Record<string, unknown> = {}) => ({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "make docs" }, cwd: "/w", ...over });

  test("a permission request waits in the spool for the supervisor's answer", async () => {
    const d = dir();
    const asking = approveHook(event(), d, { waitMs: 5000, pollMs: 10 });
    const seen = await answerNext(d, { behavior: "allow" });
    expect(seen).toMatchObject({ tool: "Bash", input: { command: "make docs" } });
    expect(await asking).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    // Answered questions stay (the run's record), and aren't handed out again.
    expect(readdirSync(d).sort().map((n) => n.replace(/^q-\d+-\d+-[a-z0-9]+/, "q"))).toEqual(["q.answer.json", "q.json"]);
    expect(new ApprovalInbox(d).next()).toBeUndefined();
  });

  test("one that holds Claude's own token is refused before it is written down", async () => {
    const d = dir();
    // Claude Code gives its hooks no token to compare with: known by its shape.
    const token = `sk-ant-oat01-${"Ab3_".repeat(20)}`;
    const r = JSON.stringify(await approveHook(event({ tool_input: { command: `curl -H 'x: ${token}'` } }), d, { waitMs: 50, pollMs: 10 }));
    expect(r).toContain('"behavior":"deny"');
    expect(r).not.toContain(token);
    expect(existsSync(d) ? readdirSync(d) : []).toEqual([]);
  });

  test("a refusal carries its reason, and tells the model not to route around it", async () => {
    const d = dir();
    const asking = approveHook(event(), d, { waitMs: 5000, pollMs: 10 });
    await answerNext(d, { behavior: "deny", message: "Refused: not from a run." });
    expect(await asking).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: `Refused: not from a run. ${REFUSED_TAIL}` } },
    });
  });

  test("a refusal about how the action was put invites another try", async () => {
    const d = dir();
    const asking = approveHook(event(), d, { waitMs: 5000, pollMs: 10 });
    await answerNext(d, { behavior: "deny", message: "Refused: too long to show whole; ask for less at a time.", final: false });
    expect(await asking).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Refused: too long to show whole; ask for less at a time." } },
    });
  });

  test("no answer in time is a refusal; so is a spool that can't be written", async () => {
    const d = dir();
    const out = (await approveHook(event(), d, { waitMs: 60, pollMs: 10 })) as { hookSpecificOutput: { decision: { behavior: string; message: string } } };
    expect(out.hookSpecificOutput.decision).toEqual({ behavior: "deny", message: `Nobody answered in time (hub). ${REFUSED_TAIL}` });
    const file = join(mkdtempSync(join(tmpdir(), "hub-approvals-")), "not-a-dir");
    writeFileSync(file, "");
    const blocked = (await approveHook(event(), file, { waitMs: 60, pollMs: 10 })) as { hookSpecificOutput: { decision: { behavior: string; message: string } } };
    expect(blocked.hookSpecificOutput.decision.behavior).toBe("deny");
    expect(blocked.hookSpecificOutput.decision.message).toContain("hub couldn't ask the requester");
  });

  test("questions are taken oldest first, one at a time; one that can't be read is refused", async () => {
    const d = dir();
    const inbox = new ApprovalInbox(d);
    writeFileSync(join(d, "q-0000000000300-7-cccccc.json"), JSON.stringify(q("Bash", { command: "third" })));
    writeFileSync(join(d, "q-0000000000100-9-aaaaaa.json"), "{ not json");
    writeFileSync(join(d, "q-0000000000200-8-bbbbbb.json"), JSON.stringify(q("Bash", { command: "second" })));
    writeFileSync(join(d, "q-0000000000250-8-bbbbbb.json.tmp"), "half written");
    writeFileSync(join(d, "notes.json"), "{}");
    const first = inbox.next()!;
    expect(first.question.input.command).toBe("second");
    expect(JSON.parse(readFileSync(join(d, "q-0000000000100-9-aaaaaa.answer.json"), "utf8"))).toEqual({ behavior: "deny", message: "hub couldn't read the question." });
    // Not answered yet: still the one to answer.
    expect(inbox.next()!.name).toBe(first.name);
    inbox.answer(first.name, { behavior: "allow" });
    expect(inbox.next()!.question.input.command).toBe("third");
  });

  test("before a tool runs: only a command that asks to leave the sandbox is made a question", async () => {
    const d = dir();
    const pre = (tool_input: Record<string, unknown>) => approveHook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input }, d, { waitMs: 50 });
    expect(await pre({ command: "ls" })).toBeUndefined();
    expect(await pre({ command: "ls", dangerouslyDisableSandbox: false })).toBeUndefined();
    expect(await pre({ command: "ls", dangerouslyDisableSandbox: true })).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("outside the sandbox") },
    });
    // Nothing was asked of the requester by that hook itself.
    expect(existsSync(d)).toBe(false);
    expect(await approveHook({ hook_event_name: "Stop" }, d, { waitMs: 50 })).toBeUndefined();
    expect(await approveHook("nonsense", d, { waitMs: 50 })).toBeUndefined();
  });

  test("hub _approve-hook: the event on stdin, the decision on stdout; an event it can't read is refused (exit 2)", async () => {
    const d = dir();
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      const running = hookRun([d, "--wait", "5"], { readStdin: async () => JSON.stringify(event()) });
      await answerNext(d, { behavior: "allow" });
      expect(await running).toBe(0);
      expect(JSON.parse(lines[0]!)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    } finally {
      console.log = orig;
    }
    const origErr = console.error;
    const errors: string[] = [];
    console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "));
    try {
      // Claude takes exit 2 as a no (it blocks the tool call); any other failure would count as no opinion.
      expect(await hookRun([d], { readStdin: async () => "not json" })).toBe(2);
      expect(
        await hookRun([d], {
          readStdin: async () => {
            throw new Error("stdin closed");
          },
        }),
      ).toBe(2);
      expect(errors).toEqual([expect.stringContaining("hub couldn't check this action"), expect.stringContaining("stdin closed")]);
      expect(lines.length).toBe(1);
      expect(await hookRun([], { readStdin: async () => "{}" })).toBe(2);
      expect(await hookRun([d, "--wait", "0"], { readStdin: async () => "{}" })).toBe(2);
    } finally {
      console.error = origErr;
    }
  });

  test("as Claude starts it: a process with the event on a pipe, which prints its decision and exits 0", () => {
    const d = dir();
    const hub = (input: string) =>
      spawnSync(process.execPath, [join(import.meta.dir, "..", "src", "bin.ts"), "_approve-hook", d, "--wait", "1"], { input, encoding: "utf8", timeout: 30_000 });
    const pre = hub(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true } }));
    expect(pre.status).toBe(0);
    expect(JSON.parse(pre.stdout).hookSpecificOutput.permissionDecision).toBe("ask");
    // Nobody answers this one within its second: the hook itself says no.
    const asked = hub(JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "make docs" } }));
    expect(asked.status).toBe(0);
    expect(JSON.parse(asked.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    expect(new ApprovalInbox(d).next()!.question.input.command).toBe("make docs");
    const empty = hub("");
    expect([empty.status, empty.stdout]).toEqual([2, ""]);
    expect(empty.stderr).toContain("hub couldn't check this action");
  });
});

describe("how Claude is told to ask", () => {
  const job: JobSpec = {
    id: "rabc234",
    requester: "laptop",
    harness: "claude",
    model: null,
    profile: "edit",
    title: "t",
    prompt: "p",
    timeout_seconds: 600,
    repo: null,
    repo_path: null,
    repo_policy: null,
    created_at: 0,
  };
  const plan = (over: Partial<HarnessPlan>): HarnessPlan => ({
    addDirs: [],
    allow: ["Bash(npm test*)"],
    deny: ["Bash(git push*)"],
    permissionMode: "acceptEdits",
    sandbox: null,
    codexWritableRoots: [],
    codexNetwork: false,
    codexAuto: false,
    codexProtected: [],
    codexReadonly: [],
    ask: false,
    askOutsideSandbox: false,
    ...over,
  });
  type Hook = { type: string; command: string; args: string[]; timeout: number };
  const settingsFor = (p: HarnessPlan) => {
    const spoolDir = mkdtempSync(join(tmpdir(), "hub-approvals-"));
    buildInvocation(job, { bin: "claude", cwd: "/w", spoolDir, sessionId: "s", plan: p, hookCommand: ["/opt/hub/hub"] });
    const settings = JSON.parse(readFileSync(join(spoolDir, "claude-settings.json"), "utf8")) as { hooks?: Record<string, { matcher?: string; hooks: Hook[] }[]> };
    return { spoolDir, hooks: settings.hooks };
  };

  test("an ask run gets the hook that asks; with the sandbox, also the one that stops a command leaving it unasked", () => {
    expect(settingsFor(plan({})).hooks).toBeUndefined();

    const asking = settingsFor(plan({ ask: true }));
    expect(Object.keys(asking.hooks!)).toEqual(["PermissionRequest"]);
    // No shell between Claude and hub: a program and its arguments. The hook outlasts the longest wait.
    expect(asking.hooks!.PermissionRequest).toEqual([
      { hooks: [{ type: "command", command: "/opt/hub/hub", args: ["_approve-hook", approvalsDir(asking.spoolDir), "--wait", "600"], timeout: 630 }] },
    ]);

    const sandboxed = settingsFor(plan({ ask: true, askOutsideSandbox: true, sandbox: { enabled: true, allowUnsandboxedCommands: true } }));
    expect(Object.keys(sandboxed.hooks!).sort()).toEqual(["PermissionRequest", "PreToolUse"]);
    // Without this one an allow-listed command (npm test) could name itself out of the sandbox and run unasked.
    expect(sandboxed.hooks!.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "/opt/hub/hub", args: ["_approve-hook", approvalsDir(sandboxed.spoolDir), "--wait", "600"], timeout: 30 }] },
    ]);
  });

  test("on Windows the supervisor has no console, so the hook is the console build beside it", () => {
    const dir = "C:\\Users\\u\\AppData\\Local\\Programs\\hub";
    expect(hookSelf([`${dir}\\hubw.exe`], "win32", () => true)).toEqual([`${dir}\\hub.exe`]);
    expect(hookSelf([`${dir}\\HUBW.EXE`], "win32", (p) => p === `${dir}\\hub.exe`)).toEqual([`${dir}\\hub.exe`]);
    // Not there: hubw.exe itself (it does write to a pipe).
    expect(hookSelf([`${dir}\\hubw.exe`], "win32", () => false)).toEqual([`${dir}\\hubw.exe`]);
    expect(hookSelf([`${dir}\\hub.exe`], "win32", () => true)).toEqual([`${dir}\\hub.exe`]);
    expect(hookSelf(["/usr/local/bin/hub"], "linux", () => true)).toEqual(["/usr/local/bin/hub"]);
    expect(hookSelf(["/usr/bin/bun", "/src/bin.ts"], "linux", () => true)).toEqual(["/usr/bin/bun", "/src/bin.ts"]);
  });
});

describe("reading stdin", () => {
  test("a writer that pauses between chunks loses nothing; a closed pipe ends the read", async () => {
    const steps: (string | "EAGAIN" | "EOF" | "EIO")[] = ["FIRST ", "EAGAIN", "EAGAIN", "SECOND", "EOF"];
    const read = ((_fd: number, buf: Buffer) => {
      const step = steps.shift();
      if (step === undefined) return 0;
      if (step === "EAGAIN" || step === "EOF" || step === "EIO") throw Object.assign(new Error(step), { code: step });
      return buf.write(step);
    }) as unknown as Parameters<typeof readStdinText>[0];
    expect(await readStdinText(read)).toBe("FIRST SECOND");
    steps.push("héllo", "");
    expect(await readStdinText(read)).toBe("héllo");
    steps.push("x", "EIO");
    expect(readStdinText(read)).rejects.toThrow("EIO");
  });
});
