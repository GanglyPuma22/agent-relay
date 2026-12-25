import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAdapter } from "../src/agent/sources/claude.ts";
import type { SourceUnit } from "../src/agent/sources/types.ts";
import { TOOL_CALL_INPUT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS } from "../src/shared/limits.ts";

const HOME = join(import.meta.dir, "fixtures", "claude-2.1.x");
const SID = "11111111-1111-1111-1111-111111111111";
const DEGRADED_SID = "22222222-2222-2222-2222-222222222222";

function findUnit(units: SourceUnit[], suffix: string): SourceUnit {
  const u = units.find((u) => u.path?.endsWith(suffix));
  if (!u) throw new Error(`fixture unit not found: ${suffix}`);
  return u;
}

describe("claudeAdapter.discover", () => {
  test("finds one main unit and one subagent unit", async () => {
    const units = await claudeAdapter.discover(HOME);
    const main = units.filter((u) => u.kind === "main");
    const sub = units.filter((u) => u.kind === "subagent");
    expect(main.length).toBe(2); // happy-path session + degraded session
    expect(sub.length).toBe(1);
  });
});

describe("claudeAdapter.read: main session", () => {
  test("a Claude token where a long tool result is cut leaves nothing of itself", async () => {
    const home = mkdtempSync(join(tmpdir(), "hub-claude-cut-"));
    const sid = "11111111-2222-4333-8444-555555555555";
    const dir = join(home, "projects", "-w");
    mkdirSync(dir, { recursive: true });
    const secret = "Zq9_".repeat(20);
    const content = `${"a".repeat(9_000)} sk-ant-oat01-${secret}${"b".repeat(TOOL_RESULT_TAIL_CHARS - 40)}`;
    const line = { type: "user", uuid: "u1", sessionId: sid, timestamp: "2026-12-22T00:00:00.000Z", cwd: "/w", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: content.replace("bbb", " bb") }] } };
    writeFileSync(join(dir, `${sid}.jsonl`), `${JSON.stringify(line)}\n`);
    const unit = findUnit(await claudeAdapter.discover(home), `${sid}.jsonl`);
    const { events } = await claudeAdapter.read(unit, undefined, { maxChars: 10_000_000 });
    expect(events).toHaveLength(1);
    expect(events[0]!.text).not.toContain("Zq9_");
  });

  test("maps roles, truncates tool calls/results, indexes delegation fully, skips thinking/image", async () => {
    const units = await claudeAdapter.discover(HOME);
    const unit = findUnit(units, `${SID}.jsonl`);
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.degraded).toBeUndefined();
    expect(result.sessions.length).toBe(1);
    const session = result.sessions[0]!;
    expect(session.native_id).toBe(SID);
    expect(session.kind).toBe("main");
    expect(session.cwd).toBe("/home/demo/project");
    expect(session.git_branch).toBe("main");
    expect(session.harness_version).toBe("2.1.280");
    expect(session.model).toBe("claude-opus-5");
    expect(session.raw_ref).toBe(unit.path);
    expect(session.started_at).toBeLessThan(session.last_event_at!);

    expect(session.title).toBe("Demo Session");

    // unknown types counted, not turned into events (title lines are consumed, not counted)
    expect(result.unknownTypeCounts["custom-title"]).toBeUndefined();
    expect(result.unknownTypeCounts["mode"]).toBe(1);
    expect(result.unknownTypeCounts["permission-mode"]).toBe(1);

    const roles = result.events.map((e) => e.role);
    expect(roles).not.toContain("thinking");
    // exactly one user text, one assistant text, one Bash tool_call, one
    // Bash tool_result, one delegation tool_call, one delegation tool_result
    expect(result.events.filter((e) => e.role === "user").length).toBe(1);
    expect(result.events.filter((e) => e.role === "assistant").length).toBe(1);
    expect(result.events.filter((e) => e.role === "tool_call").length).toBe(2);
    expect(result.events.filter((e) => e.role === "tool_result").length).toBe(2);

    const bashCall = result.events.find((e) => e.tool_name === "Bash")!;
    expect(bashCall.text.length).toBeLessThanOrEqual(TOOL_CALL_INPUT_HEAD_CHARS);
    expect(bashCall.text).toContain("cat /home/demo/project/widget.js");

    const bashResult = result.events.find((e) => e.correlation_id === "tool_1" && e.role === "tool_result")!;
    expect(bashResult.orig_len).toBe(5016);
    expect(bashResult.text).toContain("…[trimmed");
    expect(bashResult.text.startsWith("STARTMARK")).toBe(true);
    expect(bashResult.text.endsWith("ENDMARK")).toBe(true);

    const delegationCall = result.events.find((e) => e.tool_name === "Agent")!;
    expect(delegationCall.text).toContain("Investigate flaky test");
    expect(delegationCall.text).toContain("root cause");
    // the prompt is well past the normal 512-char tool_call truncation point;
    // seeing its trailing marker proves delegation calls are NOT truncated there.
    expect(delegationCall.text).toContain("END-OF-DELEGATION-PROMPT-MARKER");

    const delegationResult = result.events.find(
      (e) => e.correlation_id === "tool_2" && e.role === "tool_result",
    )!;
    expect(delegationResult.text).not.toContain("…[trimmed");
    expect(delegationResult.text).toContain("race condition in the widget loader");

    // cursor reaches EOF; re-reading with it returns nothing new
    const again = await claudeAdapter.read(unit, result.nextCursor, { maxChars: 10_000_000 });
    expect(again.events.length).toBe(0);
    expect(again.sessions.length).toBe(0);
  });

  test("respects a char budget mid-file and resumes from the returned cursor", async () => {
    const units = await claudeAdapter.discover(HOME);
    const unit = findUnit(units, `${SID}.jsonl`);
    const first = await claudeAdapter.read(unit, undefined, { maxChars: 1 });
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events.length).toBeLessThan(6);

    const second = await claudeAdapter.read(unit, first.nextCursor, { maxChars: 10_000_000 });
    const combinedRoles = [...first.events, ...second.events].map((e) => `${e.role}:${e.tool_name ?? ""}`);
    expect(combinedRoles.filter((r) => r.startsWith("tool_call")).length).toBe(2);
  });
});

describe("claudeAdapter.read: degraded unit", () => {
  test("freezes the cursor at the line missing 'message' and reports a structural sample", async () => {
    const units = await claudeAdapter.discover(HOME);
    const unit = findUnit(units, `${DEGRADED_SID}.jsonl`);
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.degraded).toBeDefined();
    expect(result.degraded!.sample.keys).toBeDefined();
    expect(JSON.stringify(result.degraded)).not.toContain("should never be reached");
    // only the first (valid) line was processed
    expect(result.events.length).toBe(1);
    expect(result.events[0]!.text).toBe("first message is fine");

    // re-reading with the frozen cursor reproduces the same freeze, not progress
    const again = await claudeAdapter.read(unit, result.nextCursor, { maxChars: 10_000_000 });
    expect(again.degraded).toBeDefined();
    expect(again.events.length).toBe(0);
  });
});

describe("claudeAdapter.read: subagent (light mode)", () => {
  test("keeps only user/assistant text and drops tool_use/tool_result", async () => {
    const units = await claudeAdapter.discover(HOME);
    const unit = findUnit(units, "subagents/agent-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl");
    expect(unit.kind).toBe("subagent");
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.isLight).toBe(true);
    expect(result.sessions.length).toBe(1);
    const session = result.sessions[0]!;
    expect(session.kind).toBe("subagent");
    expect(session.parent_id).toBe(SID);
    expect(session.native_id).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");

    expect(result.events.length).toBe(2); // the two text turns only
    expect(result.events.every((e) => e.role === "user" || e.role === "assistant")).toBe(true);
    expect(result.events.some((e) => e.text.includes("check the flaky widget test"))).toBe(true);
    expect(result.events.some((e) => e.text.includes("added a retry guard"))).toBe(true);
  });
});

describe("claudeAdapter.isKnownVersion", () => {
  test("accepts 2.1.x, rejects other majors", () => {
    expect(claudeAdapter.isKnownVersion("2.1.280")).toBe(true);
    expect(claudeAdapter.isKnownVersion("2.1.5")).toBe(true);
    expect(claudeAdapter.isKnownVersion("3.0.0")).toBe(false);
    expect(claudeAdapter.isKnownVersion("garbage")).toBe(false);
  });
});

describe("claudeAdapter.read: multi-block lines get distinct seq values", () => {
  test("a text+tool_use assistant turn on one JSONL line produces two events with unique seq", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-claude-multiblock-"));
    const projectDir = join(dir, "projects", "demo");
    mkdirSync(projectDir, { recursive: true });
    const sid = "33333333-3333-3333-3333-333333333333";
    const line = {
      type: "assistant",
      uuid: "a1",
      sessionId: sid,
      cwd: "/home/demo/multiblock",
      gitBranch: "main",
      version: "2.1.280",
      timestamp: "2026-09-24T00:00:00.000Z",
      isSidechain: false,
      message: {
        role: "assistant",
        model: "claude-opus-5",
        content: [
          { type: "text", text: "let me check that file" },
          { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "/tmp/x" } },
        ],
      },
    };
    writeFileSync(join(projectDir, `${sid}.jsonl`), JSON.stringify(line) + "\n");

    const units = await claudeAdapter.discover(dir);
    const unit = units.find((u) => u.path?.endsWith(`${sid}.jsonl`))!;
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.degraded).toBeUndefined();
    expect(result.events.length).toBe(2);
    const [textEvent, toolEvent] = result.events;
    // Both events came from the same physical line, so raw_pos (the plain
    // byte offset) is identical, but seq (the DB uniqueness key) must not be.
    expect(textEvent!.raw_pos).toBe(toolEvent!.raw_pos);
    expect(textEvent!.seq).not.toBe(toolEvent!.seq);
    expect(new Set(result.events.map((e) => e.seq)).size).toBe(result.events.length);
  });
});

describe("claudeAdapter.read: titles", () => {
  function titledFile(lines: object[]): SourceUnit {
    const dir = mkdtempSync(join(tmpdir(), "hub-claude-title-"));
    const projectDir = join(dir, "projects", "p");
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, "s.jsonl");
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return { id: path, kind: "main", path };
  }

  test("an ai-title names the session", async () => {
    const unit = titledFile([{ type: "ai-title", aiTitle: "  Fix replay on resume ", sessionId: "s1" }]);
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 1_000_000 });
    expect(result.sessions).toEqual([{ native_id: "s1", kind: "main", title: "Fix replay on resume", raw_ref: unit.path }]);
    expect(result.events).toEqual([]);
  });

  test("a custom title beats an ai-title in the same read, whatever the order", async () => {
    const unit = titledFile([
      { type: "ai-title", aiTitle: "auto one", sessionId: "s1" },
      { type: "custom-title", customTitle: "Mine", sessionId: "s1" },
      { type: "ai-title", aiTitle: "auto two", sessionId: "s1" },
    ]);
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 1_000_000 });
    expect(result.sessions[0]!.title).toBe("Mine");
  });

  test("a later custom title (a rename) wins", async () => {
    const unit = titledFile([
      { type: "custom-title", customTitle: "Old", sessionId: "s1" },
      { type: "custom-title", customTitle: "New", sessionId: "s1" },
    ]);
    const result = await claudeAdapter.read(unit, undefined, { maxChars: 1_000_000 });
    expect(result.sessions[0]!.title).toBe("New");
  });
});
