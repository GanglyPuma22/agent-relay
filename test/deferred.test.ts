import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInvocation, runInstructions } from "../src/agent/exec/harness.ts";
import { claudeParser } from "../src/agent/exec/parsers.ts";
import type { JobSpec } from "../src/shared/api.ts";

// Shapes from a recorded run's stream (claude 2.1.285, stream-json), cut down.
const init = { type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5" };
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id: string, text: string, isError = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] } });
const say = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const done = (text: string, extra: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 }, ...extra });
const started = (id: string, backgrounded: boolean) => ({ type: "system", subtype: "task_started", task_id: `task-${id}`, tool_use_id: id, is_backgrounded: backgrounded, task_type: "local_bash" });
const notice = (id: string, status: string) => ({ type: "system", subtype: "task_notification", task_id: `task-${id}`, tool_use_id: id, status, summary: "eas build" });
const build = toolUse("t1", "Bash", { command: "npx eas-cli build --platform ios > /tmp/build.log 2>&1", run_in_background: true });

function run(lines: unknown[]) {
  const p = claudeParser();
  for (const l of lines) p.push(JSON.stringify(l));
  return p.observe();
}

describe("deferred: work the agent left for after its turn", () => {
  test("a background build, then ScheduleWakeup, then the turn ends", () => {
    const obs = run([init, build, started("t1", true), toolResult("t1", "Command running in background with ID: b1"), toolUse("t2", "ScheduleWakeup", { delaySeconds: 600, prompt: "check the build" }), toolResult("t2", "scheduled"), say("Build started; waiting."), done("Build started; waiting.")]);
    expect(obs.ok).toBe(true);
    expect(obs.deferred).toStartWith("ScheduleWakeup");
  });

  test("a background task still running at the end", () => {
    const obs = run([init, build, started("t1", true), toolResult("t1", "running"), say("Started."), done("Started.")]);
    expect(obs.deferred).toBe("background: Bash: npx eas-cli build --platform ios > /tmp/build.log 2>&1");
  });

  test("foreground tasks, a background task that ended inside the turn, or a refused deferred tool are fine", () => {
    // Every Bash call is a task; only is_backgrounded ones count, and run_in_background in the input alone doesn't.
    expect(run([init, build, started("t1", false), notice("t1", "completed"), toolResult("t1", "ok"), done("Built.")]).deferred).toBeUndefined();
    expect(run([init, build, started("t1", true), toolResult("t1", "running"), notice("t1", "completed"), done("Built.")]).deferred).toBeUndefined();
    expect(run([init, toolUse("t2", "ScheduleWakeup", {}), toolResult("t2", "No such tool available: ScheduleWakeup", true), done("Done.")]).deferred).toBeUndefined();
  });

  test("each turn starts fresh; a resumed session's notice-only turn isn't the result", () => {
    // The reply after that: the killed build's notice, an empty turn answering it, then the real turn.
    const reply = run([
      notice("t1", "stopped"),
      done("", { origin: { kind: "task-notification" }, result_index: 0 }),
      init,
      toolUse("t3", "Bash", { command: "eas build:view" }),
      started("t3", false),
      notice("t3", "completed"),
      toolResult("t3", "FINISHED"),
      done("In review.", { result_index: 1 }),
    ]);
    expect([reply.ok, reply.finalText, reply.deferred]).toEqual([true, "In review.", undefined]);
    const twoTurns = run([init, toolUse("t2", "Monitor", {}), toolResult("t2", "watching"), done("waiting"), toolUse("t3", "Read", { file_path: "/x" }), toolResult("t3", "x"), done("Done.")]);
    expect(twoTurns.deferred).toBeUndefined();
    // A notice-only turn before any real one doesn't make a crash look like a success.
    expect(run([notice("t1", "stopped"), done("", { origin: { kind: "task-notification" } })]).ok).toBeUndefined();
  });

  test("a failed run isn't marked deferred (it already isn't a success)", () => {
    const obs = run([init, toolUse("t2", "Monitor", {}), { type: "result", is_error: true, result: "boom" }]);
    expect([obs.ok, obs.deferred]).toEqual([false, undefined]);
  });
});

describe("hub runs end with their turn", () => {
  const job = (harness: "claude" | "codex"): JobSpec => ({
    id: "rabc234",
    requester: "atticpc",
    harness,
    model: null,
    profile: "edit",
    title: "t",
    prompt: "p",
    timeout_seconds: 180 * 60,
    repo: null,
    repo_path: null,
    repo_policy: null,
    created_at: 0,
  });
  const opts = () => ({ bin: "x", cwd: "/tmp", spoolDir: mkdtempSync(join(tmpdir(), "hub-deferred-")), sessionId: "s" });

  test("claude: no background tasks, cron or deferred tools; a foreground command may run as long as the run", () => {
    const inv = buildInvocation(job("claude"), opts());
    expect(inv.argv[inv.argv.indexOf("--disallowedTools") + 1]).toBe("ScheduleWakeup,Monitor,Workflow");
    expect([inv.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, inv.env.CLAUDE_CODE_DISABLE_CRON, inv.env.BASH_MAX_TIMEOUT_MS]).toEqual(["1", "1", String(175 * 60 * 1000)]);
    expect(buildInvocation(job("codex"), opts()).env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
  });

  test("every harness is told the run ends with its turn", () => {
    expect(runInstructions("r1")).toContain("The run ends when your turn ends");
    expect(buildInvocation(job("codex"), opts()).stdin).toContain("--no-wait");
  });
});
