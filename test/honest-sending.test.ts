import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcile } from "../src/agent/jobs.ts";
import { ALIVE_STALE_MS, Spool } from "../src/agent/exec/spool.ts";
import { supervise, type RunReporter } from "../src/agent/exec/supervisor.ts";
import { run as delegateRun } from "../src/cli/delegate.ts";
import { run as runsRun } from "../src/cli/runs.ts";
import { sendRun } from "../src/cli/send.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { recordHealth } from "../src/server/health.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimNotify } from "../src/server/notify.ts";
import { setQuota } from "../src/server/quota.ts";
import { cancelRun, claimRun, createRun, expireQueued, finishRun, getRun, heartbeatRuns, LEASE_MS, repeatedRun, replyRun, runByRequestId, startRun } from "../src/server/runs.ts";
import type { RunDetail } from "../src/shared/api.ts";
import { ClassifyError, type Classifier } from "../src/server/router/types.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

const T0 = Date.parse("2026-12-21T10:00:00Z");
const H = 3_600_000;
const REPO = join(import.meta.dir, "..");

function config(rules: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: { notify: { telegram_group: "-100200300" } } } },
      laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
    },
    targets: {
      "atticpc:claude": { default_model: "sonnet" },
      "atticpc:codex": {},
      "atticpc:openclaw": {},
      "laptop:claude": { default_model: "sonnet", fallback: ["laptop:codex", "atticpc:codex", "atticpc:claude"] },
      "laptop:codex": {},
    },
    rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["*"] }, ...rules },
    ...extra,
  });
}

function setupDb(seen: { atticpc?: number | null; laptop?: number | null } = {}) {
  const d = openDb(":memory:");
  migrate(d, MIGRATIONS);
  const add = d.query("INSERT INTO nodes (name, os, last_seen_at) VALUES (?, ?, ?)");
  add.run("atticpc", "linux", seen.atticpc === undefined ? T0 : seen.atticpc);
  add.run("laptop", "windows", seen.laptop === undefined ? T0 : seen.laptop);
  return d;
}

function markDown(d: ReturnType<typeof setupDb>, c: HubConfig, node: string, harness: string, at: number, reason = "not logged in: login expired") {
  const checks = [{ harness, state: "down" as const, reason, bin: null, version: null, auth: "failed" as const, canary: "failed" as const, canary_ms: null }];
  recordHealth(d, c, node, { trigger: "schedule", agent_version: "dev", disk_free_gib: 100, checks }, at - 1000, "dev");
  recordHealth(d, c, node, { trigger: "recheck", agent_version: "dev", disk_free_gib: 100, checks }, at, "dev");
}

describe("warnings when a job is sent", () => {
  test("an offline machine and a down target are named; a healthy one says nothing", () => {
    const c = config();
    const d = setupDb({ laptop: T0 - 5 * H });
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0).route_note).toBeNull();
    const off = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "b" }, T0);
    expect(off.state).toBe("queued");
    expect(off.route_note).toBe("laptop was offline when this was sent (last seen 5 h before), so the run waits until it is back, and is dropped if it hasn't started within 3 days");
    markDown(d, c, "atticpc", "claude", T0 - 2 * H);
    const down = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "c" }, T0);
    expect(down.route_note).toBe("atticpc:claude was down when this was sent (not logged in: login expired; for 2 h, last checked 2 h before), so the run will probably fail");
    // A result older than two check intervals says nothing about now.
    d.query("UPDATE nodes SET last_seen_at = ?").run(T0 + 20 * H);
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "d" }, T0 + 20 * H).route_note).toBeNull();
  });

  test("a machine that never connected, and expiry turned off", () => {
    const d = setupDb({ laptop: null });
    const r = createRun(d, config({ queue_expiry_hours: 0 }), "atticpc", { to: "laptop:codex", prompt: "b" }, T0);
    expect(r.route_note).toBe("laptop was offline when this was sent (never seen), so the run waits until it is back");
  });

  test("quota fallback skips a target that is down, at dispatch and when a run hits its limit", () => {
    const c = config();
    const d = setupDb();
    setQuota(d, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    const before = createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a" }, T0);
    expect(`${before.target_node}:${before.harness}`).toBe("laptop:codex");
    markDown(d, c, "laptop", "codex", T0);
    const after = createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "b" }, T0);
    expect(`${after.target_node}:${after.harness}`).toBe("atticpc:codex");

    const c2 = config();
    const d2 = setupDb();
    markDown(d2, c2, "laptop", "codex", T0);
    const r = createRun(d2, c2, "atticpc", { to: "laptop:claude", prompt: "z" }, T0);
    claimRun(d2, c2, "laptop", T0);
    startRun(d2, c2, "laptop", r.id, {}, T0);
    const failed = finishRun(d2, c2, "laptop", r.id, { state: "failed", error: "usage limit", error_kind: "rate_limit" }, T0);
    const next = getRun(d2, c2, failed.rerouted_to!, T0)!;
    expect(`${next.target_node}:${next.harness}`).toBe("atticpc:codex");
  });
});

describe("old queued jobs", () => {
  test("a machine that comes back doesn't start a job from days ago, but does take a fresh one", () => {
    const c = config();
    const d = setupDb({ laptop: T0 - H });
    const old = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "old", notify: "openclaw:7" }, T0);
    const back = T0 + 73 * H;
    const fresh = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "fresh" }, back - H);
    expect(claimRun(d, c, "laptop", back)!.id).toBe(fresh.id);
    expect(getRun(d, c, old.id, back)).toMatchObject({ state: "cancelled", error_kind: "expired", finished_at: back });
    expect(getRun(d, c, old.id, back)!.error).toContain("not started within 3 days of being sent (laptop is offline, last seen 3 days before)");
    // Whoever asked to be woken hears about it.
    expect(claimNotify(d, "atticpc", back)).toMatchObject({ run_id: old.id, state: "cancelled" });
  });

  test("the limit is a setting; 0 keeps jobs forever", () => {
    const d = setupDb();
    const c = config({ queue_expiry_hours: 2 });
    createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0);
    expect(expireQueued(d, c, T0 + 2 * H)).toHaveLength(0);
    expect(expireQueued(d, config({ queue_expiry_hours: 0 }), T0 + 9000 * H)).toHaveLength(0);
    expect(expireQueued(d, c, T0 + 2 * H + 1)).toHaveLength(1);
    expect(() => config({ queue_expiry_hours: -1 })).toThrow();
  });

  test("an expired job stops holding a slot on a capped machine", () => {
    const c = config({ host_run_capacity: { laptop: 1 } });
    const d = setupDb();
    createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0);
    expect(() => createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "b" }, T0 + H)).toThrow("active Hub runs");
    expect(createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "b" }, T0 + 73 * H).state).toBe("queued");
  });

  test("a run under way is never dropped, and a lapsed claim only once its machine has reported without it", () => {
    const c = config();
    const d = setupDb();
    const late = T0 + 80 * H;
    const running = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "long" }, T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", running.id, {}, T0);
    const claimed = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "claimed" }, T0);
    claimRun(d, c, "laptop", T0);
    expect(getRun(d, c, claimed.id, T0)!.state).toBe("claimed");
    // The laptop slept 80 h and its claim poll arrives before its heartbeat: the job may be running there.
    expect(claimRun(d, c, "laptop", late)).toBeNull();
    expect(getRun(d, c, claimed.id, late)!.state).toBe("claimed");
    // Its heartbeat names it: still under way.
    d.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'laptop'").run(late + 1000);
    heartbeatRuns(d, "laptop", [claimed.id], late + 1000);
    expect(expireQueued(d, c, late + 2000)).toEqual([]);
    // A lease that lapses with heartbeats that no longer name it: gone, and dropped.
    d.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'laptop'").run(late + 1000 + LEASE_MS + 10);
    expect(expireQueued(d, c, late + 1000 + LEASE_MS + 20)).toEqual([claimed.id]);
    expect(getRun(d, c, running.id, late)!.state).toBe("running");
    // A node that did start it after all is told to stop.
    expect(() => startRun(d, c, "laptop", claimed.id, {}, late + 3 * LEASE_MS)).toThrow("cancelled");
  });
});

describe("jobs dropped or handed out again", () => {
  test("of two lapsed claims one is handed out; the other, which its machine is running, isn't dropped", () => {
    const c = config();
    const d = setupDb();
    const ids = ["one", "two"].map((prompt, i) => createRun(d, c, "atticpc", { to: "laptop:codex", prompt }, T0 + i).id);
    const at = T0 + 72 * H - 2 * LEASE_MS;
    claimRun(d, c, "laptop", at);
    claimRun(d, c, "laptop", at);
    const later = at + LEASE_MS + 1;
    expect(claimRun(d, c, "laptop", later)!.id).toBe(ids[0]!);
    // Past the limit now, with the second one named in each heartbeat.
    d.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'laptop'").run(T0 + 72 * H + 1000);
    heartbeatRuns(d, "laptop", ids, T0 + 72 * H + 1000);
    expect(expireQueued(d, c, T0 + 72 * H + 2000)).toEqual([]);
    startRun(d, c, "laptop", ids[1]!, {}, T0 + 72 * H + 3000);
    expect(finishRun(d, c, "laptop", ids[1]!, { state: "succeeded", final_text: "WORK DONE" }, T0 + 72 * H + 4000)).toMatchObject({ state: "succeeded", final_text: "WORK DONE" });
  });

  test("one the server before this had put back in the queue, while its machine runs it, isn't dropped by the upgrade", () => {
    const c = config();
    const d = setupDb();
    const now = Date.now();
    const ids = ["runs", "waits"].map((prompt, i) => createRun(d, c, "atticpc", { to: "laptop:codex", prompt }, now - 80 * H + i).id);
    d.query("UPDATE runs SET claims = 1 WHERE id = ?").run(ids[0]!);
    expect(expireQueued(d, c, now)).toEqual([ids[1]!]);
    d.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'laptop'").run(now + 100_000);
    heartbeatRuns(d, "laptop", [ids[0]!], now + 100_000);
    expect(expireQueued(d, c, now + 101_000)).toEqual([]);
    expect(finishRun(d, c, "laptop", ids[0]!, { state: "succeeded", final_text: "ok" }, now + 102_000).state).toBe("succeeded");
  });

  test("a repeat after the job's time is up starts a new one instead of joining what is about to be dropped", () => {
    const c = config();
    const d = setupDb();
    const old = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0).id;
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0 + 71 * H)?.id).toBe(old);
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0 + 73 * H)).toBeNull();
    expect(getRun(d, c, old, T0)!.state).toBe("cancelled");
  });

  test("an answer that expires leaves the question open again", () => {
    const c = config();
    const d = setupDb();
    const asked = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a", profile: "read" }, T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", asked.id, { session_native_id: "7b9d6923-7eb9-4ea9-8b31-000000000001" }, T0);
    finishRun(d, c, "laptop", asked.id, { state: "needs_input", question: "which?", session_native_id: "7b9d6923-7eb9-4ea9-8b31-000000000001" }, T0);
    const reply = replyRun(d, c, "atticpc", asked.id, { prompt: "the first" }, T0 + 1000);
    expect(getRun(d, c, asked.id, T0)!.resolution).toBe("replied");
    expect(expireQueued(d, c, T0 + 73 * H)).toEqual([reply.id]);
    expect(getRun(d, c, asked.id, T0)).toMatchObject({ state: "needs_input", resolution: null });
  });
});

describe("a repeat and quota", () => {
  const limited = () => {
    const d = setupDb();
    setQuota(d, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    return d;
  };

  test("a job quota moved is still the one its sender meant: named model, tier and settings included", () => {
    const c = config({}, {});
    const d = limited();
    const sent = createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", model: "haiku" }, T0);
    expect(`${sent.target_node}:${sent.harness}`).toBe("laptop:codex");
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", model: "haiku" }, T0)?.id).toBe(sent.id);
    for (const other of [{}, { model: "opus" }, { model: "haiku", path: "C:/work/app" }, { model: "haiku", effort: "low" }, { model: "haiku", no_fallback: true }]) {
      expect([other, repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", ...other }, T0)]).toEqual([other, null]);
    }
    // Asked for on that target itself it is another job.
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0)).toBeNull();
  });

  test("a different tier with its own folder is never swallowed by a moved job", () => {
    const c = config({}, {});
    const d = limited();
    createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", tier: "worker" }, T0);
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", tier: "worker" }, T0)).not.toBeNull();
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", tier: "top" }, T0)).toBeNull();
  });

  test("so is one that moved after it hit the limit", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a" }, T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    const next = finishRun(d, c, "laptop", first.id, { state: "failed", error: "usage limit", error_kind: "rate_limit" }, T0).rerouted_to!;
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a" }, T0)?.id).toBe(next);
  });

  test("a request that joined a run finds it again after it has ended", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a", request_id: "request-one" }, T0);
    const again = { to: "laptop:codex", prompt: "a", request_id: "request-two" };
    expect(repeatedRun(d, c, "atticpc", again, T0)?.id).toBe(first.id);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    finishRun(d, c, "laptop", first.id, { state: "succeeded", final_text: "done" }, T0);
    expect(runByRequestId(d, c, "atticpc", "request-two", T0)?.id).toBe(first.id);
    expect(createRun(d, c, "atticpc", again, T0).id).toBe(first.id);
    expect(runByRequestId(d, c, "laptop", "request-two", T0)).toBeNull();
  });

  test("a job that must stay where it was sent doesn't join one that quota may move", () => {
    const c = config();
    const d = setupDb();
    const free = createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a" }, T0);
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", no_fallback: true }, T0)).toBeNull();
    const stays = createRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", no_fallback: true }, T0);
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a", no_fallback: true }, T0)?.id).toBe(stays.id);
    expect(repeatedRun(d, c, "atticpc", { to: "laptop:claude", prompt: "a" }, T0)?.id).toBe(free.id);
  });

  test("the answer to a joined request, asked for again, still says what the run won't do", () => {
    const c = config();
    const d = setupDb();
    createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a", notify: "openclaw:7" }, T0);
    const again = { to: "laptop:codex", prompt: "a", notify: "openclaw:8", tags: ["review"], request_id: "request-two" };
    const note = "it keeps its own --notify (openclaw:7), so openclaw:8 won't hear of it; it keeps its own tags (none)";
    expect(repeatedRun(d, c, "atticpc", again, T0)).toMatchObject({ joined: true, route_note: note });
    expect(runByRequestId(d, c, "atticpc", "request-two", T0)).toMatchObject({ joined: true, route_note: note });
    expect(createRun(d, c, "atticpc", again, T0)).toMatchObject({ joined: true, route_note: note });
  });

  test("a node that lost its search scope joins no research run", () => {
    const c = config();
    const d = setupDb();
    d.query("UPDATE nodes SET scopes = 'search,dispatch'").run();
    const research = { to: "laptop:claude", prompt: "a", profile: "research" };
    const run = createRun(d, c, "atticpc", research, T0);
    expect(repeatedRun(d, c, "atticpc", research, T0)?.id).toBe(run.id);
    d.query("UPDATE nodes SET scopes = 'dispatch' WHERE name = 'atticpc'").run();
    expect(() => repeatedRun(d, c, "atticpc", research, T0)).toThrow("search scope");
  });
});

describe("the same job twice", () => {
  const body = (over: Record<string, unknown> = {}) => ({ to: "laptop:claude", prompt: "review the diff", ...over });

  test("only a real repeat counts: same target and settings, still under way", () => {
    const c = config();
    const d = setupDb();
    expect(repeatedRun(d, c, "atticpc", body(), T0)).toBeNull();
    const first = createRun(d, c, "atticpc", body(), T0);
    expect(repeatedRun(d, c, "atticpc", body(), T0)).toMatchObject({ id: first.id, joined: true });
    expect(repeatedRun(d, c, "laptop", body(), T0)).toBeNull();
    for (const over of [{ prompt: "review the diff again" }, { to: "atticpc:claude" }, { profile: "read" }, { model: "haiku" }, { effort: "low" }, { path: "C:\\code\\x", authorize_paths: true }, { check: true }, { publish: true }]) {
      expect([over, repeatedRun(d, c, "atticpc", body(over), T0)?.id]).toEqual([over, undefined]);
    }
    expect(repeatedRun(d, c, "atticpc", body({ model: "sonnet" }), T0)?.id).toBe(first.id);
    // Sent somewhere else on purpose: it starts, and says where the other one is.
    expect(createRun(d, c, "atticpc", body({ to: "atticpc:claude" }), T0 + 60_000).route_note).toBe(
      `the same prompt from atticpc is already waiting as ${first.id} on laptop:claude (sent 60 s before)`,
    );
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    finishRun(d, c, "laptop", first.id, { state: "succeeded", final_text: "ok" }, T0);
    expect(repeatedRun(d, c, "atticpc", body(), T0)).toBeNull();
  });

  test("a repeat's own wake-up isn't lost: added when the run has none, said when it can't be", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body(), T0);
    expect(repeatedRun(d, c, "atticpc", body({ notify: "openclaw:7", timeout_minutes: 5 }), T0)).toMatchObject({ id: first.id, notify: "openclaw:7", route_note: "it will now notify openclaw:7 when it ends; it keeps its own time limit (60 min)" });
    expect(repeatedRun(d, c, "atticpc", body({ notify: "openclaw:8" }), T0)?.route_note).toBe("it keeps its own --notify (openclaw:7), so openclaw:8 won't hear of it");
    expect(repeatedRun(d, c, "atticpc", body({ notify: "openclaw:7" }), T0)?.route_note).toBeNull();
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    finishRun(d, c, "laptop", first.id, { state: "succeeded", final_text: "ok" }, T0);
    expect(claimNotify(d, "atticpc", T0)).toMatchObject({ run_id: first.id, state: "succeeded" });
  });

  test("a repeat of a run whose machine went quiet is refused with the ways out, not joined for good", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body(), T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    expect(repeatedRun(d, c, "atticpc", body(), T0 + 1000)?.id).toBe(first.id);
    expect(() => repeatedRun(d, c, "atticpc", body(), T0 + 72 * H)).toThrow(`run ${first.id} is already doing this on laptop:claude, but that machine has been silent for`);
  });

  test("a run that quota sent to a fallback is still the same job, unless --no-fallback asks for the target itself", () => {
    const c = config();
    const d = setupDb();
    setQuota(d, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    const moved = createRun(d, c, "atticpc", body(), T0);
    expect(moved.harness).toBe("codex");
    expect(repeatedRun(d, c, "atticpc", body(), T0)?.id).toBe(moved.id);
    expect(repeatedRun(d, c, "atticpc", body({ no_fallback: true }), T0)).toBeNull();
  });

  test("a run being cancelled isn't joined, and no second one starts beside it unasked", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body(), T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    cancelRun(d, c, first.id, T0, "atticpc");
    expect(() => repeatedRun(d, c, "atticpc", body(), T0)).toThrow(`run ${first.id} is already doing this on laptop:claude and is being cancelled`);
    expect(createRun(d, c, "atticpc", body(), T0).route_note).toContain(`is already being cancelled as ${first.id}`);
    // One that hadn't started is simply gone.
    const waiting = createRun(d, c, "atticpc", body({ prompt: "b" }), T0);
    cancelRun(d, c, waiting.id, T0, "atticpc");
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b" }), T0)).toBeNull();
  });

  test("a claim too old to be handed out again isn't joined", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body(), T0);
    claimRun(d, c, "laptop", T0);
    expect(repeatedRun(d, c, "atticpc", body(), T0 + 2 * H)?.id).toBe(first.id);
    expect(() => repeatedRun(d, c, "atticpc", body(), T0 + 73 * H)).toThrow(`run ${first.id} is already doing this on laptop:claude, but that machine has been silent for`);
  });

  test("the same wake-up asked for again goes to the node that delivers it now", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body({ notify: "openclaw:7" }), T0);
    d.query("UPDATE runs SET notify_node = 'laptop' WHERE id = ?").run(first.id);
    expect(repeatedRun(d, c, "atticpc", body({ notify: "openclaw:7" }), T0)).toMatchObject({ id: first.id, route_note: null });
    expect(d.query("SELECT notify_node FROM runs WHERE id = ?").get(first.id)).toEqual({ notify_node: "atticpc" });
  });

  test("runs from before the upgrade that quota had moved are still found where they were sent", () => {
    const c = config();
    const d = setupDb();
    const old = () => d.query("UPDATE runs SET asked_json = NULL").run();
    const first = createRun(d, c, "atticpc", body(), T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", first.id, {}, T0);
    const next = finishRun(d, c, "laptop", first.id, { state: "failed", error: "usage limit", error_kind: "rate_limit" }, T0).rerouted_to!;
    old();
    expect(repeatedRun(d, c, "atticpc", body(), T0)?.id).toBe(next);
    setQuota(d, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    const moved = createRun(d, c, "atticpc", body({ prompt: "b" }), T0);
    old();
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b" }), T0)?.id).toBe(moved.id);
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b", to: "atticpc:claude" }), T0)).toBeNull();
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b", effort: "low" }), T0)).toBeNull();
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b", tier: "worker" }), T0)).toBeNull();
    // Which model it was sent with isn't known.
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b", model: "opus" }), T0)).toBeNull();
    expect(repeatedRun(d, c, "atticpc", body({ prompt: "b", profile: "edit", mode: "allowlist" }), T0)).toBeNull();
  });

  test("one waiting on a fallback this node may no longer use isn't joined: it would never start", () => {
    const c = config();
    const d = setupDb();
    setQuota(d, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    const moved = createRun(d, c, "atticpc", body(), T0);
    expect(moved.harness).toBe("codex");
    const now = config({ dispatch_matrix: { atticpc: ["laptop:claude"] } });
    expect(repeatedRun(d, now, "atticpc", body(), T0)).toBeNull();
    const smaller = config();
    smaller.targets!["laptop:codex"]!.max_profile = "read";
    expect(repeatedRun(d, smaller, "atticpc", body(), T0)).toBeNull();
    // Nor one handed out to a machine that never answered: it would be refused when it's handed out again.
    claimRun(d, c, "laptop", T0);
    expect(repeatedRun(d, now, "atticpc", body(), T0 + 1)?.id).toBe(moved.id);
    expect(repeatedRun(d, now, "atticpc", body(), T0 + 2 * LEASE_MS)).toBeNull();
    // One that runs is still the same job.
    startRun(d, c, "laptop", moved.id, {}, T0);
    expect(repeatedRun(d, now, "atticpc", body(), T0)?.id).toBe(moved.id);
  });

  test("one sent while this request was being worked on counts, though it's done; who gets its questions is said", () => {
    const c = config();
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body({ by_person: true }), T0 + 10);
    expect(repeatedRun(d, c, "atticpc", body(), T0 + 20)?.route_note).toBe("what it asks goes to the owner");
    claimRun(d, c, "laptop", T0 + 20);
    startRun(d, c, "laptop", first.id, {}, T0 + 20);
    finishRun(d, c, "laptop", first.id, { state: "succeeded", final_text: "ok" }, T0 + 30);
    expect(repeatedRun(d, c, "atticpc", body(), T0 + 40)).toBeNull();
    // One that wakes the owner asks the owner too, whoever sent it.
    const c2 = config();
    c2.nodes.atticpc!.harnesses.openclaw = { notify: { telegram_group: "-100200300", telegram_dm: "100200" } };
    createRun(d, c2, "atticpc", body({ prompt: "dm", notify: "telegram:dm" }), T0 + 50);
    expect(repeatedRun(d, c2, "atticpc", body({ prompt: "dm", by_person: true }), T0 + 60)?.route_note).toBeNull();
    expect(repeatedRun(d, c2, "atticpc", body({ prompt: "dm" }), T0 + 60)?.route_note).toBe("what it asks goes to the owner");
    expect(repeatedRun(d, c, "atticpc", body(), T0 + 40, T0 + 11)).toBeNull();
    expect(repeatedRun(d, c, "atticpc", body(), T0 + 40, T0)?.id).toBe(first.id);
  });

  test("a second one doesn't speak of the first as waiting when its time is up", () => {
    const c = config();
    const d = setupDb();
    createRun(d, c, "atticpc", body(), T0);
    expect(createRun(d, c, "atticpc", body(), T0 + 73 * H).route_note ?? "").not.toContain("the same prompt");
  });

  test("the one it repeats is found among many with the same prompt", () => {
    const c = config();
    c.rules!.max_runs_per_hour = 100;
    const d = setupDb();
    const first = createRun(d, c, "atticpc", body({ path: "C:/w/0", authorize_paths: true }), T0);
    for (let i = 1; i <= 25; i++) createRun(d, c, "atticpc", body({ path: `C:/w/${i}`, authorize_paths: true }), T0 + i);
    expect(repeatedRun(d, c, "atticpc", body({ path: "C:/w/0", authorize_paths: true }), T0 + 30)?.id).toBe(first.id);
  });

  test("a request id starts one run, per sender", () => {
    const c = config();
    const d = setupDb();
    const a = createRun(d, c, "atticpc", body({ request_id: "11111111-aaaa" }), T0);
    expect(createRun(d, c, "atticpc", body({ request_id: "11111111-aaaa" }), T0 + 5).id).toBe(a.id);
    expect(createRun(d, c, "laptop", body({ request_id: "11111111-aaaa" }), T0 + 5).id).not.toBe(a.id);
    expect(() => createRun(d, c, "atticpc", body({ request_id: "x y" }), T0)).toThrow("request_id");
  });
});

describe("hub d against a server", () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    for (const f of cleanup.splice(0)) f();
  });

  /** A hub server behind a proxy whose handling of POST /v1/runs a test can break. */
  async function setup(hooks: { startedAt?: number; post?: (forward: () => Promise<Response>, n: number) => Promise<Response>; old?: boolean; gateMs?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "hub-honest-"));
    mkdirSync(join(dir, "dist"));
    const db = openDb(join(dir, "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const cfg = config();
    let choosing = 0;
    const classifier: Classifier | undefined = hooks.gateMs === undefined ? undefined : {
      name: "fake:test",
      classify: async () => {
        choosing++;
        await Bun.sleep(hooks.gateMs!);
        throw new ClassifyError("fake");
      },
    };
    if (classifier) {
      cfg.targets!["atticpc:claude"] = hubConfigSchema.parse({ ...config({}, { targets: { "atticpc:claude": { tiers: { top: ["opus"], worker: ["sonnet"] } } } }) }).targets!["atticpc:claude"]!;
      cfg.router = hubConfigSchema.parse({ ...config({}, { targets: {}, router: {} }) }).router;
    }
    const server = createServer({ db, config: cfg, configVersion: "v1", distDir: join(dir, "dist"), port: 0, classifier, startedAt: hooks.startedAt ?? 0 });
    let posts = 0;
    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const text = req.method === "POST" ? await req.text() : undefined;
        const forward = () => fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, { method: req.method, headers: { authorization: req.headers.get("authorization") ?? "", "content-type": "application/json" }, body: text });
        if (hooks.old && url.pathname.includes("/by-request/")) return Response.json({ error: "not_found" }, { status: 404 });
        if (req.method === "POST" && url.pathname === "/v1/runs" && hooks.post) return hooks.post(forward, ++posts);
        return forward();
      },
    });
    const base = `http://127.0.0.1:${proxy.port}`;
    const { code } = createEnrollCode(db, "atticpc", ["search", "dispatch", "claim"], 10);
    const { token } = (await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) })).json()) as { token: string };
    const call = (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    await call("POST", "/v1/heartbeat", { agent_version: "t" });
    const saved = process.env.HUB_CONFIG_DIR;
    process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-honest-config-"));
    writeNodeFile({ server_url: base, node: "atticpc", token });
    cleanup.push(() => {
      proxy.stop(true);
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    });
    const count = () => (db.query("SELECT count(*) AS n FROM runs").get() as { n: number }).n;
    return { db, call, count, posts: () => posts, choosing: () => choosing };
  }

  async function capture(fn: () => Promise<number>) {
    const out: string[] = [];
    const err: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (...a: unknown[]) => void (/^(GET|POST)\s/.test(String(a[0])) || out.push(a.map(String).join(" ")));
    console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
    try {
      return { code: await fn(), stdout: out, stderr: err, now: () => [...err] };
    } finally {
      [console.log, console.error] = [log, error];
    }
  }

  const req = { to: "atticpc:claude", prompt: "once" };

  test("an answer that never comes: the run that did start is found, not repeated", async () => {
    const s = await setup({ post: async (forward) => (await forward(), await Bun.sleep(3_000), new Response("late")) });
    const run = await sendRun(req, { timeoutMs: 300 });
    expect(run).toMatchObject({ state: "queued", prompt: "once" });
    expect([s.count(), s.posts()]).toEqual([1, 1]);
  });

  test("a request that never arrived is sent again, once", async () => {
    const s = await setup({ post: async (forward, n) => (n === 1 ? (await Bun.sleep(3_000), new Response("lost")) : forward()) });
    expect((await sendRun(req, { timeoutMs: 300 })).state).toBe("queued");
    expect([s.count(), s.posts()]).toEqual([1, 2]);
  });

  test("a server still choosing the model starts one run: when the retry lands, and when the command is typed again", async () => {
    const s = await setup({ gateMs: 500, post: (forward) => forward() });
    // Asked what came of it while it is still choosing, the server answers once it knows: nothing is sent again.
    expect((await sendRun(req, { timeoutMs: 200, pauseMs: 600 })).state).toBe("queued");
    expect([s.choosing(), s.count(), s.posts()]).toEqual([1, 1, 1]);
    const id = crypto.randomUUID();
    const same = await Promise.all([0, 100].map(async (ms) => (await Bun.sleep(ms), (await s.call("POST", "/v1/runs", { to: "atticpc:claude", prompt: "resent", request_id: id })).json() as Promise<RunDetail>)));
    expect(same[1]!.id).toBe(same[0]!.id);
    expect(s.count()).toBe(2);
    const twice = await Promise.all([0, 100].map(async (ms) => (await Bun.sleep(ms), (await s.call("POST", "/v1/runs", { to: "atticpc:claude", prompt: "typed twice", join_active: true, request_id: crypto.randomUUID() })).json() as Promise<RunDetail>)));
    expect(twice[1]).toMatchObject({ id: twice[0]!.id, joined: true });
    expect(s.count()).toBe(3);
  });

  test("an answer cut off half-way counts as none: the run is looked up", async () => {
    const s = await setup({ post: async (forward) => {
      const text = await (await forward()).text();
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text.slice(0, 40))); c.close(); } }), { status: 201 });
    } });
    expect(await sendRun(req)).toMatchObject({ state: "queued", prompt: "once" });
    expect([s.count(), s.posts()]).toEqual([1, 1]);
  });

  test("so does a gateway's own error, though Hub took the request; Hub's own errors stand", async () => {
    const s = await setup({ post: async (forward) => (await forward(), new Response("<h1>502 Bad Gateway</h1>", { status: 502 })) });
    expect(await sendRun(req)).toMatchObject({ state: "queued", prompt: "once" });
    expect([s.count(), s.posts()]).toEqual([1, 1]);
    const json = await setup({ post: async (forward) => (await forward(), Response.json({ error: "upstream timed out" }, { status: 504 })) });
    expect(await sendRun(req)).toMatchObject({ state: "queued", prompt: "once" });
    expect([json.count(), json.posts()]).toEqual([1, 1]);
    const own = await setup({ post: async () => Response.json({ error: "storage_low" }, { status: 503 }) });
    expect(await sendRun(req).catch((e: Error) => e)).toMatchObject({ status: 503, code: "storage_low" });
    expect(own.posts()).toBe(1);
  });

  test("an older server can't say: no blind retry, and the message says to look first", async () => {
    const s = await setup({ old: true, post: async (forward) => (await forward(), await Bun.sleep(3_000), new Response("late")) });
    const err = await sendRun(req, { timeoutMs: 300, pauseMs: 10 }).catch((e: Error) => e);
    expect((err as Error).message).toContain("the run may have started: check `hub runs` before sending it again");
    expect(s.posts()).toBe(1);
  });

  test("a request sent before this server started isn't called absent: an older one may have started it without its id", async () => {
    const s = await setup({ startedAt: Date.now(), post: async (forward) => (await forward(), await Bun.sleep(3_000), new Response("late")) });
    // As the old server left it: a run without the id. The new one came while the sender was waiting.
    const wait = sendRun(req, { timeoutMs: 400, pauseMs: 10 }).catch((e: Error) => e);
    while (s.count() === 0) await Bun.sleep(5);
    s.db.query("UPDATE runs SET request_id = NULL").run();
    expect(((await wait) as Error).message).toContain("the run may have started");
    expect([s.count(), s.posts()]).toEqual([1, 1]);
  });

  test("the same request in flight twice gets one answer, whatever else was started meanwhile", async () => {
    const s = await setup({ gateMs: 400 });
    const once = { to: "atticpc:claude", prompt: "p", join_active: true, request_id: crypto.randomUUID() };
    const post = async (ms: number, body: unknown) => (await Bun.sleep(ms), (await s.call("POST", "/v1/runs", body)).json() as Promise<RunDetail>);
    // The second copy is still choosing when the first's run is there and a newer one with the same prompt too.
    const [first, copy, other] = await Promise.all([post(0, once), post(250, once), post(100, { to: "atticpc:claude", prompt: "p" })]);
    expect(other.id).not.toBe(first.id);
    expect(copy.id).toBe(first.id);
  });

  test("a node that may only send learns where its job is, not what came of it", async () => {
    const s = await setup();
    const id = crypto.randomUUID();
    const run = (await (await s.call("POST", "/v1/runs", { ...req, request_id: id })).json()) as RunDetail;
    s.db.query("UPDATE runs SET state = 'succeeded', final_text = 'the result', preflight_json = '{\"problems\":[\"git said x\"]}' WHERE id = ?").run(run.id);
    const ask = async () => (await (await s.call("GET", `/v1/runs/by-request/${id}`)).json()) as RunDetail;
    expect(await ask()).toMatchObject({ id: run.id, final_text: "the result" });
    s.db.query("UPDATE nodes SET scopes = 'dispatch'").run();
    expect(await ask()).toMatchObject({ id: run.id, state: "succeeded", final_text: null, preflight: null });
    expect(await (await s.call("POST", "/v1/runs", { ...req, request_id: id })).json()).toMatchObject({ id: run.id, final_text: null });
  });

  test("with no server listening, it doesn't say the run may have started", async () => {
    await setup();
    const gone = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${gone.port}`;
    gone.stop(true);
    writeNodeFile({ server_url: url, node: "atticpc", token: "t" }, { force: true });
    const err = (await sendRun(req).catch((e: Error) => e)) as Error;
    expect(err.message).toBe(`hub server unreachable at ${url}`);
  });

  test("a refusal from the server is not retried", async () => {
    const s = await setup({ post: (forward) => forward() });
    const err = await sendRun({ to: "nope:claude", prompt: "x" }).catch((e: Error) => e);
    expect((err as Error).message).toContain("unknown_target");
    expect(s.posts()).toBe(1);
  });

  test("--wait --json says the run id at once on stderr, and keeps stdout for the result", async () => {
    const s = await setup();
    const errs: string[] = [];
    const waiting = capture(async () => {
      const orig = console.error;
      console.error = (...a: unknown[]) => (errs.push(a.map(String).join(" ")), orig(...a));
      return delegateRun(["--to", "atticpc:claude", "--wait", "--json", "go"], { isStdinTTY: true });
    });
    for (let i = 0; i < 50 && !errs.length; i++) await Bun.sleep(20);
    const id = /^run (r[a-z0-9]{6}) → atticpc:claude; if this wait is cut off: hub runs wait \1$/.exec(errs[0] ?? "")?.[1];
    expect(id).toBeDefined();
    const { job } = (await (await s.call("GET", "/v1/jobs/claim?wait=5")).json()) as { job: { id: string } };
    expect(job.id).toBe(id!);
    await s.call("POST", `/v1/runs/${id}/start`, {});
    await s.call("POST", `/v1/runs/${id}/finish`, { state: "succeeded", final_text: "DONE" });
    const r = await waiting;
    expect(r.code).toBe(0);
    expect((JSON.parse(r.stdout.join("\n")) as RunDetail).final_text).toBe("DONE");
  });

  test("runs wait --timeout that runs out exits 6, so a loop can tell it from a failed run", async () => {
    const s = await setup();
    const { id } = (await (await s.call("POST", "/v1/runs", { to: "atticpc:claude", prompt: "slow" })).json()) as RunDetail;
    const now = Date.now;
    let skew = 0;
    Date.now = () => now() + skew;
    try {
      const waiting = capture(() => runsRun(["wait", id, "--timeout", "1"]));
      await Bun.sleep(100);
      skew = 2 * 60_000; // the wait's minute is up; its long poll ends with this activity
      await s.call("GET", "/v1/jobs/claim?wait=1");
      const r = await waiting;
      expect([r.code, r.stderr.join("\n")]).toEqual([6, expect.stringContaining("after 1 min")]);
    } finally {
      Date.now = now;
    }
  });

  test("sending the same prompt again joins the run; --again starts another", async () => {
    const s = await setup();
    const send = async (...extra: string[]) => capture(() => delegateRun(["--to", "atticpc:claude", "--json", ...extra, "same words"], { isStdinTTY: true }));
    const first = JSON.parse((await send()).stdout.join("\n")) as RunDetail;
    const second = await send();
    expect((JSON.parse(second.stdout.join("\n")) as RunDetail).id).toBe(first.id);
    expect(second.stderr.join("\n")).toContain(`already sent: run ${first.id} (queued`);
    expect(s.count()).toBe(1);
    const third = JSON.parse((await send("--again")).stdout.join("\n")) as RunDetail;
    expect(third.id).not.toBe(first.id);
    expect(third.route_note).toContain(first.id);
    expect(s.count()).toBe(2);
    // An older client doesn't ask to join, so nothing changes for it.
    expect((await s.call("POST", "/v1/runs", { to: "atticpc:claude", prompt: "same words" })).status).toBe(201);
    expect(s.count()).toBe(3);
  });
});

describe.skipIf(process.platform !== "linux")("on the node", () => {
  const quiet: RunReporter = { start: async () => ({}) as RunDetail, progress: async () => ({ cancel_requested_at: null }) as RunDetail, finish: async () => ({}) as RunDetail };

  function spoolFor(job: Record<string, unknown>, claudeSays: string) {
    const dir = mkdtempSync(join(tmpdir(), "hub-honest-node-"));
    const bin = join(dir, "claude.sh");
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\n${claudeSays}\n`);
    chmodSync(bin, 0o755);
    const dataDir = join(dir, "data");
    const spool = new Spool(dataDir, "rabc234");
    const full = { id: "rabc234", requester: "atticpc", harness: "claude", model: null, profile: "edit", title: "t", prompt: "p", timeout_seconds: 60, repo: null, repo_path: null, repo_policy: null, created_at: 0, ...job };
    spool.writeAtomic("spec.json", JSON.stringify({ job: full, claimed_at: 0, harness_config: { bin }, redact_patterns: [] }));
    return { dir, dataDir, spool, workRoot: join(dir, "work") };
  }
  const says = (...lines: object[]) => lines.map((l) => `echo '${JSON.stringify(l)}'`).join("\n");
  const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text });

  test("a run that ends without a word is failed, not succeeded, and says whether it used tools", async () => {
    const silent = spoolFor({}, says({ type: "system", subtype: "init", session_id: "s1" }, result("")));
    const a = await supervise({ dataDir: silent.dataDir, id: "rabc234", reporter: quiet, workRoot: silent.workRoot, pollMs: 20 });
    expect(a).toMatchObject({ state: "failed", error_kind: "empty" });
    expect(a!.error).toContain("ended without a final message, and used no tools");
    const worked = spoolFor({}, says({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "make" } }] } }, result("  \\n")));
    const b = await supervise({ dataDir: worked.dataDir, id: "rabc234", reporter: quiet, workRoot: worked.workRoot, pollMs: 20 });
    expect(b!.error).toContain("after doing some work");
    // Said on the way, in the same message as the last tool call: kept, so nobody sends finished work again.
    const spoke = spoolFor({}, says({ type: "assistant", message: { content: [{ type: "text", text: "Fixed it; PR 12." }, { type: "tool_use", id: "t", name: "Bash", input: { command: "make" } }] } }, result("")));
    const e = await supervise({ dataDir: spoke.dataDir, id: "rabc234", reporter: quiet, workRoot: spoke.workRoot, pollMs: 20 });
    expect(e).toMatchObject({ state: "failed", error_kind: "empty", final_text: "Fixed it; PR 12." });
    expect(e!.error).toContain("the last thing it wrote on the way is kept");
    // Without a hub login it may have printed, before it leaves this machine.
    const token = `hub_${"aB3-".repeat(11)}`;
    const leaky = spoolFor({}, says({ type: "assistant", message: { content: [{ type: "text", text: `Found\\n${token}` }] } }, result("")));
    const f = await supervise({ dataDir: leaky.dataDir, id: "rabc234", reporter: quiet, workRoot: leaky.workRoot, pollMs: 20 });
    expect(f!.final_text).toEndWith("[REDACTED:hub_token]");
    expect(readFileSync(join(leaky.dataDir, "runs", "rabc234", "exit.json"), "utf8")).not.toContain(token);
  });

  test("a run that says it was blocked and then signs off is blocked", async () => {
    const s = spoolFor({}, says(result("Tried the build.\\nHUB_BLOCKED: no pandoc on PATH\\n\\nNothing was changed.")));
    expect(await supervise({ dataDir: s.dataDir, id: "rabc234", reporter: quiet, workRoot: s.workRoot, pollMs: 20 })).toMatchObject({ state: "blocked", question: "no pandoc on PATH" });
  });

  test("a slow checkout doesn't read as a dead supervisor; a dead one still does", async () => {
    const s = spoolFor({}, says(result("DONE")));
    const repo = join(s.dir, "repo");
    mkdirSync(repo);
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    // Stands in for a large repo: git blocks the supervisor until the hook lets go.
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch "${s.dir}/checking-out"\nwhile [ ! -e "${s.dir}/go" ]; do sleep 0.05; done\n`);
    chmodSync(join(repo, ".git", "hooks", "post-checkout"), 0o755);
    const spec = s.spool.spec()!;
    s.spool.writeAtomic("spec.json", JSON.stringify({ ...spec, job: { ...spec.job, repo: "r", repo_path: repo, repo_policy: "worktree" } }));
    // No server: the outcome stays in exit.json, which is what is looked at.
    const env = { ...process.env, HUB_WORK_DIR: s.workRoot, HUB_CONFIG_DIR: join(s.dir, "config"), HUB_URL: "http://127.0.0.1:9" };
    mkdirSync(join(s.dir, "config"));
    writeFileSync(join(s.dir, "config", "node.json"), JSON.stringify({ server_url: "http://127.0.0.1:9", node: "n", token: "t" }));
    const child = spawn(process.execPath, [join(REPO, "src", "bin.ts"), "_supervise", "rabc234", "--data-dir", s.dataDir], { env, stdio: "ignore" });
    try {
      for (let i = 0; i < 200 && !existsSync(join(s.dir, "checking-out")); i++) await Bun.sleep(50);
      expect(existsSync(join(s.dir, "checking-out"))).toBe(true);
      const deps = (ahead: number) => ({ dataDir: s.dataDir, reporter: quiet, log: () => {}, now: () => Date.now() + ahead, launch: () => {} });
      await reconcile(deps(ALIVE_STALE_MS * 3));
      expect(s.spool.has("exit.json")).toBe(false);
      // Not forever: past the time it gave, or once its process is gone, it counts as dead.
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
      await reconcile(deps(ALIVE_STALE_MS * 3));
      expect(s.spool.exit()).toMatchObject({ state: "crashed" });
    } finally {
      writeFileSync(join(s.dir, "go"), "");
      child.kill("SIGKILL");
    }
  });
});
