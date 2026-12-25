import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeParser, codexParser } from "../src/agent/exec/parsers.ts";
import type { RunObservation, StreamParser } from "../src/agent/exec/types.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "exec");

function readFixture(name: string): string[] {
  return readFileSync(join(FIXTURES, name), "utf8").split("\n");
}

/** Feeds every line to `parser`, recording observe() after each push. */
function replay(parser: StreamParser, lines: string[]): RunObservation[] {
  const snapshots: RunObservation[] = [];
  for (const line of lines) {
    parser.push(line);
    snapshots.push(parser.observe());
  }
  return snapshots;
}

describe("claudeParser: successful edit run", () => {
  const lines = readFixture("claude-2.1.282-edit-ok.jsonl");
  const snapshots = replay(claudeParser(), lines);
  const final = snapshots[snapshots.length - 1]!;

  test("captures session id and model from the init line", () => {
    expect(final.sessionNativeId).toBe("8d7ab15d-e94d-4f3a-bf32-f655c38dda59");
    expect(final.model).toBe("claude-haiku-4-5-20251001");
  });

  test("reports success with the final text", () => {
    expect(final.ok).toBe(true);
    expect(final.finalText).toBe("DONE");
  });

  test("tallies usage including cost", () => {
    expect(final.usage?.cost_usd).toBeGreaterThan(0);
  });

  test("captures the latest rate-limit state", () => {
    expect(final.rateLimit?.status).toBe("allowed");
    expect(typeof final.rateLimit?.resets_at).toBe("number");
  });

  test("activity tracks the Bash tool_use at some point in the run", () => {
    expect(snapshots.some((s) => s.activity?.startsWith("Bash: touch"))).toBe(true);
  });

  test("the result line isn't necessarily the last line, but the final snapshot still reflects it", () => {
    // fixture has a system/task_summary line after the result line
    expect(final.ok).toBe(true);
  });
});

describe("claudeParser: bad-model run", () => {
  const lines = readFixture("claude-2.1.282-bad-model.jsonl");
  const final = replay(claudeParser(), lines).at(-1)!;

  test("reports failure classified as a model error", () => {
    expect(final.ok).toBe(false);
    expect(final.errorKind).toBe("model");
    expect(final.error).toContain("no-such-model-xyz");
    expect(final.finalText).toBeUndefined();
  });
});

describe("codexParser: successful edit run", () => {
  const lines = readFixture("codex-0.156.1-edit-ok.jsonl");
  const snapshots = replay(codexParser(), lines);
  const final = snapshots[snapshots.length - 1]!;

  test("captures thread id", () => {
    expect(final.sessionNativeId).toBe("01a00000-8972-7a2b-94c9-0835bdae3df6");
  });

  test("reports success with the final agent message", () => {
    expect(final.ok).toBe(true);
    expect(final.finalText).toBe("DONE");
  });

  test("tallies token usage from turn.completed", () => {
    expect(final.usage?.output_tokens).toBe(157);
  });

  test("activity tracks the shell command at some point in the run", () => {
    expect(snapshots.some((s) => s.activity?.startsWith("$ "))).toBe(true);
  });
});

describe("codexParser: bad-model run", () => {
  const lines = readFixture("codex-0.156.1-bad-model.jsonl");
  const snapshots = replay(codexParser(), lines);
  const final = snapshots[snapshots.length - 1]!;

  test("reports failure classified as a model error", () => {
    expect(final.ok).toBe(false);
    expect(final.errorKind).toBe("model");
    expect(final.error).toContain("not supported");
  });

  test("the earlier item-level warning did not set ok", () => {
    // item.completed{item.type:"error"} arrives before turn.failed in this
    // fixture; ok must stay undefined until turn.failed, never flipped by
    // the warning itself.
    const beforeTurnFailed = snapshots[1]!; // after the item.completed warning line
    expect(beforeTurnFailed.ok).toBeUndefined();
  });

  test("a warning alone isn't work, so the model can still be called unavailable", () => {
    expect(final.worked).toBeUndefined();
  });
});

describe("worked: whether the harness started anything before failing", () => {
  test("codex: a command before a model error counts as work", () => {
    const parser = codexParser();
    parser.push(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
    parser.push(JSON.stringify({ type: "item.completed", item: { type: "error", message: "warning" } }));
    expect(parser.observe().worked).toBeUndefined();
    parser.push(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm i" } }));
    parser.push(JSON.stringify({ type: "turn.failed", error: { message: '{"status":400,"error":{"message":"model context window exceeded"}}' } }));
    expect(parser.observe()).toMatchObject({ worked: true, errorKind: "model" });
  });

  test("claude: a tool call counts as work; text alone doesn't", () => {
    const parser = claudeParser();
    parser.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "API Error: model not found" }] } }));
    expect(parser.observe().worked).toBeUndefined();
    parser.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "Bash", input: { command: "ls" } }] } }));
    expect(parser.observe().worked).toBe(true);
  });
});

describe("robustness", () => {
  test("garbage, blank, array, and \\r\\n lines don't throw and are tallied correctly", () => {
    const parser = claudeParser();
    parser.push("not json at all");
    parser.push("");
    parser.push("   ");
    parser.push("[1,2,3]");
    parser.push('{"type":"system","subtype":"init","model":"m","session_id":"s"}\r\n');
    const obs = parser.observe();
    expect(obs.lines).toBe(3); // blank lines are not counted
    expect(obs.badLines).toBe(2); // garbage text + JSON array
    expect(obs.sessionNativeId).toBe("s");
    expect(obs.model).toBe("m");
  });

  test("a result line with is_error missing is treated as success", () => {
    const parser = claudeParser();
    parser.push('{"type":"result","result":"fine"}');
    const obs = parser.observe();
    expect(obs.ok).toBe(true);
    expect(obs.finalText).toBe("fine");
  });

  test("a long multi-line error is collapsed to one line and bounded to 500 chars", () => {
    const parser = claudeParser();
    const longError = Array.from({ length: 20 }, (_, i) => `line ${i} of a very long failure message`).join("\n");
    expect(longError.length).toBeGreaterThan(500);
    parser.push(JSON.stringify({ type: "result", is_error: true, result: longError }));
    const obs = parser.observe();
    expect(obs.error).toBeDefined();
    expect(obs.error!.length).toBeLessThanOrEqual(500);
    expect(obs.error).not.toContain("\n");
    expect(obs.error!.endsWith("…")).toBe(true);
  });

  test("observe() returns an independent copy", () => {
    const parser = claudeParser();
    parser.push('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1,"rateLimitType":"w"}}');
    const first = parser.observe();
    first.activity = "mutated";
    first.usage = { cost_usd: 999 };
    first.rateLimit!.status = "mutated";
    const second = parser.observe();
    expect(second.activity).toBeUndefined();
    expect(second.usage).toBeUndefined();
    expect(second.rateLimit?.status).toBe("allowed");
  });

  test("rate_limit_event: reset times in ms and the account-wide usage windows", () => {
    const parser = claudeParser();
    parser.push(
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed_warning",
          resetsAt: 1800000000,
          rateLimitType: "seven_day",
          unifiedWindows: {
            five_hour: { utilization: 0.4, resetsAt: 1800000000 },
            seven_day: { utilization: 0.605, resetsAt: 1800600000 },
            seven_day_opus: { utilization: 1, resetsAt: 1800600000 },
            broken: "x",
          },
        },
      }),
    );
    const rl = parser.observe().rateLimit!;
    expect(rl.status).toBe("allowed_warning");
    expect(rl.resets_at).toBe(1800000000_000);
    expect(rl.window).toBe("seven_day");
    expect(rl.windows).toEqual([
      { window: "5h", used_pct: 40, resets_at: 1800000000_000 },
      { window: "7d", used_pct: 60.5, resets_at: 1800600000_000 },
    ]);
    const copy = parser.observe();
    copy.rateLimit!.windows![0]!.used_pct = 0;
    expect(parser.observe().rateLimit!.windows![0]!.used_pct).toBe(40);
  });
});

describe("synthesized errorKind classification", () => {
  test("claude: api_error_status 429 -> rate_limit", () => {
    const parser = claudeParser();
    parser.push(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: "Rate limited" }));
    expect(parser.observe().errorKind).toBe("rate_limit");
  });

  test("claude: 'Not logged in' result text -> auth", () => {
    const parser = claudeParser();
    parser.push(
      JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }),
    );
    expect(parser.observe().errorKind).toBe("auth");
  });

  test("codex: turn.failed with a plain-string message classifies by regex -> rate_limit", () => {
    const parser = codexParser();
    parser.push(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit" } }));
    const obs = parser.observe();
    expect(obs.ok).toBe(false);
    expect(obs.errorKind).toBe("rate_limit");
  });

  test("codex: turn.completed after turn.failed keeps ok false", () => {
    const parser = codexParser();
    parser.push(JSON.stringify({ type: "turn.failed", error: { message: "boom" } }));
    parser.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }));
    expect(parser.observe().ok).toBe(false);
  });
});

describe("claudeParser: who refused an action", () => {
  // Shapes from a 2.1.287 run in ask mode (decision_reason_type "hook" is the --ask hook's answer).
  const lines = [
    { type: "system", subtype: "init", session_id: "s-1", model: "m" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ps -eo pid,etimes" } }] } },
    {
      type: "system",
      subtype: "permission_denied",
      tool_name: "Bash",
      tool_use_id: "t1",
      decision_reason_type: "hook",
      decision_reason: "Refused: not needed for this test. Don't look for another way to do it: do the rest of the task and say what was refused.",
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Refused: not needed for this test. Don't look for another way to do it: do the rest of the task and say what was refused." }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "gh api user" } }] } },
    { type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "t2", decision_reason_type: "subcommandResults", message: "Permission to use Bash with command gh api user has been denied." },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "Permission to use Bash with command gh api user has been denied." }] } },
    {
      type: "result",
      is_error: false,
      result: "done",
      permission_denials: [
        { tool_use_id: "t1", tool_name: "Bash", tool_input: { command: "ps -eo pid,etimes" } },
        { tool_use_id: "t2", tool_name: "Bash", tool_input: { command: "gh api user" } },
      ],
    },
  ].map((l) => JSON.stringify(l));

  test("a refusal keeps the answer's reason (without the line meant for the model); each action is listed once", () => {
    const final = replay(claudeParser(), lines).at(-1)!;
    expect(final.denials).toEqual([
      { tool: "Bash", input: "ps -eo pid,etimes", message: "Refused: not needed for this test." },
      { tool: "Bash", input: "gh api user", message: "Permission to use Bash with command gh api user has been denied." },
    ]);
  });
});
