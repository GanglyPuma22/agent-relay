import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexAdapter, quotaFromTokenCount, resetCodexDiscoverCache } from "../src/agent/sources/codex.ts";
import type { SourceUnit } from "../src/agent/sources/types.ts";
import { TOOL_CALL_INPUT_HEAD_CHARS } from "../src/shared/limits.ts";

const HOME = join(import.meta.dir, "fixtures", "codex-0.156.x");
const MAIN_ID = "01a00000-79b3-7616-a803-9b1b3b060ff5";
const SUB_ID = "b487c413-4c54-8cde-bf4c-03e507ac05e0";
const GUARDIAN_ID = "742e7529-64ed-9419-c0f5-7e819cc772a2";
const DEGRADED_ID = "bc2397db-5aca-ab58-dc30-1a52c1d43669";

function findUnit(units: SourceUnit[], idFragment: string): SourceUnit {
  const u = units.find((u) => u.path?.includes(idFragment));
  if (!u) throw new Error(`fixture unit not found: ${idFragment}`);
  return u;
}

describe("codexAdapter.discover", () => {
  test("classifies main/subagent/guardian units and attaches known titles", async () => {
    const units = await codexAdapter.discover(HOME);
    expect(units.length).toBe(4);
    expect(findUnit(units, MAIN_ID).kind).toBe("main");
    expect(findUnit(units, MAIN_ID).title).toBe("Widget loader refactor");
    expect(findUnit(units, SUB_ID).kind).toBe("subagent");
    expect(findUnit(units, GUARDIAN_ID).kind).toBe("guardian");
    expect(findUnit(units, DEGRADED_ID).kind).toBe("main");
  });
});

describe("codexAdapter.read: main thread", () => {
  test("maps message roles, both tool-call shapes, delegation full text, skips reasoning/event_msg/world_state", async () => {
    const units = await codexAdapter.discover(HOME);
    const unit = findUnit(units, MAIN_ID);
    const result = await codexAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.degraded).toBeUndefined();
    expect(result.sessions.length).toBe(1);
    const session = result.sessions[0]!;
    expect(session.native_id).toBe(MAIN_ID);
    expect(session.kind).toBe("main");
    expect(session.cwd).toBe("/home/demo/project");
    expect(session.harness_version).toBe("0.156.1");
    expect(session.model).toBe("gpt-5-codex"); // harvested from turn_context
    expect(session.title).toBe("Widget loader refactor");
    expect(session.raw_ref).toBe(unit.path);

    expect(result.unknownTypeCounts["response_item:reasoning"]).toBe(1);
    expect(result.unknownTypeCounts["event_msg"]).toBe(1);
    expect(result.unknownTypeCounts["world_state"]).toBe(1);
    expect(result.unknownTypeCounts["turn_context"]).toBe(1);

    expect(result.events.filter((e) => e.role === "user").length).toBe(1);
    expect(result.events.filter((e) => e.role === "assistant").length).toBe(1);
    // 2 normal tool_call/result pairs (function_call+custom_tool_call) + 1 delegation pair
    expect(result.events.filter((e) => e.role === "tool_call").length).toBe(3);
    expect(result.events.filter((e) => e.role === "tool_result").length).toBe(3);

    const execCall = result.events.find((e) => e.tool_name === "exec_command")!;
    expect(execCall.text.length).toBeLessThanOrEqual(TOOL_CALL_INPUT_HEAD_CHARS);
    const execResult = result.events.find((e) => e.correlation_id === "call_1" && e.role === "tool_result")!;
    expect(execResult.text).toContain("…[trimmed");
    expect(execResult.text.startsWith("SRC-HEAD:")).toBe(true);
    expect(execResult.text.endsWith(":SRC-TAIL")).toBe(true);

    const patchCall = result.events.find((e) => e.tool_name === "apply_patch")!;
    expect(patchCall.text).toContain("Update File: widget_loader.py");
    const patchResult = result.events.find((e) => e.correlation_id === "call_2" && e.role === "tool_result")!;
    expect(patchResult.text).toContain("patch applied cleanly");

    const spawnCall = result.events.find((e) => e.tool_name === "spawn_agent")!;
    expect(spawnCall.text).toContain("agent_role");
    expect(spawnCall.text).toContain("review the diff");
    const spawnResult = result.events.find((e) => e.correlation_id === "call_3" && e.role === "tool_result")!;
    expect(spawnResult.text).not.toContain("…[trimmed");
    expect(spawnResult.text).toContain("Reviewer sub-agent report");
  });
});

describe("codexAdapter.read: multi-batch resume (regression)", () => {
  test("a later read() call, whose chunk no longer includes session_meta, still attaches events and reports the right kind", async () => {
    const units = await codexAdapter.discover(HOME);
    const unit = findUnit(units, MAIN_ID);
    expect(unit.nativeId).toBe(MAIN_ID); // discover()'s first-line peek

    // maxChars=1 forces read() to stop after the first substantive event
    // (session_meta itself contributes 0 to charBudget), simulating a
    // large file split across several ingest batches / read() calls.
    const first = await codexAdapter.read(unit, undefined, { maxChars: 1 });
    expect(first.degraded).toBeUndefined();
    expect(first.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(first.nextCursor)).not.toBe(JSON.stringify(undefined));

    const second = await codexAdapter.read(unit, first.nextCursor, { maxChars: 10_000_000 });
    // The bug this guards against: without unit.nativeId seeding, this
    // second call would degrade with "line seen before any session_meta
    // established a native_id" and silently drop the rest of the session.
    expect(second.degraded).toBeUndefined();
    expect(second.events.length).toBeGreaterThan(0);
    expect(second.events.every((e) => e.session_native_id === MAIN_ID)).toBe(true);
    // kind must still be reported correctly even though this chunk never
    // saw the session_meta line — a wrong value here would silently
    // reclassify the session on the server (kind isn't COALESCEd there).
    expect(second.sessions.length).toBe(1);
    expect(second.sessions[0]!.kind).toBe("main");
    expect(second.sessions[0]!.raw_ref).toBe(unit.path);

    const combined = [...first.events, ...second.events];
    expect(combined.filter((e) => e.role === "user").length).toBe(1);
    expect(combined.filter((e) => e.role === "assistant").length).toBe(1);
  });
});

describe("codexAdapter.read: subagent thread (light mode)", () => {
  test("keeps only user/assistant text, drops function_call/output, sets parent_id", async () => {
    const units = await codexAdapter.discover(HOME);
    const unit = findUnit(units, SUB_ID);
    const result = await codexAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.isLight).toBe(true);
    const session = result.sessions[0]!;
    expect(session.kind).toBe("subagent");
    expect(session.parent_id).toBe(MAIN_ID);

    expect(result.events.length).toBe(2);
    expect(result.events.every((e) => e.role === "user" || e.role === "assistant")).toBe(true);
    expect(result.events.some((e) => e.text.includes("Review the diff"))).toBe(true);
    expect(result.events.some((e) => e.text.includes("No blocking issues"))).toBe(true);
  });
});

describe("codexAdapter.read: guardian_review thread (light mode)", () => {
  test("classified as guardian with no parent (no thread_spawn present)", async () => {
    const units = await codexAdapter.discover(HOME);
    const unit = findUnit(units, GUARDIAN_ID);
    const result = await codexAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.isLight).toBe(true);
    const session = result.sessions[0]!;
    expect(session.kind).toBe("guardian");
    expect(session.parent_id).toBeUndefined();
    expect(result.events.length).toBe(2);
  });
});

describe("codexAdapter.read: degraded unit", () => {
  test("freezes at a message response_item missing 'role'", async () => {
    const units = await codexAdapter.discover(HOME);
    const unit = findUnit(units, DEGRADED_ID);
    const result = await codexAdapter.read(unit, undefined, { maxChars: 10_000_000 });

    expect(result.degraded).toBeDefined();
    expect(JSON.stringify(result.degraded)).not.toContain("should never be reached");
    expect(result.events.length).toBe(1);
    expect(result.events[0]!.text).toBe("first message is fine");
  });
});

describe("codexAdapter.isKnownVersion", () => {
  test("accepts 0.15x, rejects other majors", () => {
    expect(codexAdapter.isKnownVersion("0.156.1")).toBe(true);
    expect(codexAdapter.isKnownVersion("0.150.0")).toBe(true);
    expect(codexAdapter.isKnownVersion("0.155.0-alpha.9.2")).toBe(true); // Codex Desktop's bundled CLI
    expect(codexAdapter.isKnownVersion("0.9.0")).toBe(false);
    expect(codexAdapter.isKnownVersion("1.0.0")).toBe(false);
  });
});

function tempCodexHome(): { home: string; rollout: string } {
  const home = mkdtempSync(join(tmpdir(), "hub-codex-"));
  const dir = join(home, "sessions", "2026", "09", "25");
  mkdirSync(dir, { recursive: true });
  return { home, rollout: join(dir, "rollout-2026-09-25T10-00-00-abc.jsonl") };
}

const META = (id: string) =>
  JSON.stringify({
    timestamp: "2026-09-25T10:00:00.000Z",
    type: "session_meta",
    payload: { id, cwd: "/tmp/x", cli_version: "0.156.1", thread_source: "user" },
  }) + "\n";
const MSG = (text: string, timestamp: unknown = "2026-09-25T10:00:01.000Z") =>
  JSON.stringify({
    timestamp,
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  }) + "\n";
const TOKEN_COUNT = (
  timestamp: string,
  usedPercent: number,
  windowMinutes: number,
  resetsAt: number,
  limitId: string | null = "codex",
) =>
  JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {},
      rate_limits: {
        limit_id: limitId,
        limit_name: null,
        primary: { used_percent: usedPercent, window_minutes: windowMinutes, resets_at: resetsAt },
        secondary: null,
        credits: { has_credits: false, unlimited: false, balance: "0" },
        plan_type: "pro",
        rate_limit_reached_type: null,
      },
    },
  }) + "\n";

describe("codexAdapter.read: idle traffic (regression)", () => {
  test("a caught-up read, or one that only saw skipped lines, reports no session", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, META("idle-1") + MSG("hello"));
    const [unit] = await codexAdapter.discover(home);
    const first = await codexAdapter.read(unit!, undefined, { maxChars: 1_000_000 });
    expect(first.sessions.length).toBe(1);

    const idle = await codexAdapter.read(unit!, first.nextCursor, { maxChars: 1_000_000 });
    expect(idle.sessions).toEqual([]);
    expect(idle.events).toEqual([]);

    appendFileSync(rollout, JSON.stringify({ timestamp: "2026-09-25T10:00:02.000Z", type: "event_msg", payload: {} }) + "\n");
    const skippedOnly = await codexAdapter.read(unit!, idle.nextCursor, { maxChars: 1_000_000 });
    expect(skippedOnly.sessions).toEqual([]);
    expect(skippedOnly.rawBytesRead).toBeGreaterThan(0); // the cursor still moves past it
  });

  test("an unparseable timestamp falls back to now instead of NaN", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, META("ts-1") + MSG("hello", "not a date"));
    const [unit] = await codexAdapter.discover(home);
    const result = await codexAdapter.read(unit!, undefined, { maxChars: 1_000_000 });
    expect(Number.isFinite(result.events[0]!.ts)).toBe(true);
  });
});

describe("codexAdapter.discover: caching", () => {
  test("peeks each file once, but retries a file whose first line wasn't written yet", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, "");
    expect((await codexAdapter.discover(home))[0]!.nativeId).toBeUndefined();

    writeFileSync(rollout, META("cache-1"));
    expect((await codexAdapter.discover(home))[0]!.nativeId).toBe("cache-1");

    writeFileSync(rollout, META("changed")); // session_meta never changes in practice
    expect((await codexAdapter.discover(home))[0]!.nativeId).toBe("cache-1");
  });

  test("reloads titles when session_index.jsonl changes", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, META("title-1"));
    const index = join(home, "session_index.jsonl");
    writeFileSync(index, JSON.stringify({ id: "title-1", thread_name: "First" }) + "\n");
    expect((await codexAdapter.discover(home))[0]!.title).toBe("First");
    appendFileSync(index, JSON.stringify({ id: "title-1", thread_name: "Renamed" }) + "\n");
    expect((await codexAdapter.discover(home))[0]!.title).toBe("Renamed");
  });
});

describe("codexAdapter: forked sub-agent threads (regression)", () => {
  const CHILD = "child-thread";
  const PARENT = "parent-thread";
  const line = (type: string, payload: object) =>
    JSON.stringify({ timestamp: "2026-09-25T10:00:00.000Z", type, payload }) + "\n";
  const msg = (role: string, text: string) =>
    line("response_item", { type: "message", role, content: [{ type: "input_text", text }] });
  function forkedRollout(): string {
    return (
      line("session_meta", {
        id: CHILD,
        forked_from_id: PARENT,
        parent_thread_id: PARENT,
        subagent_history_start_ordinal: 4,
        thread_source: "subagent",
        cli_version: "0.156.1",
        source: { subagent: { thread_spawn: { parent_thread_id: PARENT } } },
      }) +
      line("session_meta", { id: PARENT, cli_version: "0.156.1", thread_source: "user" }) +
      msg("user", "parent question") +
      msg("assistant", "parent answer") +
      line("event_msg", { type: "thread_settings_applied" }) +
      line("event_msg", { type: "task_started" }) +
      msg("user", "child task") +
      msg("assistant", "child answer")
    );
  }

  test("everything is filed under the child, and the copied parent history is skipped", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, forkedRollout());
    const [unit] = await codexAdapter.discover(home);
    expect(unit!.nativeId).toBe(CHILD);
    expect(unit!.kind).toBe("subagent");

    const result = await codexAdapter.read(unit!, undefined, { maxChars: 1_000_000 });
    expect(result.sessions.map((s) => s.native_id)).toEqual([CHILD]);
    expect(result.sessions[0]!.parent_id).toBe(PARENT);
    expect(result.events.map((e) => [e.session_native_id, e.text])).toEqual([
      [CHILD, "child task"],
      [CHILD, "child answer"],
    ]);
    expect(result.unknownTypeCounts["copied_parent_history"]).toBe(3);
  });

  test("a fork whose copied history is still being written is provisional until it settles", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    const full = forkedRollout();
    const lines = full.split("\n");
    writeFileSync(rollout, lines.slice(0, 3).join("\n") + "\n"); // the ordinal's line isn't there yet
    let [unit] = await codexAdapter.discover(home);
    expect(unit!.provisional).toBe(true);
    expect(unit!.ownHistoryStart).toBeUndefined();

    writeFileSync(rollout, full);
    [unit] = await codexAdapter.discover(home);
    expect(unit!.provisional).toBeUndefined();
    expect(unit!.ownHistoryStart).toBeGreaterThan(0);
  });

  test("an unsettled file nobody has written to for a while is no longer provisional", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, '{"type":"session_meta","payload":{"id":"half'); // a first line that never finished
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(rollout, old, old);
    const [unit] = await codexAdapter.discover(home);
    expect(unit!.provisional).toBeUndefined();
    expect(unit!.nativeId).toBeUndefined();
  });

  test("a fork with an ordinal but no copied history keeps every line (the common case)", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    // Real files often carry an ordinal equal to their own line count and no parent session_meta.
    writeFileSync(
      rollout,
      line("session_meta", { id: CHILD, forked_from_id: PARENT, subagent_history_start_ordinal: 4, thread_source: "subagent" }) +
        line("event_msg", { type: "task_started" }) +
        msg("user", "child task") +
        msg("assistant", "child answer"),
    );
    const [unit] = await codexAdapter.discover(home);
    expect(unit!.ownHistoryStart).toBeUndefined();
    const result = await codexAdapter.read(unit!, undefined, { maxChars: 1_000_000 });
    expect(result.events.map((e) => e.text)).toEqual(["child task", "child answer"]);
    expect(result.unknownTypeCounts["copied_parent_history"]).toBeUndefined();
  });

  test("without discover()'s peek (a brand-new file), read() places the copied range itself", async () => {
    const { rollout } = tempCodexHome();
    writeFileSync(rollout, forkedRollout());
    const unit = { id: rollout, kind: "subagent" as const, path: rollout };
    const result = await codexAdapter.read(unit, undefined, { maxChars: 1_000_000 });
    expect(result.events.map((e) => [e.session_native_id, e.text])).toEqual([
      [CHILD, "child task"],
      [CHILD, "child answer"],
    ]);
  });
});

describe("quotaFromTokenCount", () => {
  const SAMPLE_PAYLOAD = {
    type: "token_count",
    info: {},
    rate_limits: {
      limit_id: "codex",
      limit_name: null,
      primary: { used_percent: 80.0, window_minutes: 10080, resets_at: 1800300000 },
      secondary: null,
      credits: { has_credits: false, unlimited: false, balance: "0" },
      plan_type: "pro",
      rate_limit_reached_type: null,
    },
  };

  test("a full payload: 7d window, used 80, resets_at converted ms->s->ms", () => {
    const obs = quotaFromTokenCount(SAMPLE_PAYLOAD, 1234);
    expect(obs).toEqual({
      observed_at: 1234,
      windows: [{ window: "7d", used_pct: 80, resets_at: 1800300000000 }],
    });
  });

  test("a 300-minute window maps to '5h'", () => {
    const obs = quotaFromTokenCount(
      { rate_limits: { limit_id: "codex", primary: { used_percent: 10, window_minutes: 300, resets_at: 111 } } },
      1,
    );
    expect(obs?.windows[0]!.window).toBe("5h");
  });

  test("secondary present yields two windows", () => {
    const obs = quotaFromTokenCount(
      {
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 10, window_minutes: 300, resets_at: 111 },
          secondary: { used_percent: 20, window_minutes: 4320, resets_at: 222 },
        },
      },
      1,
    );
    expect(obs?.windows.length).toBe(2);
    expect(obs?.windows[1]).toEqual({ window: "3d", used_pct: 20, resets_at: 222000 });
  });

  test("null (or absent) rate_limits yields undefined", () => {
    expect(quotaFromTokenCount({ rate_limits: null }, 1)).toBeUndefined();
    expect(quotaFromTokenCount({}, 1)).toBeUndefined();
    expect(quotaFromTokenCount(undefined, 1)).toBeUndefined();
  });

  test("a foreign limit_id (per-model side limit) is ignored", () => {
    const obs = quotaFromTokenCount(
      { rate_limits: { limit_id: "gpt-5-codex", primary: { used_percent: 10, window_minutes: 300, resets_at: 111 } } },
      1,
    );
    expect(obs).toBeUndefined();
  });

  test("a missing limit_id is treated as the account-wide 'codex' limit", () => {
    const obs = quotaFromTokenCount(
      { rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: 111 } } },
      1,
    );
    expect(obs).toBeDefined();
  });

  test("rate_limit_reached_type: 'primary' sets reached: true; null omits it", () => {
    const reached = quotaFromTokenCount(
      {
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 10, window_minutes: 300, resets_at: 111 },
          rate_limit_reached_type: "primary",
        },
      },
      1,
    );
    expect(reached?.reached).toBe(true);

    const notReached = quotaFromTokenCount(
      {
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 10, window_minutes: 300, resets_at: 111 },
          rate_limit_reached_type: null,
        },
      },
      1,
    );
    expect(notReached?.reached).toBeUndefined();
  });

  test("bad numbers: used_percent clamps to 0..100, non-positive resets_at becomes null, non-integer window is skipped", () => {
    const obs = quotaFromTokenCount(
      {
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 150, window_minutes: 300, resets_at: -5 },
          secondary: { used_percent: "not a number", window_minutes: 45.5, resets_at: 999 },
        },
      },
      1,
    );
    expect(obs?.windows.length).toBe(1); // secondary's non-integer window_minutes drops that window
    expect(obs?.windows[0]).toEqual({ window: "5h", used_pct: 100, resets_at: null });
  });

  test("a window without a usable used_percent is dropped, not read as 0%", () => {
    const obs = quotaFromTokenCount(
      {
        rate_limits: {
          primary: { used_percent: null, window_minutes: 300, resets_at: 111 },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: 222 },
        },
      },
      1,
    );
    expect(obs?.windows).toEqual([{ window: "7d", used_pct: 40, resets_at: 222_000 }]);
  });

  test("zero valid windows drops the whole observation", () => {
    const obs = quotaFromTokenCount(
      { rate_limits: { limit_id: "codex", primary: { used_percent: 10, window_minutes: 0 } } },
      1,
    );
    expect(obs).toBeUndefined();
  });
});

describe("codexAdapter.read: quota observations (token_count)", () => {
  test("keeps only the newest observation; events/cursor behavior is unchanged", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(
      rollout,
      META("quota-1") +
        MSG("hello") +
        TOKEN_COUNT("2026-09-25T10:00:02.000Z", 40, 300, 1790400000) +
        TOKEN_COUNT("2026-09-25T10:00:05.000Z", 80, 10080, 1800300000),
    );
    const [unit] = await codexAdapter.discover(home);
    const result = await codexAdapter.read(unit!, undefined, { maxChars: 1_000_000 });

    expect(result.quota).toEqual([
      {
        observed_at: Date.parse("2026-09-25T10:00:05.000Z"),
        windows: [{ window: "7d", used_pct: 80, resets_at: 1800300000000 }],
      },
    ]);
    // Unchanged from before: the token_count lines are still counted/skipped as event_msg.
    expect(result.unknownTypeCounts["event_msg"]).toBe(2);
    expect(result.events.length).toBe(1);
    expect(result.sessions.length).toBe(1);
    expect(JSON.stringify(result.nextCursor)).not.toBe(JSON.stringify(undefined));
  });

  test("no token_count lines: quota is omitted from the result", async () => {
    resetCodexDiscoverCache();
    const { home, rollout } = tempCodexHome();
    writeFileSync(rollout, META("quota-2") + MSG("hello"));
    const [unit] = await codexAdapter.discover(home);
    const result = await codexAdapter.read(unit!, undefined, { maxChars: 1_000_000 });
    expect(result.quota).toBeUndefined();
  });
});
