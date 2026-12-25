import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityCommandProblem, antigravityInvocation, antigravityWorkspaceProblem } from "../src/agent/exec/antigravity.ts";
import { antigravityParser } from "../src/agent/exec/parsers.ts";
import { preparePreflight, type HarnessPlan } from "../src/agent/exec/preflight.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { parseAccess, createRun, claimRun, startRun, finishRun, replyRun, getRunLog } from "../src/server/runs.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { JobSpec } from "../src/shared/api.ts";

function job(over: Partial<JobSpec> = {}): JobSpec {
  return {
    id: "ragy001",
    requester: "laptop",
    harness: "antigravity",
    model: "gemini-4-argon-high",
    effort: "high",
    profile: "edit",
    title: "test",
    prompt: "line one\nline two",
    timeout_seconds: 60,
    repo: null,
    repo_path: null,
    repo_policy: null,
    created_at: 0,
    ...over,
  };
}
const cfg = hubConfigSchema.parse({
  version: 1,
  services: { hub: { url: "http://localhost:7440", listen: "127.0.0.1:7440" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: { laptop: { os: "windows", harnesses: { antigravity: {} } } },
  rules: { dispatch_matrix: { laptop: ["*"] } },
  targets: { "laptop:antigravity": { default_model: "gemini-4-argon-high" } },
});

describe("Antigravity dispatch", () => {
  test("dispatch, result and reply retain the native conversation with a searchable session link", () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-agy-server-")), "hub.sqlite"));
    migrate(db, MIGRATIONS);
    try {
      const first = createRun(db, cfg, "laptop", { to: "laptop:antigravity", prompt: "hello", tags: ["test"] }, 1000);
      expect(claimRun(db, cfg, "laptop", 1001)?.harness).toBe("antigravity");
      startRun(db, cfg, "laptop", first.id, {}, 1002);
      const result = finishRun(
        db,
        cfg,
        "laptop",
        first.id,
        { state: "succeeded", final_text: "done", session_native_id: "conversation-1" },
        1003,
      );
      expect(result.session_native_id).toBe("conversation-1");
      expect(result.session_id).toBe("laptop:antigravity:conversation-1");
      expect(getRunLog(db, first.id, 10, 1003)?.session_id).toBe("laptop:antigravity:conversation-1");
      const next = replyRun(db, cfg, "laptop", first.id, { prompt: "continue", allow_commands: ["npm test"] }, 1004);
      expect(next.harness).toBe("antigravity");
      expect(claimRun(db, cfg, "laptop", 1005)?.resume).toMatchObject({ native_id: "conversation-1", workdir_id: first.id });
      expect(() => replyRun(db, cfg, "laptop", first.id, { prompt: "auto", mode: "auto" }, 1006)).toThrow();
    } finally {
      db.close();
    }
  });

  test("accepts a target and exact edit command, rejects unsupported access on new runs and replies", () => {
    expect(parseAccess(cfg, "laptop:antigravity", "edit", null, { allow_commands: ["npm test"] })?.allow_commands).toEqual(["npm test"]);
    for (const body of [
      { mode: "auto" },
      { mode: "ask" },
      { publish: true },
      { no_sandbox: true },
      { allow_hosts: ["example.com"] },
      { allow_commands: ["npm test *"] },
      { allow_commands: ["npm test; whoami"] },
      { allow_commands: ["git push"] },
    ]) {
      expect(() => parseAccess(cfg, "laptop:antigravity", "edit", null, body)).toThrow();
    }
    expect(() => parseAccess(cfg, "laptop:antigravity", "read", null, { allow_commands: ["npm test"] })).toThrow();
    expect(antigravityCommandProblem("node --version")).toBeUndefined();
    expect(antigravityCommandProblem("powershell -File test.ps1")).toBeDefined();
    expect(antigravityCommandProblem("C:/Windows/System32/cmd.exe /c whoami")).toBeDefined();
  });
  test("fails preflight on unvalidated operating systems", () => {
    const p = preparePreflight(job(), { workRoot: tmpdir(), harnessBin: "agy", os: "linux" });
    expect(p.preflight.ok).toBe(false);
    expect(p.preflight.problems[0]?.code).toBe("antigravity_policy");
  });
  test("rejects workspace executable customizations", () => {
    const cwd = mkdtempSync(join(tmpdir(), "hub-agy-hooks-"));
    expect(antigravityWorkspaceProblem([cwd])).toBeUndefined();
    mkdirSync(join(cwd, ".agents"));
    writeFileSync(join(cwd, ".agents", "hooks.json"), "{}");
    expect(antigravityWorkspaceProblem([cwd])).toContain("hooks.json");
  });
  test("isolates settings, preserves keyring locations, sends NDJSON and resumes the original home", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-agy-inv-"));
    const cwd = join(dir, "workspace"),
      read = join(dir, "reference");
    mkdirSync(cwd);
    mkdirSync(read);
    const plan = { antigravity: { reads: [read], readonly: [read], protected: [join(dir, "secret")], commands: ["npm test"] } } as Pick<
      HarnessPlan,
      "antigravity"
    >;
    const opts = {
      bin: "agy.exe",
      cwd,
      spoolDir: join(dir, "runs", "ragy001"),
      plan,
      instructions: "hub policy",
      env: { USERPROFILE: "original", APPDATA: "keyring", LOCALAPPDATA: "apps" },
    };
    const inv = antigravityInvocation(job(), opts);
    expect(inv.argv).not.toContain("--dangerously-skip-permissions");
    expect(inv.argv).toContain("--disable-slash-commands");
    expect(inv.env.APPDATA).toBe("keyring");
    expect(inv.env.LOCALAPPDATA).toBe("apps");
    expect(JSON.parse(inv.stdin).message.content).toContain("line one\nline two");
    const settings = JSON.parse(readFileSync(join(inv.env.USERPROFILE!, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
    expect(settings.permissions.allow).toEqual(["command(regex:^npm test$)"]);
    expect(settings.permissions.deny).toContain(`write_file(${read.replaceAll("\\", "/")})`);
    const reply = antigravityInvocation(job({ id: "ragy002", resume: { native_id: "conversation-1", workdir_id: "ragy001" } }), {
      ...opts,
      spoolDir: join(dir, "runs", "ragy002"),
    });
    expect(reply.env.USERPROFILE).toBe(inv.env.USERPROFILE);
    expect(reply.argv.slice(reply.argv.indexOf("--conversation"), reply.argv.indexOf("--conversation") + 2)).toEqual([
      "--conversation",
      "conversation-1",
    ]);
    const ro = antigravityInvocation(job({ profile: "read" }), {
      ...opts,
      plan: { antigravity: { ...plan.antigravity!, commands: [] } } as Pick<HarnessPlan, "antigravity">,
    });
    const roSettings = JSON.parse(readFileSync(join(ro.env.USERPROFILE!, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
    expect(roSettings.permissions.deny).toContain("write_file(*)");
    expect(roSettings.permissions.deny).toContain("command(*)");
    const agent = readFileSync(join(ro.env.USERPROFILE!, ".gemini", "config", "agents", "hub-run.md"), "utf8");
    expect(agent).not.toContain("run_command");
    expect(agent).not.toContain("write_to_file");
    expect(agent).not.toContain("invoke_subagent");
  });
});

describe("Antigravity stream", () => {
  test("authoritative final answer, tool refusals, per-turn usage and immutable observations", () => {
    const p = antigravityParser();
    const push = (x: unknown) => p.push(JSON.stringify(x));
    p.push("not json");
    push({ event: "future_event" });
    push({ event: "init", conversation_id: "session-1", init: { model: "gemini-4-argon-high" } });
    const step = {
      step_index: 3,
      state: "DONE",
      step_type: "agent_response",
      text_delta: "fragment",
      usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 2 },
    };
    push({ event: "step_update", step_update: step });
    push({ event: "step_update", step_update: step });
    push({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "ERROR",
        step_type: "tool",
        tool_name: "write_to_file",
        tool_info: { parameters: { TargetFile: "outside.txt" }, error: { message: "Permission denied" } },
      },
    });
    push({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "session-1",
        response: "final answer",
        usage: { input_tokens: 100, output_tokens: 40 },
      },
    });
    expect(p.observe()).toMatchObject({
      ok: true,
      finalText: "final answer",
      sessionNativeId: "session-1",
      worked: true,
      badLines: 1,
      usage: { input_tokens: 10, output_tokens: 4, cached_input_tokens: 2 },
      denials: [{ tool: "write_to_file", input: "outside.txt", message: "Permission denied" }],
    });
    p.observe().denials![0]!.message = "mutated";
    expect(p.observe().denials![0]!.message).toBe("Permission denied");
  });
  test("missing result is not success; errors cannot turn into success; WAITING needs input", () => {
    const p = antigravityParser();
    p.push('{"event":"init","conversation_id":"s"}');
    expect(p.observe().ok).toBeUndefined();
    p.push(JSON.stringify({ event: "result", result: { status: "ERROR", error: "invalid model selection" } }));
    p.push(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "late" } }));
    expect(p.observe().ok).toBe(false);
    const q = antigravityParser();
    q.push(JSON.stringify({ event: "result", result: { status: "WAITING", response: "Which file?" } }));
    expect(q.observe().needsInput).toBe("Which file?");
    for (const [message, kind] of [
      ["authentication required", "auth"],
      ["rate limit exceeded", "rate_limit"],
      ["invalid model selection", "model"],
    ] as const) {
      const e = antigravityParser();
      e.push(JSON.stringify({ status: "ERROR", error: message }));
      expect(e.observe().errorKind).toBe(kind);
    }
  });
});
