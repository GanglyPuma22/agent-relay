import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { addNote, buildReport, logUsage, quantile } from "../src/server/report.ts";
import { claimRun, createRun, finishRun, replyRun, RunError, startRun } from "../src/server/runs.ts";
import type { CreateRunRequest, Note, RunDetail, UsageReport } from "../src/shared/api.ts";
import { formatReport } from "../src/cli/report.ts";
import {
  BUNDLE_MARKER,
  buildBundle,
  hasActivity,
  installReview,
  renderReviewUnits,
  REVIEW_INSTRUCTIONS,
  runReview,
  systemdArg,
  writtenBy,
} from "../src/cli/review.ts";

const T0 = Date.parse("2026-09-25T10:00:00Z");
const MIN = 60_000;

function config(): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      server: { os: "linux", harnesses: { claude: {}, codex: {} } },
      laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
    },
    targets: { "server:claude": {}, "server:codex": {}, "laptop:codex": {} },
    rules: { dispatch_matrix: { server: ["*"], laptop: ["*"] }, max_runs_per_hour: 100 },
  });
}

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-report-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  return d;
}

function errorOf(fn: () => unknown): RunError {
  try {
    fn();
  } catch (e) {
    if (e instanceof RunError) return e;
    throw e;
  }
  throw new Error("expected a RunError");
}

/** A run taken through its lifecycle: queued at `at`, started `waitMin` later, finished after `runMin`. */
function ranRun(
  d: ReturnType<typeof db>,
  cfg: HubConfig,
  body: Record<string, unknown>,
  finish: Record<string, unknown>,
  at: number,
  waitMin = 1,
  runMin = 5,
  requester = "server",
): RunDetail {
  const r = createRun(d, cfg, requester, body, at);
  expect(claimRun(d, cfg, r.target_node, at + waitMin * MIN)?.id).toBe(r.id);
  startRun(d, cfg, r.target_node, r.id, {}, at + waitMin * MIN);
  return finishRun(d, cfg, r.target_node, r.id, finish, at + (waitMin + runMin) * MIN);
}

function decision(d: ReturnType<typeof db>, id: string, at: number, row: Record<string, unknown>) {
  const v = { mode: "dispatch", task: "a task", classifier: "jev:x", action: "run", target: null, confidence: null, latency_ms: 500, cost: 0.001, error: null, outcome: null, chosen_target: null, run_id: null, tags: null, ...row };
  d.query(
    `INSERT INTO route_decisions (id, requester, created_at, mode, task, classifier, action, target, confidence, p_owner, decision_json,
       latency_ms, cost, error, outcome, chosen_target, run_id, tags) VALUES (?, 'server', ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, at, v.mode, v.task, v.classifier, v.action, v.target, v.confidence, v.latency_ms, v.cost, v.error, v.outcome, v.chosen_target, v.run_id, v.tags);
}

function gate(d: ReturnType<typeof db>, id: string, at: number, tier: string, runId: string | null, error: string | null = null) {
  d.query(
    `INSERT INTO model_decisions (id, requester, created_at, mode, target, task, classifier, tier, confidence, p_worker, decision_json, error, run_id)
     VALUES (?, 'server', ?, 'dispatch', 'server:claude', 't', 'jev:x', ?, 0.9, 0.9, '{}', ?, ?)`,
  ).run(id, at, tier, error, runId);
}

describe("run tags", () => {
  test("validated, de-duplicated, and kept by replies (whatever the reply asks for)", () => {
    const d = db();
    const cfg = config();
    const code = (tags: unknown) => errorOf(() => createRun(d, cfg, "server", { to: "server:claude", prompt: "x", tags }, T0)).code;
    expect(code("test")).toBe("invalid_request");
    expect(code(["Test"])).toBe("invalid_request");
    expect(code(["has space"])).toBe("invalid_request");
    expect(code(["-x"])).toBe("invalid_request");
    expect(code(["a".repeat(33)])).toBe("invalid_request");
    expect(code(["a", "b", "c", "d", "e", "f"])).toBe("invalid_request");

    const first = ranRun(d, cfg, { to: "server:claude", prompt: "x", tags: ["test", "smoke-1", "test"] }, { state: "needs_input", question: "?" }, T0);
    expect(first.tags).toEqual(["test", "smoke-1"]);
    // A reply is part of its thread: a reply to a test run is a test run, and can't drop or add tags.
    d.query("UPDATE runs SET session_native_id = 's1' WHERE id = ?").run(first.id);
    const reply = replyRun(d, cfg, "server", first.id, { prompt: "go on", tags: ["real"] }, T0 + 10 * MIN);
    expect(reply.tags).toEqual(["test", "smoke-1"]);
    // (Created last: a queued run would be claimed ahead of the ones above.)
    expect(createRun(d, cfg, "server", { to: "server:claude", prompt: "x" }, T0).tags).toEqual([]);
    expect(createRun(d, cfg, "server", { to: "server:claude", prompt: "x", tags: [] }, T0).tags).toEqual([]);
  });
});

describe("buildReport", () => {
  test("a list of problems that is cut says how many of each kind are missing", () => {
    const d = db();
    const cfg = config();
    for (let i = 0; i < 42; i++) ranRun(d, cfg, { to: "server:claude", prompt: `f${i}` }, { state: "failed", error: "x" }, T0 + i);
    for (let i = 0; i < 3; i++) ranRun(d, cfg, { to: "server:claude", prompt: `b${i}` }, { state: "blocked", question: "x" }, T0 + 100 + i);
    const r = buildReport(d, { since: T0, until: T0 + 60 * MIN, includeTests: false, now: T0 + 60 * MIN });
    expect(r.runs.problems).toHaveLength(40);
    expect(r.runs.problems_left_out).toEqual({ failed: 2, blocked: 3 });
    expect(formatReport(r).join("\n")).toContain("  and 5 more not shown: failed 2 · blocked 3 (open questions and blocked runs: hub unfinished)");
  });

  function week() {
    const d = db();
    const cfg = config();
    const ok1 = ranRun(d, cfg, { to: "server:claude", prompt: "one" }, { state: "succeeded", final_text: "ok" }, T0, 1, 4);
    const ok2 = ranRun(d, cfg, { to: "server:claude", prompt: "two" }, { state: "succeeded", final_text: "ok" }, T0 + MIN, 3, 10);
    const crashed = ranRun(d, cfg, { to: "server:codex", prompt: "three" }, { state: "crashed", error: "supervisor died", error_kind: "crash" }, T0 + 2 * MIN);
    const failed = ranRun(d, cfg, { to: "laptop:codex", prompt: "four" }, { state: "failed", error: "exit 1", error_kind: "exit" }, T0 + 3 * MIN, 1, 5, "laptop");
    const asked = ranRun(d, cfg, { to: "server:claude", prompt: "five" }, { state: "needs_input", question: "which branch?" }, T0 + 4 * MIN);
    const test1 = ranRun(d, cfg, { to: "server:claude", prompt: "smoke", tags: ["test"] }, { state: "failed", error: "boom" }, T0 + 5 * MIN);
    ranRun(d, cfg, { to: "server:claude", prompt: "last week's review", tags: ["review"] }, { state: "succeeded", final_text: "r" }, T0 + 5 * MIN);
    // A run before the window, and one whose wake-up failed.
    ranRun(d, cfg, { to: "server:claude", prompt: "old" }, { state: "failed" }, T0 - 10 * 24 * 60 * MIN);
    d.query("UPDATE runs SET notify = 'telegram:dm', notify_state = 'failed', notify_error = 'bot blocked' WHERE id = ?").run(ok2.id);
    // ok1 replaced a run from before the window that hit its rate limit; the replacement holds why.
    d.query("UPDATE runs SET rerouted_from = 'rold000', route_note = 're-queued from rold000: server:codex hit the codex rate limit' WHERE id = ?").run(ok1.id);
    // A run whose node went quiet mid-run.
    const stale = createRun(d, cfg, "server", { to: "server:claude", prompt: "six" }, T0 + 6 * MIN);
    claimRun(d, cfg, "server", T0 + 6 * MIN);
    startRun(d, cfg, "server", stale.id, {}, T0 + 6 * MIN);

    decision(d, "dauto01", T0, { action: "run", target: "server:claude", confidence: 0.9, outcome: "auto", chosen_target: "server:claude", run_id: ok1.id });
    decision(d, "dover01", T0, { action: "ask", target: "server:claude", confidence: 0.6, outcome: "chosen", chosen_target: "server:codex", run_id: crashed.id, task: "port the probe" });
    decision(d, "dagree1", T0, { action: "ask", target: "server:claude", confidence: 0.7, outcome: "chosen", chosen_target: "server:claude", run_id: asked.id });
    decision(d, "dfail01", T0, { action: "run", target: "laptop:codex", confidence: 0.95, outcome: "auto", chosen_target: "laptop:codex", run_id: failed.id });
    // Asked, the person took the classifier's pick, and that run failed: a candidate too.
    decision(d, "dconf01", T0, { action: "ask", target: "server:claude", confidence: 0.7, outcome: "chosen", chosen_target: "server:claude", run_id: crashed.id });
    decision(d, "ddrop01", T0, { action: "ask", target: null, error: "jev timed out", latency_ms: 9000 });
    decision(d, "dtest01", T0, { action: "run", target: "server:claude", outcome: "chosen", chosen_target: "server:codex", run_id: test1.id });
    decision(d, "dexpl01", T0, { mode: "explain", target: "server:claude" });
    // A test that asked for a choice and was never run: left out by its own tags.
    decision(d, "dtest02", T0, { action: "ask", target: "server:claude", tags: "test" });
    gate(d, "m1", T0, "top", ok1.id);
    gate(d, "m2", T0, "worker", failed.id);
    gate(d, "m3", T0, "worker", ok2.id, "slow");
    gate(d, "m4", T0, "worker", test1.id);

    logUsage(d, { node: "laptop", kind: "search", query: "widget loader", results: 4, ms: 120, status: 200 }, T0);
    logUsage(d, { node: "laptop", kind: "search", query: "nothing here", results: 0, ms: 80, status: 200 }, T0 + MIN);
    logUsage(d, { node: "server", kind: "ask", query: "what did we decide", results: 0, ms: 9000, status: 200, outcome: "no_matches" }, T0 + 2 * MIN);
    logUsage(d, { node: "server", kind: "ask", query: "and then", results: null, ms: 3000, status: 502, outcome: "llm_failed" }, T0 + 3 * MIN);
    logUsage(d, { node: "server", kind: "ask", query: "key sk-ant-abcdefghijklmnopqrstuvwxyz0123456789", results: 2, ms: 7000, status: 200, outcome: "ok" }, T0 + 4 * MIN);
    // Found evidence, but no trustworthy answer: not "found nothing".
    logUsage(d, { node: "server", kind: "ask", query: "model down", results: 3, ms: 2000, status: 200, outcome: "synthesis_failed" }, T0 + 5 * MIN);
    logUsage(d, { node: "server", kind: "ask", query: "no cites", results: 4, ms: 8000, status: 200, outcome: "uncited" }, T0 + 6 * MIN);
    // An ask's emptiness follows its outcome, whatever its count says.
    logUsage(d, { node: "server", kind: "ask", query: "failed, no count", results: 0, ms: 1000, status: 200, outcome: "synthesis_failed" }, T0 + 7 * MIN);
    addNote(d, "laptop", "hub d hung with no output", crashed.id, T0 + 5 * MIN);
    addNote(d, "laptop", "an old note", null, T0 - 30 * 24 * 60 * MIN);
    return { d, ids: { ok1, ok2, crashed, failed, asked, test1, stale } };
  }

  const window = { since: T0 - 60 * MIN, until: T0 + 24 * 60 * MIN, now: T0 + 24 * 60 * MIN };

  test("counts runs by state, target and sender, without test and review runs", () => {
    const { d, ids } = week();
    const r = buildReport(d, { ...window, includeTests: false });
    expect(r.runs.total).toBe(6);
    expect(r.runs.left_out).toBe(2); // the test run and the review run
    expect(r.runs.by_state).toEqual({ succeeded: 2, crashed: 1, failed: 1, needs_input: 1, running: 1 });
    expect(r.runs.by_requester).toEqual({ server: 5, laptop: 1 });
    const claude = r.runs.by_target.find((t) => t.target === "server:claude")!;
    expect(claude).toMatchObject({ runs: 4, succeeded: 2, failed: 0, wait_median_s: 60, run_median_s: 300, run_p90_s: 600 });
    expect(r.runs.by_target[0]!.target).toBe("server:claude");
    expect(r.runs.errors.map((e) => [e.kind, e.count])).toEqual([["crash", 1], ["exit", 1]]);
    expect(r.runs.notify).toEqual({ sent: 0, failed: 1 });
    expect(r.runs.reroutes).toEqual([{ run_id: ids.ok1.id, from: "rold000", note: "re-queued from rold000: server:codex hit the codex rate limit" }]);

    const all = buildReport(d, { ...window, includeTests: true });
    expect([all.runs.total, all.runs.left_out]).toEqual([8, 0]);
  });

  test("lists the runs worth a look, worst first", () => {
    const { d, ids } = week();
    const r = buildReport(d, { ...window, includeTests: false });
    expect(r.runs.problems.map((p) => [p.id, p.why])).toEqual([
      [ids.crashed.id, "crashed"],
      [ids.failed.id, "failed"],
      [ids.stale.id, "stale"],
      [ids.asked.id, "needs_input"],
      [ids.ok2.id, "notify failed"],
    ]);
    expect(r.runs.problems.find((p) => p.why === "needs_input")!.detail).toBe("which branch?");
    expect(r.runs.problems.find((p) => p.why === "notify failed")!.detail).toBe("bot blocked");
  });

  test("routing: followed, overridden, dropped, and the cases a router test set needs", () => {
    const { d, ids } = week();
    const r = buildReport(d, { ...window, includeTests: false });
    expect(r.routing).toMatchObject({ decisions: 6, dry_runs: 1, followed: 4, overridden: 1, dropped: 1 });
    expect(r.routing.errors).toEqual([{ decision_id: "ddrop01", error: "jev timed out" }]);
    expect(r.routing.cases.map((c) => [c.decision_id, c.chosen, c.run_state])).toEqual([
      ["dover01", "server:codex", "crashed"],
      ["dfail01", "laptop:codex", "failed"],
      ["dconf01", "server:claude", "crashed"],
    ]);
    expect(r.routing.cases[0]!.task).toBe("port the probe");
    expect(r.model_gate).toEqual({ decisions: 3, top: 1, worker: 2, errors: 1, worker_failed: [ids.failed.id] });
    // With the tests: the test run's override and worker pick count too.
    const all = buildReport(d, { ...window, includeTests: true });
    expect([all.routing.overridden, all.routing.dropped, all.model_gate.worker]).toEqual([2, 2, 3]);
  });

  test("searches and asks: counts, empty ones, failures, latency; queries are redacted", () => {
    const { d } = week();
    const r = buildReport(d, { ...window, includeTests: false });
    expect(r.lookups.search).toEqual({ count: 2, empty: 1, failed: 0, uncited: 0, median_ms: 80, p90_ms: 120 });
    expect(r.lookups.ask).toMatchObject({ count: 6, empty: 1, failed: 3, uncited: 1, median_ms: 7000 });
    expect(r.lookups.empty_queries.map((q) => q.query)).toEqual(["what did we decide", "nothing here"]);
    const stored = d.query("SELECT query FROM usage_log WHERE kind = 'ask' AND status = 200 AND results = 2").get() as { query: string };
    expect(stored.query).not.toContain("sk-ant-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(r.notes.map((n) => n.text)).toEqual(["hub d hung with no output"]);
  });

  test("quantile is nearest-rank", () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(quantile([4, 1, 3, 2, 10], 0.9)).toBe(10);
  });

  test("formatReport prints every section", () => {
    const { d } = week();
    const text = formatReport(buildReport(d, { ...window, includeTests: false })).join("\n");
    for (const s of ["runs: 6", "2 test/review run(s) left out", "re-queued: ", "1 uncited", "server:claude", "worth a look", "routing: 6 decision(s)", "dover01", "model gate:", "search: 2", "ask: 6", '"nothing here"', "notes: 1"]) {
      expect(text).toContain(s);
    }
  });
});

describe("HTTP: notes, report, usage log", () => {
  async function start() {
    const dir = mkdtempSync(join(tmpdir(), "hub-report-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const server = createServer({ db: d, config: config(), configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const token = async (node: string, scopes: string[]) => {
      const { code } = createEnrollCode(d, node, scopes as never, 10);
      const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0" }) });
      return ((await res.json()) as { token: string }).token;
    };
    return { d, server, base, token };
  }
  const call = (base: string, tok: string, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) });

  test("notes need the search scope, a text, and a real run; secrets are redacted", async () => {
    const { d, server, base, token } = await start();
    try {
      const claimOnly = await token("laptop", ["claim"]);
      expect((await call(base, claimOnly, "POST", "/v1/notes", { text: "x" })).status).toBe(403);
      const tok = await token("server", ["search", "dispatch"]);
      expect((await call(base, tok, "POST", "/v1/notes", { text: "  " })).status).toBe(400);
      expect((await call(base, tok, "POST", "/v1/notes", { text: "x".repeat(2001) })).status).toBe(400);
      expect((await call(base, tok, "POST", "/v1/notes", { text: "x", run_id: "nope" })).status).toBe(400);
      const missing = await call(base, tok, "POST", "/v1/notes", { text: "x", run_id: "rabcdef" });
      expect([missing.status, await missing.json()]).toEqual([404, { error: "run_not_found", detail: "no run rabcdef" }]);
      const run = (await (await call(base, tok, "POST", "/v1/runs", { to: "server:claude", prompt: "p", tags: ["test"] })).json()) as RunDetail;
      expect(run.tags).toEqual(["test"]);
      expect((await call(base, tok, "POST", "/v1/runs", { to: "server:claude", prompt: "p", tags: ["BAD"] })).status).toBe(400);
      const res = await call(base, tok, "POST", "/v1/notes", { text: "token sk-ant-abcdefghijklmnopqrstuvwxyz0123456789 leaked in a log", run_id: run.id });
      expect(res.status).toBe(200);
      const note = (await res.json()) as Note;
      expect(note).toMatchObject({ node: "server", run_id: run.id });
      expect(note.text).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
      const listed = (await (await call(base, tok, "GET", "/v1/notes?since=1d")).json()) as { notes: Note[] };
      expect(listed.notes.map((n) => n.id)).toEqual([note.id]);
      expect((await call(base, tok, "GET", "/v1/notes?since=whenever")).status).toBe(400);
      expect(d.query("SELECT count(*) AS n FROM notes").get()).toEqual({ n: 1 });
    } finally {
      server.stop(true);
    }
  });

  test("a failed search is logged as one, an ask's hits count as what it found, and log: false isn't logged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-report-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    let fail = true;
    const retrieve = async () => {
      if (fail) throw new Error("index unavailable");
      return { results: [] };
    };
    // An ask whose model failed: no citations, but raw hits, which count as what it found.
    const hit = { n: 1, session_id: "s", seq: 1, ts: T0, role: "user" as const, node: "server", harness: "claude" as const, kind: "main" as const, title: null, preview: null, excerpt: "x" };
    const ask = async () => ({ status: "synthesis_failed" as const, error: "model down", hits: [hit, hit], answer: "", citations: [], queries: ["q"], model: null, rounds: 1, ms: 5 });
    const server = createServer({ db: d, config: config(), configVersion: "v1", distDir: join(dir, "dist"), port: 0, retrieve, ask });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const { code } = createEnrollCode(d, "server", ["search"] as never, 10);
      const tok = ((await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) })).json()) as { token: string }).token;
      expect((await call(base, tok, "POST", "/v1/search", { q: "widgets" })).status).toBe(500);
      fail = false;
      expect((await call(base, tok, "POST", "/v1/search", { q: "hub", log: false })).status).toBe(200);
      expect((await call(base, tok, "POST", "/v1/ask", { q: "what broke?" })).status).toBe(200);
      expect(d.query("SELECT kind, query, results, status, outcome FROM usage_log ORDER BY id").all()).toEqual([
        { kind: "search", query: "widgets", results: null, status: 500, outcome: "error" },
        { kind: "ask", query: "what broke?", results: 2, status: 200, outcome: "synthesis_failed" },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("searches are logged, and the report leaves test runs out unless asked", async () => {
    const { server, base, token } = await start();
    try {
      const tok = await token("server", ["search", "dispatch"]);
      expect((await call(base, tok, "POST", "/v1/search", { q: "nothing indexed yet" })).status).toBe(200);
      expect((await call(base, tok, "POST", "/v1/ask", { q: "what did we decide?" })).status).toBe(503);
      await call(base, tok, "POST", "/v1/runs", { to: "server:claude", prompt: "real" });
      await call(base, tok, "POST", "/v1/runs", { to: "server:claude", prompt: "smoke", tags: ["test"] });
      const report = (await (await call(base, tok, "GET", "/v1/report")).json()) as UsageReport;
      expect([report.runs.total, report.runs.left_out]).toEqual([1, 1]);
      expect(report.lookups.search).toMatchObject({ count: 1, empty: 1 });
      expect(report.lookups.ask).toMatchObject({ count: 1, empty: 0, failed: 1 });
      expect(report.lookups.empty_queries[0]).toMatchObject({ kind: "search", node: "server", query: "nothing indexed yet" });
      const all = (await (await call(base, tok, "GET", "/v1/report?since=2d&include_tests=1")).json()) as UsageReport;
      expect(all.runs.total).toBe(2);
      expect((await call(base, tok, "GET", "/v1/report?since=soon")).status).toBe(400);
      const claimOnly = await token("laptop", ["claim"]);
      expect((await call(base, claimOnly, "GET", "/v1/report")).status).toBe(403);
    } finally {
      server.stop(true);
    }
  });
});

function emptyReport(over: Partial<UsageReport["runs"]> = {}): UsageReport {
  const lookup = { count: 0, empty: 0, failed: 0, uncited: 0, median_ms: null, p90_ms: null };
  return {
    since: T0,
    until: T0 + 7 * 24 * 60 * MIN,
    include_tests: false,
    runs: { total: 0, left_out: 0, by_state: {}, by_target: [], by_requester: {}, replies: 0, threads_replied: 0, errors: [], reroutes: [], notify: { sent: 0, failed: 0 }, problems: [], ...over },
    routing: { decisions: 0, dry_runs: 0, followed: 0, overridden: 0, dropped: 0, errors: [], latency_median_ms: null, cost: 0, cases: [] },
    model_gate: { decisions: 0, top: 0, worker: 0, errors: 0, worker_failed: [] },
    lookups: { search: lookup, ask: lookup, empty_queries: [] },
    notes: [],
  };
}

function detail(id: string, extra: Partial<RunDetail> = {}): RunDetail {
  return {
    id, requester: "laptop", target_node: "server", harness: "claude", model: "opus", model_resolved: null, tier: "top", effort: null,
    profile: "edit", repo: null, title: `title ${id}`, state: "failed", stale: false, created_at: T0, started_at: T0, finished_at: T0,
    activity: null, error: "exit 1", session_id: null, parent_id: null, notify: null, pool: "claude", tags: [], prompt: "do the thing",
    claimed_at: T0, cancel_requested_at: null, timeout_seconds: 3600, cwd: null, branch: null, session_native_id: null, exit_code: 1,
    error_kind: "exit", final_text: "it broke", question: null, usage: null, note: null, replies: [], notify_state: null, notify_error: null,
    route_note: null, model_note: null, ...extra,
  } as RunDetail;
}

describe("hub review", () => {
  test("the bundle holds the report, run details and last steps, conversations and the backlog, within its budget", () => {
    const runs = Array.from({ length: 12 }, (_, i) => ({
      detail: detail(`r00000${i.toString(36)}`, { prompt: "p".repeat(5000), final_text: "f".repeat(5000) }),
      log: { run_id: `r00000${i}`, state: "failed" as const, session_id: null, earlier: 30, events: [{ seq: 1, ts: T0, role: "tool_call" as const, tool_name: "Bash", text: "npm test" }] },
    }));
    const conversations = [{ node: "laptop", harness: "codex" as const, kind: "main" as const, title: "hub d from windows", preview: null, cwd: null, repo: null, last_event_at: T0, session_id: "laptop:codex:abc", score: 1, hits: [{ seq: 4, ts: T0, role: "user" as const, snippet: "hub d keeps timing out" }] }];
    const setup = {
      status: {
        server_version: "abc1234", now: T0, ask: true, router: null,
        nodes: [{ name: "server", os: "linux" as const, online: true, last_seen_at: T0, agent_version: "abc1234", revoked: false }, { name: "laptop", os: "windows" as const, online: false, last_seen_at: T0, agent_version: "abc1234", revoked: false }],
        sources: [{ node: "laptop", harness: "codex" as const, state: "degraded" as const, last_error: "unknown line type", last_ingest_at: T0, events_count: 9 }],
      },
      targets: { targets: [{ target: "laptop:claude", enabled: true, node_online: true, default_model: null, models: null, tiers: null, default_effort: null, max_profile: "edit" as const, timeout_minutes: 60, max_timeout_minutes: 60, note: null, pool: "claude", pool_state: "ok" as const, pool_until: null, fallback: [], allowed: false }, { target: "server:claude", enabled: true, node_online: true, default_model: null, models: null, tiers: { top: ["opus"], worker: ["sonnet"] }, default_effort: null, max_profile: "edit" as const, timeout_minutes: 60, max_timeout_minutes: 720, note: null, pool: "claude", pool_state: "limited" as const, pool_until: null, fallback: ["server:codex"], allowed: true }] },
    };
    const inputs = { report: emptyReport({ total: 12 }), setup, runs, conversations, backlog: { path: "/x/roadmap.md", text: "- Jev labels\n- local model" } };
    const full = buildBundle(inputs);
    expect(full).toStartWith("## Setup (now)\n- server abc1234 · router: off (hub d needs --to) · ask: on · semantic search: off");
    expect(full).toContain("laptop (windows, offline since ");
    expect(full).toContain("- sources not ok: laptop/codex degraded: unknown line type");
    expect(full).toContain("- target server:claude: top opus, worker sonnet · up to edit · fallback server:codex · pool claude limited");
    expect(full).toContain("- target laptop:claude: harness default · up to edit · not allowed from this node");
    expect(full).toContain("## Report");
    expect(buildBundle({ ...inputs, setup: null })).toStartWith("## Setup (now)\n(unknown: the server didn't say)");
    expect(full).toContain("### r000000 · failed · server:claude");
    expect(full).toContain("[tool_call Bash] npm test");
    expect(full).toContain("(30 earlier)");
    expect(full).toContain("hub d keeps timing out");
    expect(full).toContain("## Backlog (/x/roadmap.md)\n- Jev labels");
    expect(full).not.toContain("p".repeat(601)); // prompts and final messages are clipped

    // A report too big for the budget (many long notes) is cut; conversations and the backlog stay.
    const notes = Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, created_at: T0, node: "laptop", run_id: null, text: "z".repeat(2000) }));
    const huge = buildBundle({ ...inputs, report: { ...emptyReport({ total: 12 }), notes } });
    expect(huge.length).toBeLessThanOrEqual(90_000);
    expect(huge).toContain("[… report cut to fit]");
    expect(huge).toContain("hub d keeps timing out");
    expect(huge).toContain("## Backlog (/x/roadmap.md)\n- Jev labels");

    const small = buildBundle(inputs, 8000);
    expect(small.length).toBeLessThanOrEqual(8000);
    expect(small).toContain("(left out to fit the size limit: ");
    expect(small).toContain("## Backlog"); // the fixed parts stay; runs give way
  });

  test("dispatches a read-only run on named Opus at high effort, tagged review, then saves the review (and who wrote it) and a copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-review-"));
    writeFileSync(join(dir, "roadmap.md"), "- Later: MCP");
    const posted: { method: string; path: string; body?: CreateRunRequest }[] = [];
    const api = (async (method: string, path: string, body?: unknown) => {
      posted.push({ method, path, body: body as CreateRunRequest });
      if (path === "/v1/runs") return detail("rreview", { state: "queued" });
      if (path.startsWith("/v1/runs/r1a2b3c/log")) return { run_id: "r1a2b3c", state: "failed", session_id: null, earlier: 0, events: [] };
      if (path.startsWith("/v1/runs/r1a2b3c")) return detail("r1a2b3c");
      if (path === "/v1/search") {
        const hit = (ts: number, snippet: string) => ({ seq: 1, ts, role: "user", snippet });
        const session = (id: string, hits: unknown[]) => ({ node: "laptop", harness: "codex", kind: "main", title: id, preview: null, cwd: null, repo: null, last_event_at: T0, session_id: id, score: 1, hits });
        return {
          results: [
            session("s-in", [hit(T0 + MIN, "hub d hung"), hit(T0 - MIN, "older, before the window"), hit(T0 + 8 * 24 * 60 * MIN, "after the report ended")]),
            session("s-old", [hit(T0 - MIN, "all before")]),
          ],
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    }) as never;
    const report = emptyReport({ total: 3, problems: [{ id: "r1a2b3c", target: "server:claude", requester: "laptop", state: "failed", title: "t", created_at: T0, why: "failed", error_kind: "exit", detail: "exit 1", tags: [] }] });
    const code = await runReview(["--out", join(dir, "reports"), "--backlog", join(dir, "roadmap.md"), "--notify", "telegram:dm"], {
      api,
      fetchReport: async () => report,
      waitForRun: async () =>
        detail("rreview", { state: "succeeded", model: "opus", model_resolved: "claude-opus-5-5", effort: "high", final_text: "# Weekly review\n\nWin: a\nFriction: b\nFirst: c\n\n## What worked\n- x" }),
      now: () => new Date(2026, 9, 5, 9, 0),
      reviewsDir: join(dir, "reviews"),
    });
    expect(code).toBe(0);
    const create = posted.find((p) => p.path === "/v1/runs")!.body!;
    expect(create).toMatchObject({ to: "server:claude", model: "opus", effort: "high", profile: "read", tags: ["review", "weekly"], notify: "telegram:dm", title: "hub weekly review 2026-10-05" });
    // The hub looks at GitHub again before the message that lists the unfinished work; it not answering stops nothing.
    expect(posted.findIndex((p) => p.path === "/v1/unfinished")).toBeLessThan(posted.findIndex((p) => p.path === "/v1/runs"));
    expect(posted.some((p) => p.path === "/v1/unfinished")).toBe(true);
    expect(create.tier).toBeUndefined();
    expect(create.prompt.startsWith(REVIEW_INSTRUCTIONS)).toBe(true);
    expect(create.prompt).toContain(`${BUNDLE_MARKER}\n\n## Setup (now)\n`);
    expect(create.prompt).toContain("- Later: MCP");
    expect(create.prompt).toContain("hub d hung");
    expect(create.prompt).not.toContain("before the window");
    expect(create.prompt).not.toContain("after the report ended");
    expect(create.prompt).not.toContain("s-old");
    expect(create.prompt.length).toBeLessThan(100_000);
    expect(posted.find((p) => p.path === "/v1/search")!.body).toMatchObject({ q: "hub", kind: "main", log: false });
    expect(existsSync(join(dir, "reviews", "2026-10-05", "bundle.md"))).toBe(true);
    expect(readFileSync(join(dir, "reviews", "2026-10-05", "review.md"), "utf8")).toStartWith("# Weekly review\n\nWin: a\n");
    expect(readFileSync(join(dir, "reports", "hub-review-2026-10-05.md"), "utf8")).toContain("\n---\nwritten by server:claude · claude-opus-5-5 · effort high\nrun rreview");
  });

  test("--dry-run writes the bundle only; an empty week dispatches nothing; a failed run fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-review-"));
    const api = (async (_m: string, path: string) => {
      if (path === "/v1/search") return { results: [] };
      throw new Error(`unexpected ${path}`);
    }) as never;
    const base = { api, now: () => new Date(2026, 9, 5), reviewsDir: join(dir, "reviews") };
    expect(await runReview(["--dry-run"], { ...base, fetchReport: async () => emptyReport({ total: 1 }) })).toBe(0);
    expect(existsSync(join(dir, "reviews", "2026-10-05", "bundle.md"))).toBe(true);

    const empty = join(dir, "empty");
    expect(await runReview([], { ...base, reviewsDir: empty, fetchReport: async () => emptyReport() })).toBe(0);
    expect(existsSync(empty)).toBe(false);

    const failing = (async (_m: string, path: string) => (path === "/v1/runs" ? detail("rreview", { state: "queued" }) : { results: [] })) as never;
    const waitFailed = async () => detail("rreview", { state: "timed_out", final_text: null, error: "timed out" });
    expect(await runReview([], { ...base, api: failing, fetchReport: async () => emptyReport({ total: 1 }), waitForRun: waitFailed })).toBe(1);
    expect(existsSync(join(dir, "reviews", "2026-10-05", "review.md"))).toBe(false);
    expect(await runReview(["--to", "server"], { ...base, fetchReport: async () => emptyReport({ total: 1 }) })).toBe(2);
  });

  test("the footer says when the review fell back to another target, and why", () => {
    const codex = detail("rnext01", { target_node: "server", harness: "codex", model: "sol", model_resolved: "gpt-6.1-sol", effort: "high", route_note: "re-queued from rreview: server:claude hit the claude rate limit" });
    expect(writtenBy(codex, "server:claude")).toBe(
      "written by server:codex · gpt-6.1-sol · effort high (fell back from server:claude: re-queued from rreview: server:claude hit the claude rate limit)",
    );
    expect(writtenBy(detail("r2", { model: null, effort: null }), "server:claude")).toBe("written by server:claude · its default model");
  });

  test("a week counts as active with any run, decision, lookup or note", () => {
    expect(hasActivity(emptyReport())).toBe(false);
    const r = emptyReport();
    r.routing.dry_runs = 1;
    expect(hasActivity(r)).toBe(true);
    const g = emptyReport();
    g.routing.decisions = 2;
    expect(hasActivity(g)).toBe(true);
    expect(hasActivity(emptyReport({ total: 1 }))).toBe(true);
  });

  test("install writes a oneshot service and a weekly timer, with absolute, quoted arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-review-units-"));
    const calls: string[] = [];
    writeFileSync(join(dir, "roadmap.md"), "- Later");
    const target = (t: string, extra: Record<string, unknown> = {}) => ({ target: t, enabled: true, allowed: true, models: null, ...extra });
    const api = (async () => ({
      targets: [target("server:claude", { models: ["opus", "haiku"] }), target("server:codex", { enabled: false }), target("laptop:codex", { allowed: false })],
    })) as never;
    const linux = { api, platform: "linux", unitDir: join(dir, "never"), runner: () => calls.push("ran") };
    const install = (args: string[], deps: Record<string, unknown> = {}) => installReview(args, { ...linux, ...deps });
    // Refused before anything is written, so a mistake doesn't wait a week to show.
    expect(await install([])).toBe(2); // no backlog choice
    expect(await install(["--backlog", join(dir, "nope.md")])).toBe(2);
    expect(await install(["--backlog", dir])).toBe(2); // a directory
    expect(await install(["--backlog", join(dir, "roadmap.md"), "--no-backlog"])).toBe(2);
    expect(await install(["--no-backlog", "--to", "server"])).toBe(2);
    expect(await install(["--no-backlog", "--to", "server:claude:bad model"])).toBe(2);
    expect(await install(["--no-backlog", "--to", "server:notreal"])).toBe(2);
    expect(await install(["--no-backlog", "--to", "server:codex"])).toBe(2); // disabled
    expect(await install(["--no-backlog", "--to", "laptop:codex"])).toBe(2); // not allowed from here
    expect(await install(["--no-backlog", "--to", "server:claude:sonnet"])).toBe(2); // model not offered
    expect(await install(["--no-backlog", "--notify", "telegram:group"])).toBe(2);
    expect(await install(["--no-backlog", "--since", "soon"])).toBe(2);
    expect(await install(["--no-backlog", "--effort", "turbo"])).toBe(2);
    expect(await install(["--no-backlog", "--on", "Mon\nExecStart=/bin/sh"])).toBe(2);
    expect(await install(["--no-backlog"], { api: (async () => { throw new Error("hub down"); }) as never })).toBe(2);
    expect(await install(["--no-backlog"], { platform: "darwin" })).toBe(2);
    expect([existsSync(join(dir, "never")), calls]).toEqual([false, []]);
    expect(await install(["--no-backlog", "--to", "server:claude:haiku", "--dry-run"])).toBe(0);
    expect(existsSync(join(dir, "never"))).toBe(false);

    const code = await installReview(["--out", "reports dir", "--backlog", join(dir, "roadmap.md"), "--notify", "telegram:dm", "--on", "Sun *-*-* 18:00:00"], {
      ...linux,
      execPath: "/home/u/.local/bin/hub",
      unitDir: dir,
      runner: (cmd, args) => calls.push([cmd, ...args].join(" ")),
    });
    expect(code).toBe(0);
    const service = readFileSync(join(dir, "hub-review.service"), "utf8");
    expect(service).toContain("Type=oneshot");
    expect(service).toContain(
      `ExecStart=/home/u/.local/bin/hub review --since 7d --to server:claude:opus --effort high --out "${join(process.cwd(), "reports dir")}" --backlog ${join(dir, "roadmap.md")} --notify telegram:dm`,
    );
    const timer = readFileSync(join(dir, "hub-review.timer"), "utf8");
    expect(timer).toContain("OnCalendar=Sun *-*-* 18:00:00");
    expect(timer).toContain("Persistent=true");
    expect(timer).toContain("WantedBy=timers.target");
    expect(calls).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now hub-review.timer"]);
  });

  test("systemd arguments: specifiers and variables escaped, spaces and quotes quoted", () => {
    expect(systemdArg("/usr/bin/hub")).toBe("/usr/bin/hub");
    expect(systemdArg("50%")).toBe('"50%%"');
    expect(systemdArg("$HOME")).toBe('"$$HOME"');
    expect(systemdArg('a "b"')).toBe('"a \\"b\\""');
    expect(systemdArg("C:\\x y")).toBe('"C:\\\\x y"');
    expect(renderReviewUnits("/h", [], "weekly").service).toContain("ExecStart=/h review\n");
  });
});
