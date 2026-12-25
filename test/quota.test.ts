import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimNotify } from "../src/server/notify.ts";
import {
  DEFAULT_LIMITED_MS,
  listQuota,
  observeQuota,
  observeRun,
  poolFor,
  poolStatus,
  setQuota,
} from "../src/server/quota.ts";
import { claimRun, createRun, finishRun, getRun, listTargets, replyRun, RunError, startRun } from "../src/server/runs.ts";
import { formatRepos } from "../src/cli/targets.ts";
import type { QuotaPoolStatus, QuotaResponse, RunDetail, TargetsResponse } from "../src/shared/api.ts";

const T0 = Date.parse("2026-09-25T10:00:00Z");
const HOUR = 3_600_000;

function config(extra: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: { notify: { telegram_group: "-100123456" } } } },
      laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
    },
    targets: {
      "atticpc:codex": { fallback: ["laptop:codex", "atticpc:claude:haiku"] },
      "atticpc:claude": { default_model: "sonnet", models: ["haiku", "sonnet"], fallback: ["atticpc:codex"] },
      "atticpc:openclaw": { default_model: "opencode-go/deepseek-v4-flash" },
      "laptop:codex": { max_profile: "read" },
      "laptop:claude": { pool: "claude-laptop" },
    },
    repos: { hub: { policy: "worktree", paths: { atticpc: "/home/u/code/hub" } } },
    rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*", "laptop:*"] }, max_runs_per_hour: 20 },
    ...extra,
  });
}

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-quota-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  return d;
}

/** Marks nodes as heard from at `at` (fallbacks skip offline nodes). */
function online(d: ReturnType<typeof db>, at: number, ...nodes: string[]) {
  for (const n of nodes) {
    d.query(
      `INSERT INTO nodes (name, os, hostname, token_hash, scopes, tailnet_ip, enrolled_at, last_seen_at, agent_version, revoked_at)
       VALUES (?, 'linux', 'h', ?, 'claim', NULL, ?, ?, 'v', NULL)
       ON CONFLICT (name) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    ).run(n, `hash-${n}`, at, at);
  }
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

/** A codex reading as the ingester ships it. */
function codexReading(usedPct: number, resetsAt: number, observedAt: number, reached = false) {
  return [{ observed_at: observedAt, windows: [{ window: "7d", used_pct: usedPct, resets_at: resetsAt }], ...(reached ? { reached: true } : {}) }];
}

/** Takes a queued run on its node through to a finish. */
function runTo(d: ReturnType<typeof db>, cfg: HubConfig, run: RunDetail, finish: Record<string, unknown>, at: number): RunDetail {
  const job = claimRun(d, cfg, run.target_node, at);
  expect(job?.id).toBe(run.id);
  startRun(d, cfg, run.target_node, run.id, {}, at);
  return finishRun(d, cfg, run.target_node, run.id, finish, at);
}

describe("pools and config", () => {
  test("default pools: one per harness account, OpenClaw per provider, overridable", () => {
    const cfg = config();
    expect(poolFor(cfg, "atticpc:codex")).toBe("codex");
    expect(poolFor(cfg, "laptop:codex")).toBe("codex");
    expect(poolFor(cfg, "atticpc:claude", "haiku")).toBe("claude");
    expect(poolFor(cfg, "laptop:claude")).toBe("claude-laptop");
    expect(poolFor(cfg, "atticpc:openclaw")).toBe("openclaw:opencode-go");
    expect(poolFor(cfg, "atticpc:openclaw", "openrouter/deepseek/deepseek-v4-flash")).toBe("openclaw:openrouter");
    expect(poolFor(cfg, "atticpc:openclaw", "plain-model")).toBe("openclaw");
  });

  test("fallback entries must name another target", () => {
    const parse = (targets: unknown) =>
      hubConfigSchema.safeParse({
        version: 1,
        services: { hub: { url: "http://x", listen: "127.0.0.1:1" } },
        auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
        nodes: { a1: { os: "linux", harnesses: { claude: {}, codex: {} } } },
        targets,
      }).success;
    expect(parse({ "a1:codex": { fallback: ["a1:claude"] }, "a1:claude": {} })).toBe(true);
    expect(parse({ "a1:codex": { fallback: ["a1:claude:haiku"] }, "a1:claude": {} })).toBe(true);
    expect(parse({ "a1:codex": { fallback: ["a1:openclaw"] }, "a1:claude": {} })).toBe(false);
    expect(parse({ "a1:codex": { fallback: ["a1:codex"] } })).toBe(false);
    expect(parse({ "a1:codex": { fallback: ["a1:claude:"] }, "a1:claude": {} })).toBe(false);
    expect(parse({ "a1:codex": { pool: "Bad Pool" } })).toBe(false);
  });
});

describe("readings", () => {
  test("codex readings: near at 90%+, limited when full or reached, cleared by a newer reading", () => {
    const d = db();
    const cfg = config();
    const reset = T0 + 15 * HOUR;
    observeQuota(d, cfg, "atticpc", "codex", codexReading(98, reset, T0 - 1000), T0);
    let s = poolStatus(d, cfg, "codex", T0);
    expect(s.state).toBe("near");
    expect(s.windows[0]).toMatchObject({ window: "7d", used_pct: 98, resets_at: reset, source: "atticpc:codex" });
    expect(s.targets).toEqual(["atticpc:codex", "laptop:codex"]);

    // The laptop's Codex is the same account: its reading lands in the same pool.
    observeQuota(d, cfg, "laptop", "codex", codexReading(100, reset, T0), T0);
    s = poolStatus(d, cfg, "codex", T0);
    expect([s.state, s.until]).toEqual(["limited", reset]);

    // An older reading arriving late (backfill) doesn't overwrite a newer one.
    observeQuota(d, cfg, "atticpc", "codex", codexReading(40, reset, T0 - 60_000), T0);
    expect(poolStatus(d, cfg, "codex", T0).state).toBe("limited");

    // After the reset time the window no longer counts.
    expect(poolStatus(d, cfg, "codex", reset + 1).state).toBe("ok");
  });

  test("reached sets a limit until the full window resets; a later healthy reading lifts it", () => {
    const d = db();
    const cfg = config();
    const reset = T0 + 5 * HOUR;
    observeQuota(d, cfg, "atticpc", "codex", codexReading(99, reset, T0, true), T0);
    let s = poolStatus(d, cfg, "codex", T0);
    expect([s.state, s.until]).toEqual(["limited", reset]);
    expect(s.reason).toContain("reported the limit reached");
    observeQuota(d, cfg, "atticpc", "codex", codexReading(99, reset, T0 + 60_000), T0 + 60_000);
    s = poolStatus(d, cfg, "codex", T0 + 60_000);
    expect(s.state).toBe("near");
  });

  test("garbage and future readings are ignored", () => {
    const d = db();
    const cfg = config();
    observeQuota(d, cfg, "atticpc", "codex", [{ observed_at: T0 + HOUR, windows: [{ window: "7d", used_pct: 100, resets_at: T0 + 2 * HOUR }] }], T0);
    observeQuota(d, cfg, "atticpc", "codex", [{ observed_at: T0, windows: [{ window: "7 days", used_pct: 100, resets_at: T0 + HOUR }] }], T0);
    observeQuota(d, cfg, "atticpc", "codex", "nope", T0);
    observeQuota(d, cfg, "atticpc", "codex", [null, { observed_at: "x" }], T0);
    expect(poolStatus(d, cfg, "codex", T0)).toMatchObject({ state: "ok", windows: [] });
  });

  test("a run that fails on the limit marks its pool until the reported reset, else a full window's, else 30 min", () => {
    const d = db();
    const cfg = config();
    observeRun(d, cfg, "claude", "r1", { succeeded: false, rateLimitFailure: true, rateLimit: { status: "rejected", resets_at: T0 + 2 * HOUR } }, T0);
    expect(poolStatus(d, cfg, "claude", T0)).toMatchObject({ state: "limited", until: T0 + 2 * HOUR, reason: "run r1 hit the rate limit" });

    observeQuota(d, cfg, "atticpc", "codex", codexReading(97, T0 + 9 * HOUR, T0), T0);
    observeRun(d, cfg, "codex", "r2", { succeeded: false, rateLimitFailure: true }, T0);
    expect(poolStatus(d, cfg, "codex", T0).until).toBe(T0 + 9 * HOUR);

    observeRun(d, cfg, "openclaw:opencode-go", "r3", { succeeded: false, rateLimitFailure: true }, T0);
    expect(poolStatus(d, cfg, "openclaw:opencode-go", T0).until).toBe(T0 + DEFAULT_LIMITED_MS);

    // A success on the pool proves it works again.
    observeRun(d, cfg, "openclaw:opencode-go", "r4", { succeeded: true, rateLimitFailure: false }, T0 + 60_000);
    expect(poolStatus(d, cfg, "openclaw:opencode-go", T0 + 60_000).state).toBe("ok");
  });

  test("claude windows from a run's stream are recorded; a rejected status limits even without a failure", () => {
    const d = db();
    const cfg = config();
    const windows = [
      { window: "5h", used_pct: 22, resets_at: T0 + 3 * HOUR },
      { window: "7d", used_pct: 95, resets_at: T0 + 80 * HOUR },
    ];
    observeRun(d, cfg, "claude", "r1", { succeeded: true, rateLimitFailure: false, rateLimit: { status: "allowed", windows } }, T0);
    const s = poolStatus(d, cfg, "claude", T0);
    expect(s.state).toBe("near");
    expect(s.windows.map((w) => [w.window, w.used_pct, w.source])).toEqual([
      ["5h", 22, "run:r1"],
      ["7d", 95, "run:r1"],
    ]);
    observeRun(d, cfg, "claude", "r2", { succeeded: false, rateLimitFailure: false, rateLimit: { status: "rejected", resets_at: T0 + 3 * HOUR } }, T0);
    expect(poolStatus(d, cfg, "claude", T0)).toMatchObject({ state: "limited", until: T0 + 3 * HOUR });
  });

  test("manual limits: set with a default hour, not lifted by a success, cleared by hand", () => {
    const d = db();
    const cfg = config();
    setQuota(d, "codex", { state: "limited", reason: "saving the last 2%" }, "atticpc", T0);
    expect(poolStatus(d, cfg, "codex", T0)).toMatchObject({ state: "limited", until: T0 + HOUR, reason: "saving the last 2%" });
    observeRun(d, cfg, "codex", "r1", { succeeded: true, rateLimitFailure: false }, T0 + 1000);
    observeQuota(d, cfg, "atticpc", "codex", codexReading(50, T0 + 9 * HOUR, T0 + 2000), T0 + 2000);
    expect(poolStatus(d, cfg, "codex", T0 + 2000).state).toBe("limited");
    // A failure that ends sooner doesn't shorten it.
    observeRun(d, cfg, "codex", "r2", { succeeded: false, rateLimitFailure: true, rateLimit: { status: "rejected", resets_at: T0 + 60_000 } }, T0 + 3000);
    expect(poolStatus(d, cfg, "codex", T0 + 3000).reason).toBe("saving the last 2%");
    setQuota(d, "codex", { state: "ok" }, "atticpc", T0 + 4000);
    expect(poolStatus(d, cfg, "codex", T0 + 4000)).toMatchObject({ state: "ok", windows: [] });

    expect(errorOf(() => setQuota(d, "codex", { state: "limited", until: T0 - 1 }, "atticpc", T0)).code).toBe("invalid_request");
    expect(errorOf(() => setQuota(d, "codex", { state: "limited", until: T0 + 40 * 24 * HOUR }, "atticpc", T0)).code).toBe("invalid_request");
    expect(errorOf(() => setQuota(d, "codex", { state: "maybe" }, "atticpc", T0)).code).toBe("invalid_request");
    expect(errorOf(() => setQuota(d, "../x", { state: "ok" }, "atticpc", T0)).code).toBe("invalid_request");
  });

  test("listQuota shows every configured pool plus any with readings", () => {
    const d = db();
    const cfg = config();
    observeRun(d, cfg, "mystery", "r1", { succeeded: false, rateLimitFailure: true }, T0);
    const res = listQuota(d, cfg, T0);
    expect(res.near_pct).toBe(90);
    expect(res.pools.map((p) => p.pool)).toEqual(["claude", "claude-laptop", "codex", "mystery", "openclaw:opencode-go"]);
  });
});

describe("routing around a limited pool", () => {
  test("near: the run stays put with a warning", () => {
    const d = db();
    const cfg = config();
    online(d, T0, "atticpc", "laptop");
    observeQuota(d, cfg, "atticpc", "codex", codexReading(98, T0 + 15 * HOUR, T0), T0);
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    expect(run.target_node).toBe("atticpc");
    expect(run.pool).toBe("codex");
    expect(run.route_note).toMatch(/^codex is at 98% of its 7d window \(resets /);
  });

  test("limited: a new run goes to the first usable fallback", () => {
    const d = db();
    const cfg = config();
    online(d, T0, "atticpc", "laptop");
    setQuota(d, "codex", { state: "limited", until: T0 + 2 * HOUR }, "atticpc", T0);
    // laptop:codex shares the codex pool, so it's skipped; atticpc:claude:haiku is next.
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", model: "gpt-5.5" }, T0);
    expect(`${run.target_node}:${run.harness}`).toBe("atticpc:claude");
    expect(run.model).toBe("haiku");
    expect(run.pool).toBe("claude");
    expect(run.route_note).toContain("codex is rate-limited until");
    expect(run.route_note).toContain("sent to atticpc:claude instead");
  });

  test("fallbacks that can't take the same work are skipped", () => {
    const d = db();
    const cfg = config({
      targets: {
        "atticpc:codex": { fallback: ["laptop:claude", "laptop:codex", "atticpc:claude"] },
        "atticpc:claude": { max_profile: "read" },
        "laptop:codex": { pool: "codex-laptop" },
        "laptop:claude": {},
      },
    });
    setQuota(d, "codex", { state: "limited" }, "atticpc", T0);
    // laptop offline: both laptop entries skipped; atticpc:claude only allows read.
    online(d, T0, "atticpc");
    let run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    expect(run.target_node).toBe("atticpc");
    expect(run.harness).toBe("codex");
    expect(run.route_note).toContain("no fallback is available");
    // A read-only run can go to atticpc:claude.
    run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", profile: "read" }, T0);
    expect(run.harness).toBe("claude");
    // A repo that only exists on atticpc keeps it off the laptop even when online.
    online(d, T0, "laptop");
    run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", repo: "hub" }, T0);
    expect(run.harness).toBe("codex");
    // Without the repo, the laptop's own pool is free.
    run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    expect(`${run.target_node}:${run.harness}`).toBe("laptop:claude");
    // A node that may not dispatch to the laptop doesn't get sent there.
    const cfg2 = config({
      targets: cfg.targets,
      rules: { dispatch_matrix: { atticpc: ["atticpc:*"] } },
    });
    run = createRun(d, cfg2, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    expect(run.harness).toBe("codex");
  });

  test("--repo --base moves with its base, to a machine that has the repo and a harness that takes one", () => {
    const d = db();
    const cfg = config({
      targets: {
        "atticpc:codex": { fallback: ["atticpc:openclaw", "atticpc:claude", "laptop:claude"] },
        "atticpc:claude": { enabled: false },
        "atticpc:openclaw": {},
        "laptop:claude": { pool: "claude-laptop", tiers: { top: ["opus", "opus-old"] } },
      },
      repos: { hub: { policy: "worktree", paths: { atticpc: "/home/u/code/hub", laptop: "C:\\code\\hub" } } },
    });
    online(d, T0, "atticpc", "laptop");
    // At the rate limit mid-run (edit and read), then with the limit known at the start.
    for (const profile of ["edit", "read"] as const) {
      const run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: profile, repo: "hub", profile, base: "pr:12" }, T0);
      expect(run.target_node).toBe("atticpc");
      expect(claimRun(d, cfg, "atticpc", T0, { base: true })!.id).toBe(run.id);
      startRun(d, cfg, "atticpc", run.id, {}, T0);
      const done = finishRun(d, cfg, "atticpc", run.id, { state: "failed", error: "limit", error_kind: "rate_limit" }, T0);
      const moved = getRun(d, cfg, done.rerouted_to!, T0)!;
      expect(moved).toMatchObject({ target_node: "laptop", harness: "claude", profile, repo: "hub", access: { base: "pr:12" } });
      setQuota(d, "codex", { state: "ok" }, "atticpc", T0);
      // The next model of the tier starts from it too.
      expect(claimRun(d, cfg, "laptop", T0, { base: true })!.access!.base).toBe("pr:12");
      startRun(d, cfg, "laptop", moved.id, {}, T0);
      const gone = finishRun(d, cfg, "laptop", moved.id, { state: "failed", error: "no such model", error_kind: "model" }, T0);
      expect(getRun(d, cfg, gone.rerouted_to!, T0)).toMatchObject({ model: "opus-old", access: { base: "pr:12" } });
      expect(claimRun(d, cfg, "laptop", T0, { base: true })!.access!.base).toBe("pr:12");
    }
    setQuota(d, "codex", { state: "limited" }, "atticpc", T0);
    for (const profile of ["edit", "read"] as const) {
      const run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: `${profile} 2`, repo: "hub", profile, base: "main" }, T0);
      expect(run).toMatchObject({ target_node: "laptop", harness: "claude", access: { base: "main", mode: profile === "edit" ? "auto" : "allowlist" } });
    }
    // Without a base OpenClaw may take it, as before.
    expect(createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "plain", repo: "hub", profile: "read" }, T0).harness).toBe("openclaw");
  });

  test("--no-fallback and replies stay on their target, with the warning", () => {
    const d = db();
    const cfg = config();
    online(d, T0, "atticpc", "laptop");
    let run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    run = runTo(d, cfg, run, { state: "succeeded", final_text: "ok", session_native_id: "thread-1" }, T0);
    setQuota(d, "codex", { state: "limited" }, "atticpc", T0 + 1000);

    const pinned = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", no_fallback: true }, T0 + 1000);
    expect(pinned.harness).toBe("codex");
    expect(pinned.route_note).toContain("queued on atticpc:codex anyway (--no-fallback)");

    const reply = replyRun(d, cfg, "atticpc", run.id, { prompt: "more" }, T0 + 1000);
    expect(reply.harness).toBe("codex");
    expect(reply.route_note).toContain("a reply stays on its session's target");

    expect(errorOf(() => createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", no_fallback: "yes" }, T0)).code).toBe("invalid_request");
  });
});

describe("re-queue on a rate-limit failure", () => {
  test("the run moves to the fallback with its wake-up, and the pool is marked", () => {
    const d = db();
    const cfg = config();
    online(d, T0, "atticpc", "laptop");
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "fix it", repo: "hub", notify: "openclaw:7000", tags: ["test"] }, T0);
    const failed = runTo(
      d,
      cfg,
      run,
      { state: "failed", error: "usage limit", error_kind: "rate_limit", rate_limit: { status: "rejected", resets_at: T0 + 4 * HOUR } },
      T0 + 1000,
    );
    expect(failed.state).toBe("failed");
    expect(failed.rerouted_to).toMatch(/^r[a-z0-9]{6}$/);
    expect(failed.notify_state).toBe("moved");
    expect(poolStatus(d, cfg, "claude", T0 + 1000)).toMatchObject({ state: "limited", until: T0 + 4 * HOUR });

    const next = getRun(d, cfg, failed.rerouted_to!, T0 + 1000)!;
    expect(next).toMatchObject({
      state: "queued",
      target_node: "atticpc",
      harness: "codex",
      repo: "hub",
      title: run.title,
      prompt: "fix it",
      notify: "openclaw:7000",
      notify_state: "pending",
      rerouted_from: run.id,
      pool: "codex",
      tags: ["test"],
    });
    expect(next.route_note).toBe(`re-queued from ${run.id}: atticpc:claude hit the claude rate limit`);

    // No wake-up for the failed run; the new run's comes when it ends, naming the one it replaced.
    expect(claimNotify(d, "atticpc", T0 + 2000)).toBeNull();
    runTo(d, cfg, next, { state: "succeeded", final_text: "done" }, T0 + 3000);
    const spec = claimNotify(d, "atticpc", T0 + 4000);
    expect(spec).toMatchObject({ run_id: next.id, rerouted_from: run.id, state: "succeeded" });

    // A retried finish of the failed run changes nothing.
    const again = finishRun(d, cfg, "atticpc", run.id, { state: "failed", error_kind: "rate_limit" }, T0 + 5000);
    expect(again.rerouted_to).toBe(next.id);
    expect((d.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(2);
  });

  test("replies, --no-fallback runs and other failures don't move; chains stop", () => {
    const d = db();
    const cfg = config({
      targets: {
        "atticpc:codex": { fallback: ["atticpc:claude"], pool: "p1" },
        "atticpc:claude": { fallback: ["atticpc:openclaw"], pool: "p2" },
        "atticpc:openclaw": { fallback: ["laptop:codex"], pool: "p3" },
        "laptop:codex": { fallback: ["laptop:claude"], pool: "p4" },
        "laptop:claude": { pool: "p5" },
      },
    });
    online(d, T0, "atticpc", "laptop");
    const limit = { state: "failed", error_kind: "rate_limit" };

    const pinned = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", no_fallback: true }, T0);
    expect(runTo(d, cfg, pinned, limit, T0).rerouted_to).toBeNull();
    setQuota(d, "p1", { state: "ok" }, "atticpc", T0);

    const other = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    expect(runTo(d, cfg, other, { state: "failed", error_kind: "auth" }, T0).rerouted_to).toBeNull();

    const first = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    const done = runTo(d, cfg, first, { state: "succeeded", final_text: "ok", session_native_id: "t1" }, T0);
    const reply = replyRun(d, cfg, "atticpc", done.id, { prompt: "more" }, T0);
    expect(runTo(d, cfg, reply, limit, T0).rerouted_to).toBeNull();
    setQuota(d, "p1", { state: "ok" }, "atticpc", T0);

    // p1 -> p2 -> p3 -> p4, then it stops (at most 3 re-queues).
    let cur = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    const hops: string[] = [];
    for (let i = 0; i < 5; i++) {
      const f = runTo(d, cfg, cur, limit, T0);
      if (!f.rerouted_to) break;
      cur = getRun(d, cfg, f.rerouted_to, T0)!;
      hops.push(`${cur.target_node}:${cur.harness}`);
    }
    expect(hops).toEqual(["atticpc:claude", "atticpc:openclaw", "laptop:codex"]);
  });
});

describe("targets", () => {
  test("listTargets: models, limits, pool state, fallbacks, and what the asking node may use", () => {
    const d = db();
    const cfg = config();
    online(d, T0, "atticpc");
    setQuota(d, "codex", { state: "limited", until: T0 + HOUR }, "atticpc", T0);
    const res = listTargets(d, cfg, "laptop", T0);
    const byName = Object.fromEntries(res.targets.map((t) => [t.target, t]));
    expect(Object.keys(byName)).toEqual(["atticpc:claude", "atticpc:codex", "atticpc:openclaw", "laptop:claude", "laptop:codex"]);
    expect(byName["atticpc:claude"]).toMatchObject({ default_model: "sonnet", models: ["haiku", "sonnet"], pool: "claude", pool_state: "ok", node_online: true, allowed: true });
    expect(byName["atticpc:codex"]).toMatchObject({ pool: "codex", pool_state: "limited", pool_until: T0 + HOUR, fallback: ["laptop:codex", "atticpc:claude:haiku"] });
    expect(byName["laptop:codex"]).toMatchObject({ max_profile: "read", node_online: false, allowed: true });
    expect(byName["atticpc:openclaw"]!.pool).toBe("openclaw:opencode-go");
    expect(listTargets(d, config({ rules: { dispatch_matrix: { laptop: ["laptop:*"] } } }), "laptop", T0).targets.find((t) => t.target === "atticpc:claude")!.allowed).toBe(false);
    expect(res.repos).toEqual([{ name: "hub", policy: "worktree", nodes: ["atticpc"] }]);
    expect(formatRepos(res.repos!).join("\n")).toMatch(/hub +atticpc · read or edit/);
    expect(JSON.stringify(res)).not.toContain("/home/u/code"); // names and machines, no paths
  });
});

describe("HTTP", () => {
  function start() {
    const dir = mkdtempSync(join(tmpdir(), "hub-quota-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const server = createServer({ db: d, config: config(), configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    return { d, server, base: `http://127.0.0.1:${server.port}` };
  }
  async function token(base: string, d: ReturnType<typeof openDb>, node: string, scopes: string[]) {
    const { code } = createEnrollCode(d, node, scopes as never, 10);
    const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
    return ((await res.json()) as { token: string }).token;
  }
  const call = (base: string, tok: string, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("quota and targets need the dispatch scope; set/clear round-trips", async () => {
    const { d, server, base } = start();
    try {
      const reader = await token(base, d, "laptop", ["search"]);
      const cli = await token(base, d, "atticpc", ["dispatch", "claim"]);
      expect((await call(base, reader, "GET", "/v1/quota")).status).toBe(403);
      expect((await call(base, reader, "GET", "/v1/targets")).status).toBe(403);
      expect((await call(base, reader, "POST", "/v1/quota/codex", { state: "limited" })).status).toBe(403);

      const set = await call(base, cli, "POST", "/v1/quota/codex", { state: "limited", reason: "test" });
      expect(set.status).toBe(200);
      expect(((await set.json()) as QuotaPoolStatus).state).toBe("limited");
      const list = (await (await call(base, cli, "GET", "/v1/quota")).json()) as QuotaResponse;
      expect(list.pools.find((p) => p.pool === "codex")?.reason).toBe("test");
      const targets = (await (await call(base, cli, "GET", "/v1/targets")).json()) as TargetsResponse;
      expect(targets.targets.find((t) => t.target === "atticpc:codex")?.pool_state).toBe("limited");
      expect((await call(base, cli, "POST", "/v1/quota/codex", { state: "ok" })).status).toBe(200);
      const bad = await call(base, cli, "POST", "/v1/quota/codex", { state: "limited", until: 1 });
      expect(bad.status).toBe(400);
      expect((await call(base, cli, "POST", "/v1/quota/Not%20A%20Pool", { state: "ok" })).status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("ingest batches carry codex readings; a malformed reading doesn't cost the batch", async () => {
    const { d, server, base } = start();
    try {
      const agent = await token(base, d, "laptop", ["ingest"]);
      const post = (body: unknown) =>
        fetch(`${base}/v1/ingest`, {
          method: "POST",
          headers: { authorization: `Bearer ${agent}`, "content-type": "application/json", "content-encoding": "gzip" },
          body: gzipSync(JSON.stringify(body)),
        });
      const now = Date.now();
      const batch = { harness: "codex", sessions: [], events: [], source_health: { state: "ok" } };
      expect((await post({ ...batch, quota: codexReading(98, now + 9 * HOUR, now - 1000) })).status).toBe(200);
      expect(poolStatus(d, config(), "codex", now).state).toBe("near");
      expect((await post({ ...batch, quota: { not: "an array" } })).status).toBe(200);
    } finally {
      server.stop(true);
    }
  });
});


describe("publish permission stays on its authorized target", () => {
  test("quota fallback never drops requested publishing permission", () => {
    const d = db(); const cfg = config();
    online(d, T0, "atticpc", "laptop");
    setQuota(d, "claude", { state: "limited", until: T0 + HOUR }, "atticpc", T0);
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "fix", profile: "edit", publish: true }, T0);
    expect(run.harness).toBe("claude");
    expect(run.access?.publish).toBe(true);
    expect(run.route_note).toContain("publish");
  });
  test("rate-limit reroute never drops requested publishing permission", () => {
    const d = db(); const cfg = config();
    online(d, T0, "atticpc", "laptop");
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "fix", profile: "edit", publish: true }, T0);
    const failed = runTo(d, cfg, run, { state: "failed", error: "usage limit", error_kind: "rate_limit", rate_limit: { status: "rejected", resets_at: T0 + HOUR } }, T0 + 1000);
    expect(failed.rerouted_to).toBeNull();
    expect(failed.access?.publish).toBe(true);
  });
});
