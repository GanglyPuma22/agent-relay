import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBlocked, parseFinalMarker, parseNeedsInput, runInstructions } from "../src/agent/exec/harness.ts";
import { formatReport } from "../src/cli/report.ts";
import { exitCodeFor } from "../src/cli/runs.ts";
import { dispatchedByPerson } from "../src/cli/delegate.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { buildReport } from "../src/server/report.ts";
import { looksHollow } from "../src/shared/work.ts";
import { claimRun, createRun, expireQuestions, finishRun, getRun, listRuns, replyRun, startRun } from "../src/server/runs.ts";
import type { Database } from "bun:sqlite";
import { reportFinish } from "../src/agent/exec/supervisor.ts";
import { Spool } from "../src/agent/exec/spool.ts";
import { HubClientError } from "../src/shared/client.ts";
import type { RunDetail, RunFinishRequest } from "../src/shared/api.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const DAY = 86_400_000;

function config(rules: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: { notify: { telegram_dm: "123456789" } } } },
      laptop: { os: "linux", harnesses: { claude: {} } },
    },
    targets: { "atticpc:claude": { default_model: "sonnet", models: ["sonnet"] } },
    rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["*"] }, max_runs_per_hour: 100, ...rules },
  });
}

function db(): Database {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-blocked-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  return d;
}

let session = 0;
/** Runs one dispatch to its end with `finish` as the node's report. */
function runTo(
  d: Database,
  c: HubConfig,
  at: number,
  body: Record<string, unknown>,
  finish: Record<string, unknown>,
  parent?: string,
  requester = "atticpc",
) {
  const r = parent ? replyRun(d, c, requester, parent, body, at) : createRun(d, c, requester, { to: "atticpc:claude", ...body }, at);
  claimRun(d, c, "atticpc", at + 1);
  const native = `7b9d6923-7eb9-4ea9-8b31-${String(++session).padStart(12, "0")}`;
  startRun(d, c, "atticpc", r.id, { session_native_id: native }, at + 2);
  return finishRun(d, c, "atticpc", r.id, { session_native_id: native, ...finish }, at + 3);
}

describe("final-line markers", () => {
  test("HUB_BLOCKED becomes blocked with what is missing; HUB_NEEDS_INPUT stays a question", () => {
    expect(parseBlocked("tried\nHUB_BLOCKED: no `pandoc` on PATH")).toBe("no `pandoc` on PATH");
    expect(parseBlocked("**HUB_BLOCKED: sandbox host missing**")).toBe("sandbox host missing");
    expect(parseBlocked("HUB_BLOCKED:")).toBe("(nothing said about what is missing)");
    // A closing sentence after the line doesn't undo it; a message that goes on, or one that only quotes the line, isn't blocked.
    expect(parseBlocked("HUB_BLOCKED: x\n\nI stopped there and changed nothing.")).toBe("x");
    expect(parseBlocked(`HUB_BLOCKED: x\n${"and so on. ".repeat(80)}`)).toBeUndefined();
    expect(parseBlocked("HUB_BLOCKED: x\none\ntwo\nthree\nfour")).toBeUndefined();
    expect(parseBlocked("The prompt ends with:\n`HUB_BLOCKED: x`\nand hub reads it.")).toBeUndefined();
    expect(parseBlocked("The prompt ends with:\n```\nHUB_BLOCKED: x\n```\nand hub reads it.")).toBeUndefined();
    // A longer fence may show a shorter one, and only its own kind closes it.
    expect(parseBlocked("An example:\n````\n```\nHUB_BLOCKED: x\n````\nThat is all.")).toBeUndefined();
    expect(parseBlocked("An example:\n```\n> ```\nHUB_BLOCKED: x\n```\nThat is all.")).toBeUndefined();
    expect(parseBlocked("> The last line is then\nHUB_BLOCKED: x\n\nThat is all.")).toBeUndefined();
    expect(parseBlocked("> The last line\nis then\nHUB_BLOCKED: x\n\nThat is all.")).toBeUndefined();
    expect(parseBlocked("> make failed\n\nI stopped.\nHUB_BLOCKED: x\n\nThat is all.")).toBe("x");
    expect(parseBlocked("An example:\n~~~\n```\nHUB_BLOCKED: x\n~~~\nThat is all.")).toBeUndefined();
    expect(parseBlocked("An example:\n<pre>\nHUB_BLOCKED: x\n</pre>\nThat is all.")).toBeUndefined();
    expect(parseBlocked("I ran <code>make</code>:\n<pre>no pandoc</pre>\nHUB_BLOCKED: x\nThat is all.")).toBe("x");
    expect(parseBlocked("- ```\n  HUB_BLOCKED: x\n  ```\nThat is all.")).toBeUndefined();
    expect(parseBlocked("1. ```sh\n   make\n   ```\nHUB_BLOCKED: x\nThat is all.")).toBe("x");
    expect(parseBlocked("> ```\n> make\n\nHUB_BLOCKED: x\nThat is all.")).toBe("x");
    expect(parseBlocked("I ran:\n```sh\nmake\n```\nHUB_BLOCKED: x\nThat is all.")).toBe("x");
    expect(parseBlocked("I would write HUB_BLOCKED: x\nif it were.")).toBeUndefined();
    // Filled in to say nothing is missing, told as part of a story, or shown as an indented example.
    expect(parseFinalMarker("All tests pass.\nHUB_BLOCKED: none\n\nThe PR is ready.")).toBeUndefined();
    expect(parseFinalMarker("HUB_NEEDS_INPUT: none\nHUB_BLOCKED: N/A.")).toBeUndefined();
    expect(parseBlocked("At first I hit\nHUB_BLOCKED: gh auth missing\nbut then found the token and finished.")).toBeUndefined();
    expect(parseBlocked("The line is:\n\n    HUB_BLOCKED: gone\n\nI updated the docs.")).toBeUndefined();
    expect(parseBlocked("HUB_BLOCKED: <what is missing>\n\nI updated the docs.")).toBeUndefined();
    expect(parseBlocked("HUB_BLOCKED: no network, none of the hosts answer")).toBe("no network, none of the hosts answer");
    expect(parseFinalMarker("HUB_BLOCKED: old\nHUB_NEEDS_INPUT: newer?")).toEqual({ state: "needs_input", question: "newer?" });
    expect(parseNeedsInput("done\nHUB_BLOCKED: x")).toBeUndefined();
    expect(parseFinalMarker("x\nHUB_BLOCKED: gh auth")).toEqual({ state: "blocked", question: "gh auth" });
    expect(parseFinalMarker("x\nHUB_NEEDS_INPUT: which branch?")).toEqual({ state: "needs_input", question: "which branch?" });
    expect(parseFinalMarker("all done")).toBeUndefined();
    expect(parseFinalMarker(undefined)).toBeUndefined();
  });

  test("the prompt contract names both markers", () => {
    const text = runInstructions("rabc123");
    expect(text).toContain("HUB_NEEDS_INPUT: <your question>");
    expect(text).toContain("HUB_BLOCKED: <what is missing>");
  });

  test("blocked exits like needs_input", () => {
    expect(exitCodeFor({ state: "blocked" })).toBe(3);
    expect(exitCodeFor({ state: "needs_input" })).toBe(3);
  });
});

describe("who a question is for", () => {
  test("the requester by default, the owner when a person dispatched it or it wakes the owner", () => {
    const d = db();
    const c = config();
    const agent = runTo(d, c, T0, { prompt: "a" }, { state: "blocked", question: "no tool" });
    expect(agent.state).toBe("blocked");
    expect(agent.question).toBe("no tool");
    expect(agent.question_for).toBe("requester");
    expect(runTo(d, c, T0 + 10, { prompt: "b", by_person: true }, { state: "needs_input", question: "?" }).question_for).toBe("owner");
    expect(runTo(d, c, T0 + 20, { prompt: "c", notify: "telegram:dm" }, { state: "needs_input", question: "?" }).question_for).toBe("owner");
    expect(runTo(d, c, T0 + 30, { prompt: "d" }, { state: "succeeded", final_text: "ok" }).question_for).toBeNull();
  });

  test("hub d counts as a person only in a terminal with no agent harness around it", () => {
    expect(dispatchedByPerson({}, true)).toBe(true);
    expect(dispatchedByPerson({}, false)).toBe(false);
    expect(dispatchedByPerson({ CLAUDECODE: "1" }, true)).toBe(false);
    expect(dispatchedByPerson({ HUB_RUN_ID: "rabc123" }, true)).toBe(false);
  });
});

describe("closing the loop", () => {
  test("a reply child that succeeds resolves its needs_input parent (and the chain above it)", () => {
    const d = db();
    const c = config();
    const root = runTo(d, c, T0, { prompt: "build it" }, { state: "needs_input", question: "which target?" });
    const mid = runTo(d, c, T0 + 10, { prompt: "the x86 one" }, { state: "blocked", question: "no compiler" }, root.id);
    expect(getRun(d, c, root.id, T0 + 20)!.resolution).toBe("replied");
    const fixed = runTo(d, c, T0 + 20, { prompt: "installed, go on" }, { state: "succeeded", final_text: "built" }, mid.id);
    for (const id of [root.id, mid.id]) {
      const r = getRun(d, c, id, T0 + 30)!;
      expect(r.resolution).toBe("answered");
      expect(r.resolved_by).toBe(fixed.id);
      expect(r.resolved_at).toBe(T0 + 23);
      expect(r.state).not.toBe("succeeded"); // the state is kept
    }
  });

  test("sending a reply hands the open question to the reply, whatever the reply ends in", () => {
    const d = db();
    const c = config();
    const root = runTo(d, c, T0, { prompt: "p" }, { state: "needs_input", question: "?" });
    const reply = replyRun(d, c, "atticpc", root.id, { prompt: "answer" }, T0 + 10);
    const parent = getRun(d, c, root.id, T0 + 11)!;
    expect(parent.resolution).toBe("replied");
    expect(parent.resolved_by).toBe(reply.id);
    expect(listRuns(d, { state: "open" }, T0 + 11).map((x) => x.id)).toEqual([]);
    claimRun(d, c, "atticpc", T0 + 12);
    startRun(d, c, "atticpc", reply.id, {}, T0 + 13);
    finishRun(d, c, "atticpc", reply.id, { state: "blocked", question: "no tool" }, T0 + 14);
    expect(getRun(d, c, root.id, T0 + 15)!.resolution).toBe("replied");
    expect(listRuns(d, { state: "open" }, T0 + 15).map((x) => x.id)).toEqual([reply.id]); // one conversation, one open question
  });

  test("redispatch matches only root runs from the same requester", () => {
    const d = db();
    const c = config();
    const theirs = runTo(d, c, T0, { prompt: "same task" }, { state: "blocked", question: "x" }, undefined, "laptop");
    const reply = runTo(d, c, T0 + 5, { prompt: "same task" }, { state: "needs_input", question: "?" }, theirs.id, "laptop");
    runTo(d, c, T0 + 10, { prompt: "same task" }, { state: "succeeded", final_text: "done" });
    expect(getRun(d, c, reply.id, T0 + 20)!.resolved_at).toBeNull(); // a reply is never a redispatch target
    expect(getRun(d, c, theirs.id, T0 + 20)!.resolution).toBe("replied"); // not "redispatched" by atticpc's run
  });

  test("a continue-reply that succeeds with the same words as another thread's prompt resolves only its own chain", () => {
    const d = db();
    const c = config();
    const other = runTo(d, c, T0, { prompt: "go on" }, { state: "needs_input", question: "?" });
    const root = runTo(d, c, T0 + 5, { prompt: "first" }, { state: "succeeded", final_text: "ok" });
    runTo(d, c, T0 + 10, { prompt: "go on" }, { state: "succeeded", final_text: "ok" }, root.id);
    expect(getRun(d, c, other.id, T0 + 20)!.resolved_at).toBeNull();
  });

  test("a reply carries by_person when sent, else keeps its thread's", () => {
    const d = db();
    const c = config();
    const root = runTo(d, c, T0, { prompt: "p", by_person: true }, { state: "needs_input", question: "?" });
    const kept = runTo(d, c, T0 + 10, { prompt: "a" }, { state: "needs_input", question: "?" }, root.id);
    expect(kept.question_for).toBe("owner");
    const byAgent = runTo(d, c, T0 + 20, { prompt: "b", by_person: false }, { state: "needs_input", question: "?" }, kept.id);
    expect(byAgent.question_for).toBe("requester");
    const agentRoot = runTo(d, c, T0 + 30, { prompt: "q" }, { state: "needs_input", question: "?" });
    expect(runTo(d, c, T0 + 40, { prompt: "c", by_person: true }, { state: "needs_input", question: "?" }, agentRoot.id).question_for).toBe("owner");
  });

  test("listRuns state open: unresolved needs_input and blocked only", () => {
    const d = db();
    const c = config();
    const q = runTo(d, c, T0, { prompt: "a" }, { state: "needs_input", question: "?" });
    const b = runTo(d, c, T0 + 10, { prompt: "b" }, { state: "blocked", question: "x" });
    runTo(d, c, T0 + 20, { prompt: "c" }, { state: "failed", error: "e" });
    runTo(d, c, T0 + 30, { prompt: "d" }, { state: "succeeded", final_text: "ok" });
    const old = runTo(d, c, T0 - 20 * DAY, { prompt: "e" }, { state: "blocked", question: "x" });
    expireQuestions(d, c, T0 + 40);
    expect(listRuns(d, { state: "open" }, T0 + 40).map((x) => x.id).sort()).toEqual([q.id, b.id].sort());
    expect(getRun(d, c, old.id, T0 + 40)!.resolution).toBe("expired");
  });

  test("a later redispatch of the same prompt to the same target resolves it", () => {
    const d = db();
    const c = config();
    const blocked = runTo(d, c, T0, { prompt: "same task" }, { state: "blocked", question: "sandbox host missing" });
    const elsewhere = runTo(d, c, T0 + 2, { prompt: "same task" }, { state: "blocked", question: "x" }, undefined, "laptop");
    const other = runTo(d, c, T0 + 5, { prompt: "different task" }, { state: "blocked", question: "x" });
    const again = runTo(d, c, T0 + 10, { prompt: "same task" }, { state: "succeeded", final_text: "done" });
    const r = getRun(d, c, blocked.id, T0 + 20)!;
    expect(r.resolution).toBe("redispatched");
    expect(r.resolved_by).toBe(again.id);
    expect(getRun(d, c, other.id, T0 + 20)!.resolved_at).toBeNull();
    expect(getRun(d, c, elsewhere.id, T0 + 20)!.resolved_at).toBeNull(); // another requester's
    expect(listRuns(d, { state: "open" }, T0 + 20).map((x) => x.id).sort()).toEqual([other.id, elsewhere.id].sort());
  });

  test("unanswered questions expire after rules.question_expiry_days (default 14)", () => {
    const d = db();
    const c = config();
    const old = runTo(d, c, T0, { prompt: "old" }, { state: "needs_input", question: "?" });
    const fresh = runTo(d, c, T0 + 10 * DAY, { prompt: "fresh" }, { state: "needs_input", question: "?" });
    expect(expireQuestions(d, c, T0 + 13 * DAY)).toBe(0);
    expect(expireQuestions(d, c, T0 + 15 * DAY)).toBe(1);
    expect(getRun(d, c, old.id, T0 + 15 * DAY)!.resolution).toBe("expired");
    expect(getRun(d, c, fresh.id, T0 + 15 * DAY)!.resolved_at).toBeNull();
    expect(expireQuestions(d, config({ question_expiry_days: 3 }), T0 + 15 * DAY)).toBe(1);
  });
});

describe("hub report", () => {
  test("counts questions, leaves resolved ones out of the problems, and counts hollow successes", () => {
    const d = db();
    const c = config();
    const answered = runTo(d, c, T0, { prompt: "q1" }, { state: "needs_input", question: "which?" });
    runTo(d, c, T0 + 10, { prompt: "this one" }, { state: "succeeded", final_text: "Done: merged the fix and ran the tests." }, answered.id);
    const open = runTo(d, c, T0 + 20, { prompt: "q2" }, { state: "blocked", question: "no gh auth" });
    runTo(d, c, T0 + 30, { prompt: "q3" }, { state: "succeeded", final_text: "Blocked, nothing done: the sandbox host is missing." });
    runTo(d, c, T0 + 40, { prompt: "q4" }, { state: "succeeded", final_text: `${"Long report. ".repeat(60)} The step was blocked earlier but fixed.` });

    const report = buildReport(d, { since: T0 - 1, until: T0 + DAY, includeTests: false, now: T0 + 100 });
    expect(report.runs.questions).toEqual({ needs_input: 1, blocked: 1, open: 1, resolved: 1, expired: 0 });
    expect(report.runs.hollow_successes!.count).toBe(1);
    const problems = report.runs.problems.filter((p) => p.why === "needs_input" || p.why === "blocked");
    expect(problems.map((p) => p.id)).toEqual([open.id]);
    expect(problems[0]!.why).toBe("blocked");
    const text = formatReport(report).join("\n");
    expect(text).toContain("questions: needs_input 1 · blocked 1 · open 1 · resolved 1 · expired 0");
    expect(text).toContain("succeeded but reads blocked: 1");
  });

  test("looksHollow wants short text with blocker wording", () => {
    expect(looksHollow("Unable to reach the registry.")).toBe(true);
    expect(looksHollow("Permission denied for /etc/hosts")).toBe(true);
    expect(looksHollow("All tests pass.")).toBe(false);
    expect(looksHollow(`${"x ".repeat(400)} blocked`)).toBe(false);
    expect(looksHollow(null)).toBe(false);
  });
});

describe("new agent, old hub", () => {
  test("a blocked outcome the hub rejects is reported as failed, keeping what was missing", async () => {
    const spool = new Spool(mkdtempSync(join(tmpdir(), "hub-blocked-spool-")), "rblk001");
    const sent: RunFinishRequest[] = [];
    const reporter = {
      start: async () => ({}) as RunDetail,
      progress: async () => ({}) as RunDetail,
      finish: async (_id: string, body: RunFinishRequest) => {
        sent.push(body);
        if (body.state === "blocked") throw new HubClientError("state must be one of succeeded|failed|needs_input", 400, "invalid_request");
        return {} as RunDetail;
      },
    };
    const done = await reportFinish(spool, { state: "blocked", question: "no pandoc", finished_at: 1 } as never, reporter, () => {}, 5_000);
    expect(done).toBe(true);
    expect(sent.map((b) => b.state)).toEqual(["blocked", "failed"]);
    expect(sent[1]!.error).toContain("blocked: no pandoc");
  });
});
