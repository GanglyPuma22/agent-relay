import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dmNote, notifyNote, wakeMessage } from "../src/agent/notify.ts";
import { parseFinalMarker, runInstructions } from "../src/agent/exec/harness.ts";
import { antigravityParser, claudeParser, codexParser } from "../src/agent/exec/parsers.ts";
import { Spool } from "../src/agent/exec/spool.ts";
import { supervise } from "../src/agent/exec/supervisor.ts";
import { nothingRan } from "../src/agent/exec/work.ts";
import { formatRunDetail } from "../src/cli/runs.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimNotify } from "../src/server/notify.ts";
import { claimRun, createRun, finishRun, startRun } from "../src/server/runs.ts";
import type { JobSpec, NotifySpec, RunDetail, RunFinishRequest, RunWork } from "../src/shared/api.ts";
import { cautionFor, workText } from "../src/shared/work.ts";
import type { StreamParser } from "../src/agent/exec/types.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const HOST = String.raw`failed to spawn code-mode host C:\Users\me\.codex\.sandbox-bin\codex-code-mode-host.exe: host executable was not found`;
/** What Codex 0.177.1 says at the start when its command runner is missing. */
const NO_RUNNER = `Code Mode is unavailable because ${HOST}. Code mode will fail closed; enable \`features.code_mode_host\` and install \`codex-code-mode-host\`.`;

/**
 * Final messages of jobs in which nothing could run (made up).
 */
const HOLLOW = {
  rhol001: "I couldn’t create `summary.json`. The command runner failed before it could read the notes skill because `codex-code-mode-host.exe` was missing. I could not inspect any file.",
  rhol002: '{ "changes": [], "files": [], "tests": [], "limits": [ "Blocked before source inspection. The execution tool could not start because codex-code-mode-host.exe was not found." ] }',
  rhol003: '{ "status": "blocked", "files": [], "changes": [], "tests": [], "limits": [ "The sandbox command host executable was missing. Workspace reads and the escalation attempt both failed." ] }',
  rhol004: "Blocked before I could read `REVIEW.md`. The command host executable was missing, also on the second attempt.",
  rhol005: "The trial was blocked before any Hub command ran. Codex could not start its command runner because `codex-code-mode-host.exe` is missing.",
};

const w = (over: Partial<RunWork>): RunWork => ({ ran: 0, refused: 0, failed: 0, ...over });
const feed = (p: StreamParser, lines: unknown[]) => {
  for (const l of lines) p.push(JSON.stringify(l));
  return p.observe();
};

describe("nothingRan: both the calls and the message have to say so", () => {
  const broken = w({ no_commands: true, problem: HOST });

  test("the false successes are caught, with what was missing", () => {
    for (const [id, text] of Object.entries(HOLLOW)) expect([id, nothingRan(text, broken)]).toEqual([id, `nothing the run tried could run: ${HOST}`]);
    for (const text of Object.values(HOLLOW)) expect(nothingRan(text, w({ failed: 3, problem: "spawn failed" }))).toContain("spawn failed");
    expect(nothingRan(`\`\`\`json\n${HOLLOW.rhol003}\n\`\`\``, broken)).toBeDefined();
    expect(nothingRan("## Result\n\nI couldn't run any command here.", broken)).toBeDefined();
    expect(nothingRan("Blocked, nothing done: every command was refused.", w({ refused: 2, problem: "requires approval" }))).toContain("requires approval");
  });

  test("the message alone is never enough, whatever it says", () => {
    for (const text of Object.values(HOLLOW)) {
      expect(nothingRan(text, undefined)).toBeUndefined();
      expect(nothingRan(text, w({ ran: 1, failed: 4 }))).toBeUndefined();
      expect(nothingRan(text, w({}))).toBeUndefined();
    }
  });

  test("a job that gave its answer stays done, even when no call could run", () => {
    for (const text of [
      "The change is right: the lock is taken before the read. I couldn't run the tests.",
      "I couldn't run `uname`, but /etc/os-release in the prompt says Ubuntu under WSL2.",
      "I couldn't run the tests. However, the diff has one fault: the timer is never cleared.",
      "PR 12 is waiting for review. It isn't blocked.",
      "3 findings.\n\n1. The error path can't be reached.",
      `Unable to run the suite here. ${"Finding: the parser drops the last line. ".repeat(40)}`,
      '{"status":"ok","findings":["can\'t be reached"],"limits":[]}',
      '{"answer":"The build is blocked by review","sources":[]}',
      "I couldn't find any bugs in the diff. The lock is released in finally.",
      "This can't be merged as is: `retry()` drops the abort signal on line 40.",
      "I couldn't run the tests here. The diff has one fault: the timer is never cleared.",
      "I couldn't run the tests: the command host is missing. The diff has one fault: the timer is never cleared.",
      "Blocked: do not merge. `finishRun` drops the error.",
      "Status: blocked by PR 71, which isn't merged.",
      "The run did nothing wrong: the retry is correct.",
      "Nothing was done wrong here.",
      "I couldn't find any session that mentions the timer.",
      '{"findings":[],"questions":[],"notes":["I could not find any problems in the diff."]}',
      '{"status":"blocked","findings":["finishRun drops the error"],"notes":[]}',
      '{"status":"blocked","pr":71}',
      '{"verdict":"blocked","findings":[],"notes":["Nothing done about the leak."]}',
      "The container cannot start because the command in CMD was not found.",
      "Title: Runner can't start when the host executable is missing",
      "I couldn't run the tests because the shell is unavailable. No changes needed in the diff.",
      "I couldn't open the file because the sandbox failed. The patch is missing a null check on line 12.",
      "Nothing was reviewed before the merge, so I'd revert PR 60.",
      '{"findings":[],"notes":["I could not run the tests because the command runner is missing."]}',
      '{"status":"blocked","blockers":["PR 71 isn\'t merged","CI is red on main"]}',
      '{"verdict":"approve","findings":[],"notes":["Read from the diff in the prompt."]}',
    ])
      expect([text.slice(0, 40), nothingRan(text, broken)]).toEqual([text.slice(0, 40), undefined]);
    // Only refusals: runs go on without a refused command all the time.
    for (const text of ["I couldn't run `uname`. The path style says Linux.", "Unable to push: that needs your approval. The commit message is below.", "Blocked: do not merge.", '{"verdict":"blocked","findings":["x"]}', HOLLOW.rhol001, HOLLOW.rhol003])
      expect(nothingRan(text, w({ refused: 1 }))).toBeUndefined();
  });
});

test("made-up endings: no good job is called blocked, and no hollow one passes without a word", async () => {
  const { good, hollow } = (await Bun.file(join(import.meta.dir, "fixtures/exec/final-messages.json")).json()) as { good: string[]; hollow: string[] };
  expect([good.length > 100, hollow.length > 25]).toEqual([true, true]);
  for (const work of [w({ failed: 1 }), w({ refused: 1 }), w({ no_commands: true })]) {
    expect(good.filter((t) => nothingRan(t, work))).toEqual([]);
    expect(hollow.filter((t) => !nothingRan(t, work) && !cautionFor("succeeded", work, t))).toEqual([]);
  }
});

describe("what each harness's tool calls came to", () => {
  const cmd = (id: string, status: string, exit_code: number | null, aggregated_output = "") => ({ type: "item.completed", item: { id, type: "command_execution", command: "x", aggregated_output, exit_code, status } });

  test("codex: a command that failed has run; one with exit code -1 never started; declined is refused", () => {
    expect(feed(codexParser(), [cmd("1", "completed", 0), cmd("2", "failed", 1, "2 tests failed"), cmd("3", "failed", 127), cmd("4", "failed", -1073741510)]).work).toEqual(w({ ran: 4 }));
    expect(feed(codexParser(), [cmd("1", "failed", -1, `${HOST}\nmore`), cmd("2", "failed", null), cmd("3", "declined", -1, "rejected")]).work).toEqual(w({ failed: 2, refused: 1, problem: HOST }));
    expect(feed(codexParser(), [{ type: "item.completed", item: { id: "1", type: "file_change", changes: [], status: "completed" } }, { type: "item.completed", item: { id: "2", type: "mcp_tool_call", status: "failed", error: { message: "no server" } } }, { type: "item.completed", item: { id: "3", type: "mcp_tool_call", status: "failed", result: { content: [] }, error: null } }]).work).toEqual(
      w({ ran: 2, failed: 1, problem: "no server" }),
    );
    // Started and never finished, messages, reasoning and to-do lists are no work done.
    expect(feed(codexParser(), [{ type: "item.started", item: { id: "1", type: "command_execution", command: "x", status: "in_progress" } }, { type: "item.completed", item: { type: "todo_list", items: [] } }, { type: "item.completed", item: { type: "agent_message", text: "hi" } }]).work).toBeUndefined();
  });

  test("codex: says at the start that it can't run commands; falling back to direct tools isn't that", () => {
    const warn = (message: string) => ({ type: "item.completed", item: { id: "0", type: "error", message } });
    expect(feed(codexParser(), [warn(NO_RUNNER)]).work).toEqual(w({ no_commands: true, problem: HOST }));
    expect(feed(codexParser(), [warn(NO_RUNNER.replace("Code mode will fail closed", "Falling back to direct tools"))]).work).toBeUndefined();
    expect(feed(codexParser(), [warn("Model metadata not found.")]).work).toBeUndefined();
  });

  test("claude: refused, broken and run are told apart; its own to-do list counts for nothing", () => {
    const use = (id: string, name: string, input = {}) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
    const res = (id: string, content: string, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
    const seen = feed(claudeParser(), [
      ...[use("a", "Bash"), res("a", "ok")],
      ...[use("b", "Bash"), res("b", "Exit code 1\nPermission denied", true)],
      ...[use("c", "Read"), res("c", "File does not exist.", true)],
      ...[use("d", "Bash"), res("d", "This command requires approval", true)],
      ...[use("e", "Bash"), res("e", "Exit code 1\nbwrap: No permissions to create new namespace", true)],
      ...[use("f", "Bash"), res("f", "spawn /bin/bash ENOENT", true)],
      ...[use("g", "TodoWrite"), res("g", "saved")],
      { type: "result", is_error: false, result: "x", permission_denials: [{ tool_use_id: "d", tool_name: "Bash", tool_input: {} }] },
    ]);
    expect(seen.work).toEqual(w({ ran: 3, refused: 1, failed: 2, problem: "This command requires approval" }));
    // The list of refusals is what it was: every wording of one, whether or not the command ran.
    expect(seen.denials!.map((d) => d.message)).toEqual(["Exit code 1", "This command requires approval", "Exit code 1"]);
    expect(feed(claudeParser(), [use("g", "TodoWrite"), res("g", "saved"), use("h", "TodoWrite"), res("h", "bad input", true)]).work).toBeUndefined();
    // A command whose own output speaks of spawning has run.
    expect(feed(claudeParser(), [use("h", "Bash"), res("h", "Exit code 1\nError: spawn git ENOENT", true)]).work).toEqual(w({ ran: 1 }));
  });

  test("antigravity: steps that ended, by how", () => {
    const step = (step_index: number, state: string, tool_info: Record<string, unknown>) => ({ event: "step_update", step_update: { step_type: "tool", step_index, state, tool_name: "run_command", tool_info } });
    expect(feed(antigravityParser(), [step(1, "RUNNING", {}), step(1, "DONE", { output: "ok" }), step(2, "ERROR", { error: { message: "permission denied" } }), step(3, "ERROR", { error: "failed to start the shell" }), step(4, "ERROR", { error: "no such file" }), step(5, "DONE", { output: "log: failed to start, permission denied" })]).work).toEqual(
      w({ ran: 3, refused: 1, failed: 1, problem: "permission denied" }),
    );
  });
});

describe("the blocked line in a JSON-only answer", () => {
  test("hub_blocked and hub_needs_input at the top level count; the same words elsewhere don't", () => {
    expect(parseFinalMarker('{"files":[],"hub_blocked":"no gh login"}')).toEqual({ state: "blocked", question: "no gh login" });
    expect(parseFinalMarker('```json\n{"hub_needs_input":"which branch?"}\n```')).toEqual({ state: "needs_input", question: "which branch?" });
    for (const t of ['{"hub_blocked":"none"}', '{"hub_blocked":""}', '{"hub_blocked":true}', '{"answer":42,"hub_blocked":"Not blocked"}', ...["No blockers", "Nothing is missing", "None - all done", "n/a - completed", "ok"].map((q) => JSON.stringify({ hub_blocked: q })), '{"a":{"hub_blocked":"x"}}', '[{"hub_blocked":"x"}]', '{"status":"blocked"}', 'It has {"hub_blocked":"x"} in it']) expect(parseFinalMarker(t)).toBeUndefined();
    expect(runInstructions("rabc234")).toContain('"hub_blocked"');
    expect(runInstructions("rabc234")).toContain("what you actually did");
  });
});

describe.skipIf(process.platform !== "linux")("supervise: how a run is recorded", () => {
  async function run(harness: "codex" | "claude", events: unknown[], opts: { finalMd?: string } = {}) {
    const bins = tmp("hub-work-bin-");
    const stream = join(bins, "stream.jsonl");
    writeFileSync(stream, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const bin = join(bins, harness);
    const md = opts.finalMd === undefined ? "" : `while [ $# -gt 0 ]; do [ "$1" = -o ] && printf '%s' '${opts.finalMd}' > "$2"; shift; done\n`;
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\n${md}cat "${stream}"\n`);
    chmodSync(bin, 0o755);
    const job = {
      id: "rabc234", harness, model: null, effort: null, profile: "read", prompt: "do it", title: "t", requester: "laptop", timeout_seconds: 60,
      repo: null, repo_path: null, workdir: "scratch", session_id: null, cancel_requested: false, session_native_id: null, harness_ref: null, resume: null,
    } as unknown as JobSpec;
    const dataDir = tmp("hub-work-data-");
    new Spool(dataDir, job.id).writeAtomic("spec.json", JSON.stringify({ job, claimed_at: 0, harness_config: { bin }, redact_patterns: [] }));
    const sent: RunFinishRequest[] = [];
    const reporter = { start: async () => ({}) as RunDetail, progress: async () => ({}) as RunDetail, finish: async (_: string, b: RunFinishRequest) => (sent.push(b), {} as RunDetail) };
    await supervise({ dataDir, id: job.id, reporter, workRoot: tmp("hub-work-root-"), pollMs: 20 });
    return sent[0]!;
  }
  const say = (text: string) => [{ type: "item.completed", item: { id: "m", type: "agent_message", text } }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }];
  const start = [{ type: "thread.started", thread_id: "01a00000-db2c-7d58-a449-3c4e75575bd3" }, { type: "turn.started" }];
  const warned = { type: "item.completed", item: { id: "0", type: "error", message: NO_RUNNER } };

  test("a Codex job on a machine that can't run commands is blocked, not succeeded, and says what was missing", async () => {
    for (const text of Object.values(HOLLOW)) {
      const b = await run("codex", [...start, warned, ...say(text)]);
      expect(b).toMatchObject({ state: "blocked", final_text: text, work: { ran: 0, no_commands: true } });
      expect(b.question).toContain("codex-code-mode-host.exe: host executable was not found");
    }
  });

  test("good jobs stay succeeded: work that ran, failing tests, an answer that needed no command", async () => {
    const ran = (exit_code: number) => ({ type: "item.completed", item: { id: "1", type: "command_execution", command: "bun test", aggregated_output: "", exit_code, status: exit_code ? "failed" : "completed" } });
    expect(await run("codex", [...start, ran(0), ...say("Done: merged the fix.")])).toMatchObject({ state: "succeeded", work: { ran: 1, refused: 0, failed: 0 } });
    expect(await run("codex", [...start, ran(1), ...say("Blocked: 2 tests fail on main as well.")])).toMatchObject({ state: "succeeded", work: { ran: 1 } });
    expect(await run("codex", [...start, warned, ...say("No findings: the diff in the prompt is right.")])).toMatchObject({ state: "succeeded" });
    const plain = await run("codex", [...start, ...say("42")]);
    expect(plain.state).toBe("succeeded");
    expect(plain.work).toBeUndefined();
  });

  test("a Claude job whose shell won't start is blocked; one with a refused command and an answer is not", async () => {
    const turn = (error: string, result: string) => [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content: error }] } },
      { type: "result", is_error: false, result },
    ];
    expect(await run("claude", turn("spawn /bin/bash ENOENT", "I couldn't list the folder: no shell starts here."))).toMatchObject({ state: "blocked", question: "nothing the run tried could run: spawn /bin/bash ENOENT" });
    expect(await run("claude", turn("This command requires approval", "running on Linux under WSL2; `uname` was denied"))).toMatchObject({ state: "succeeded", work: { refused: 1 } });
  });

  test("a secret in the reason is hidden before the reason is cut to size", async () => {
    const secret = "hunter2correcthorsebatterystaple99";
    const b = await run("codex", [...start, { type: "item.completed", item: { id: "1", type: "command_execution", command: "x", aggregated_output: `${"x".repeat(165)} postgres://admin:${secret}@db.example/x`, exit_code: -1, status: "failed" } }, ...say("I couldn't run any command here.")]);
    expect(b.state).toBe("blocked");
    expect(JSON.stringify({ q: b.question, w: b.work })).not.toContain("hunter2");
  });

  test("the blocked line counts too when Codex ended without a result event", async () => {
    expect(await run("codex", start, { finalMd: "Tried.\nHUB_BLOCKED: no gh login" })).toMatchObject({ state: "blocked", question: "no gh login" });
    expect(await run("codex", start, { finalMd: "All done." })).toMatchObject({ state: "succeeded" });
  });
});

describe("what the requester is told", () => {
  const T0 = Date.parse("2026-12-24T10:00:00Z");
  const config: HubConfig = hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: { claude: {}, openclaw: { notify: { telegram_group: "-1001234567" } } } } },
    targets: { "atticpc:claude": { default_model: "sonnet", models: ["sonnet"] } },
    rules: { dispatch_matrix: { atticpc: ["*"] }, max_runs_per_hour: 100 },
  });
  function finish(body: Record<string, unknown>) {
    const db = openDb(join(tmp("hub-work-db-"), "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const r = createRun(db, config, "atticpc", { to: "atticpc:claude", prompt: "p", notify: "openclaw:5" }, T0);
    claimRun(db, config, "atticpc", T0 + 1);
    startRun(db, config, "atticpc", r.id, {}, T0 + 2);
    return { run: finishRun(db, config, "atticpc", r.id, body, T0 + 3), spec: claimNotify(db, "atticpc", T0 + 4)! };
  }

  test("the counts reach the run, the wake-up and `hub runs show`; a clean success carries no caution", () => {
    const { run, spec } = finish({ state: "succeeded", final_text: "Merged.", work: { ran: 12, refused: 1, failed: 0, problem: "gh pr merge: requires approval" } });
    expect(run.work).toEqual({ ran: 12, refused: 1, failed: 0, problem: "gh pr merge: requires approval" });
    expect(run.caution).toBeNull();
    expect(formatRunDetail(run).join("\n")).toContain("  did:       12 tool calls ran, 1 refused (gh pr merge: requires approval)");
    expect(wakeMessage(spec)).toContain("What it did: 12 tool calls ran, 1 refused");
    expect(notifyNote(spec)).not.toContain("Check it");
  });

  test("a success that may be hollow says to read it first, everywhere the requester looks", () => {
    const { run, spec } = finish({ state: "succeeded", final_text: "The release notes are drafted.", work: { ran: 0, refused: 0, failed: 2, problem: "spawn bash ENOENT" } });
    expect(run.state).toBe("succeeded");
    expect(run.caution).toContain("none of its 2 tool calls ran, 2 couldn't run (spawn bash ENOENT)");
    expect(formatRunDetail(run).join("\n")).toContain("check:     the agent ended normally, but none of its");
    expect(wakeMessage(spec)).toContain("Check it first: ");
    for (const note of [notifyNote(spec), dmNote({ ...spec, topic: "dm" } as NotifySpec)]) expect(note).toContain("Check it: the agent ended normally");
    // OpenClaw and older nodes send no counts: the wording is all there is, so it is only said.
    expect(finish({ state: "succeeded", final_text: "Unable to reach the registry." }).run).toMatchObject({ state: "succeeded", work: null, caution: expect.stringContaining("blocked or not done") });
    expect(finish({ state: "succeeded", final_text: "The notes are saved.", work: { ran: 0, refused: 0, failed: 0, no_commands: true, problem: "no runner" } }).run.caution).toContain("no way to run commands (no runner)");
    expect(finish({ state: "succeeded", final_text: "I couldn’t push the branch or run the tests." }).run.caution).toBeTruthy();
  });

  test("a blocked run needs no caution, odd counts are dropped, and a secret in the reason is hidden", () => {
    const { run } = finish({ state: "blocked", question: "no shell", final_text: "Blocked.", work: { ran: -1, refused: "3", failed: 1.5, problem: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" } });
    expect(run).toMatchObject({ state: "blocked", caution: null, work: { ran: 0, refused: 0, failed: 0 } });
    expect(JSON.stringify(run.work)).not.toContain("abcdefghijklmnop");
    expect(cautionFor("failed", w({ failed: 2 }), "Blocked")).toBeNull();
    expect(workText(w({ no_commands: true, problem: "no runner" }))).toBe("it had no way to run commands (no runner)");
  });
});
