import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { poolStatus, setQuota } from "../src/server/quota.ts";
import {
  approveRun, cancelRun, claimRun, createRun, finishRun, getRun, heartbeatRuns, LEASE_MS,
  listRuns, progressRun, replyRun, RunError, startRun,
} from "../src/server/runs.ts";

const NOW = Date.parse("2026-12-13T00:00:00Z");
const WIN = "win:codex";
const WSL = "wsl:claude";
const OTHER = "other:codex";
const BACKUP = "backup:codex";
const DECISION = "d222222";

function config(caps?: Record<string, number>): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      win: { os: "windows", physical_host: "Shared laptop", harnesses: { codex: {} } },
      wsl: { os: "linux", physical_host: "Shared laptop", harnesses: { claude: {} } },
      other: { os: "linux", harnesses: { codex: {} } },
      backup: { os: "linux", harnesses: { codex: {} } },
    },
    targets: {
      [WIN]: { pool: "windows-pool", fallback: [OTHER], tiers: { top: ["fixture-model-1", "fixture-model-2"] } },
      [WSL]: {},
      [OTHER]: { pool: "other-pool", fallback: [WSL, BACKUP] },
      [BACKUP]: { pool: "backup-pool" },
    },
    repos: { local: { policy: "readonly", paths: { other: "/synthetic" } } },
    rules: { dispatch_matrix: { win: ["*"] }, host_run_capacity: caps },
  });
}

function database(path = ":memory:") {
  const db = openDb(path);
  migrate(db, MIGRATIONS);
  return db;
}

function code(fn: () => unknown): string {
  try { fn(); } catch (err) {
    if (err instanceof RunError) return err.code;
    throw err;
  }
  throw new Error("expected a RunError");
}

function recordDecision(db: ReturnType<typeof database>) {
  db.query(`INSERT INTO route_decisions
    (id, requester, created_at, mode, task, classifier, action, target, decision_json)
    VALUES (?, 'win', ?, 'dispatch', 'synthetic', 'fixture', 'run', ?, '{}')`).run(DECISION, NOW, WIN);
}

function markOnline(db: ReturnType<typeof database>, ...nodes: string[]) {
  for (const node of nodes) {
    db.query(`INSERT INTO nodes (name, os, hostname, token_hash, scopes, enrolled_at, last_seen_at)
      VALUES (?, 'linux', 'fixture', ?, 'claim', ?, ?)`).run(node, node, NOW, NOW);
  }
}

test("caps are opt-in by known physical host label or unlabeled node name", () => {
  expect(() => config({ "Shared laptop": 0 })).toThrow();
  expect(() => config({ "Shared laptop": 1.5 })).toThrow();
  expect(() => config({ wsl: 2 })).toThrow("unknown physical host");
  const db = database();
  try {
    const uncapped = config();
    for (const to of [WIN, WSL, WIN, WSL]) createRun(db, uncapped, "win", { to, prompt: "fixture" }, NOW);
    const optedIn = config({ "Shared laptop": 1 });
    expect(code(() => createRun(db, optedIn, "win", { to: WIN, prompt: "fixture" }, NOW))).toBe("host_capacity");
    expect(createRun(db, optedIn, "win", { to: OTHER, prompt: "fixture" }, NOW).state).toBe("queued");
    expect(code(() => createRun(db, config({ other: 1 }), "win", { to: OTHER, prompt: "fixture" }, NOW))).toBe("host_capacity");
    expect(createRun(db, uncapped, "win", { to: WSL, prompt: "fixture" }, NOW).state).toBe("queued");
  } finally {
    db.close();
  }
});

test("the reservation follows claim, re-claim, approval, heartbeat, stale and terminal state", () => {
  const db = database();
  const cfg = config({ "Shared laptop": 1 });
  const run = (to: string, now = NOW) => createRun(db, cfg, "win", { to, prompt: "synthetic" }, now);
  try {
    const first = createRun(db, cfg, "win", { to: WSL, prompt: "synthetic", mode: "ask" }, NOW);
    expect(code(() => run(WIN))).toBe("host_capacity");
    expect(claimRun(db, cfg, "wsl", NOW)?.id).toBe(first.id);
    expect(code(() => run(WIN))).toBe("host_capacity");
    const late = NOW + LEASE_MS + 1;
    expect(claimRun(db, cfg, "wsl", late)?.id).toBe(first.id);
    startRun(db, cfg, "wsl", first.id, { session_native_id: "synthetic-session" }, late);
    progressRun(db, cfg, "wsl", first.id, { approval: { id: "a1", tool: "Bash", input: "ls" } }, late + 1);
    expect(approveRun(db, cfg, "win", first.id, { approval_id: "a1", decision: "allow" }, late + 2).approval?.decision).toBe("allow");
    expect(heartbeatRuns(db, "wsl", [first.id], late + LEASE_MS)).toEqual([]);
    expect(getRun(db, cfg, first.id, late + LEASE_MS + 1)?.stale).toBe(false);
    const stale = late + 2 * LEASE_MS + 1;
    expect(getRun(db, cfg, first.id, stale)?.stale).toBe(true);
    expect(cancelRun(db, cfg, first.id, stale, "win").state).toBe("running");
    expect(heartbeatRuns(db, "wsl", [first.id], stale)).toEqual([first.id]);
    expect(code(() => run(WIN, stale))).toBe("host_capacity");
    expect(finishRun(db, cfg, "wsl", first.id, { state: "cancelled" }, stale + 1).state).toBe("cancelled");
    const second = run(WIN, stale + 2);
    expect(code(() => replyRun(db, cfg, "win", first.id, { prompt: "continue" }, stale + 2))).toBe("host_capacity");
    expect(cancelRun(db, cfg, second.id, stale + 3, "win").state).toBe("cancelled");
    expect(code(() => startRun(db, cfg, "win", second.id, {}, stale + 4))).toBe("cancelled");
    expect(replyRun(db, cfg, "win", first.id, { prompt: "continue" }, stale + 4)).toMatchObject({ state: "queued", target_node: "wsl" });
  } finally {
    db.close();
  }
});

test("HTTP rejects the full chosen host, permits real checks, and preserves a deferred decision", async () => {
  const db = database();
  const cfg = config({ "Shared laptop": 1 });
  const server = createServer({ db, config: cfg, configVersion: "fixture", distDir: ".", port: 0, now: () => NOW });
  const call = (path: string, body: unknown, token?: string) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  try {
    const { code: enrollment } = createEnrollCode(db, "win", ["dispatch"], 10, NOW);
    const response = await call("/v1/enroll", { code: enrollment, os: "windows", hostname: "fixture" });
    const { token } = await response.json() as { token: string };
    markOnline(db, "other");
    recordDecision(db);
    const full = createRun(db, cfg, "win", { to: WSL, prompt: "hold" }, NOW);
    for (const key of [{}, { no_fallback: true }, { decision_id: DECISION }]) {
      const denied = await call("/v1/runs", { to: WIN, prompt: "synthetic", tier: "top", ...key }, token);
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ error: "host_capacity", detail: expect.stringContaining("Shared laptop") });
    }
    expect(listRuns(db, { state: "all" }, NOW).map((r) => r.id)).toEqual([full.id]);
    const check = await call("/v1/runs", { to: WIN, prompt: "synthetic", check: true }, token);
    expect(check.status).toBe(201);
    const { id } = await check.json() as { id: string };
    expect(claimRun(db, cfg, "win", NOW)).toMatchObject({ id, access: { check: true } });
    cancelRun(db, cfg, full.id, NOW, "win");
    const routed = { to: WIN, prompt: "synthetic", tier: "top", decision_id: DECISION };
    expect((await call("/v1/runs", routed, token)).status).toBe(429);
    finishRun(db, cfg, "win", id, { state: "succeeded" }, NOW);
    expect((await call("/v1/runs", routed, token)).status).toBe(201);
    const replay = await call("/v1/runs", routed, token);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: "decision_unusable" });
  } finally {
    server.stop(true);
    db.close();
  }
});

test("quota fallback picks its usual destination and capacity never tries a second one", () => {
  const db = database();
  const cfg = config({ "Shared laptop": 1 });
  const run = (to: string, extra: object = {}) => createRun(db, cfg, "win", { to, prompt: "fixture", ...extra }, NOW);
  try {
    markOnline(db, "wsl", "backup");
    const hold = run(WIN);
    const started = run(OTHER);
    const failed = finishRun(db, cfg, "other", started.id, { state: "failed", error_kind: "rate_limit" }, NOW);
    expect(failed).toMatchObject({ state: "failed", rerouted_to: null, route_note: expect.stringContaining(`retry on ${WSL}`) });
    expect(poolStatus(db, cfg, "other-pool", NOW).state).toBe("limited");
    expect(code(() => run(OTHER))).toBe("host_capacity");
    expect(listRuns(db, { state: "all" }, NOW)).toHaveLength(2);
    // An incompatible fallback is still skipped by the existing quota logic.
    expect(run(OTHER, { repo: "local", profile: "read" }).target_node).toBe("other");
    cancelRun(db, cfg, hold.id, NOW, "win");
    expect(run(OTHER).target_node).toBe("wsl");
  } finally {
    db.close();
  }
});

test("model replacement takes only a released slot and a failed claim releases its reservation", () => {
  const db = database();
  const cfg = config({ "Shared laptop": 1 });
  const tiered = { to: WIN, prompt: "fixture", tier: "top" };
  const modelError = { state: "failed", error_kind: "model" };
  try {
    const first = createRun(db, cfg, "win", tiered, NOW);
    const finished = finishRun(db, cfg, "win", first.id, modelError, NOW + 1);
    const retry = getRun(db, cfg, finished.rerouted_to!, NOW + 1);
    expect(retry).toMatchObject({ model: "fixture-model-2", state: "queued", target_node: "win" });
    expect(code(() => createRun(db, cfg, "win", tiered, NOW + 1))).toBe("host_capacity");
    cfg.targets![WIN]!.enabled = false;
    expect(claimRun(db, cfg, "win", NOW + 2)).toBeNull();
    expect(getRun(db, cfg, retry!.id, NOW + 2)?.state).toBe("failed");
    const hold = createRun(db, cfg, "win", { to: WSL, prompt: "fixture" }, NOW + 3);

    // A previously admitted run can finish after a stricter cap is activated.
    const legacy = createRun(db, config(), "win", tiered, NOW + 3);
    cfg.targets![WIN]!.enabled = true;
    const blocked = finishRun(db, cfg, "win", legacy.id, modelError, NOW + 4);
    expect(blocked).toMatchObject({ state: "failed", rerouted_to: null, route_note: expect.stringContaining(`retry on ${WIN} blocked`) });
    cancelRun(db, cfg, hold.id, NOW + 5, "win");
    expect(finishRun(db, cfg, "win", legacy.id, modelError, NOW + 5).rerouted_to).toBeNull();
    expect(listRuns(db, { state: "active" }, NOW + 5)).toEqual([]);
  } finally {
    db.close();
  }
});

interface AdmissionResult { status: number; code?: string; id?: string }

async function submitTogether(path: string, cfg: HubConfig, requests: Record<string, unknown>[]) {
  const gate = new SharedArrayBuffer(4);
  const barrier = new Int32Array(gate);
  let ready = 0;
  const workers: Worker[] = [];
  try {
    return await Promise.all(requests.map((body) => new Promise<AdmissionResult>((resolve, reject) => {
      const worker = new Worker(new URL("./fixtures/run-admission-worker.ts", import.meta.url), {
        workerData: { path, config: cfg, body, now: NOW, gate },
      });
      workers.push(worker);
      worker.on("message", (message: AdmissionResult | "ready") => {
        if (message !== "ready") return resolve(message);
        if (++ready === requests.length) {
          Atomics.store(barrier, 0, 1);
          Atomics.notify(barrier, 0);
        }
      });
      worker.on("error", reject);
      worker.on("exit", (exit) => { if (exit !== 0) reject(new Error(`submission worker exited ${exit}`)); });
    })));
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

test("concurrent Bun coordinators share SQLite admission and cannot spend one decision twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-admission-"));
  const path = join(dir, "test.sqlite");
  const db = database(path);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const burst = await submitTogether(path, config({ "Shared laptop": 2 }), Array.from({ length: 8 }, (_, index) => ({
        to: index % 2 === 0 ? WIN : WSL, prompt: `fixture submission ${index}`,
      })));
      expect(burst.filter((result) => result.status === 201)).toHaveLength(2);
      expect(burst.filter((result) => result.code === "host_capacity")).toHaveLength(6);
      const active = listRuns(db, { state: "active" }, NOW);
      expect(active.map((row) => row.id).sort()).toEqual(burst.flatMap((result) => result.id ? [result.id] : []).sort());
      for (const row of active) cancelRun(db, config(), row.id, NOW, "win");
    }
    recordDecision(db);
    const duplicate = { to: WIN, prompt: "same decision", decision_id: DECISION };
    const results = await submitTogether(path, config({ "Shared laptop": 2 }), [duplicate, duplicate]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.status === 409)?.code).toBe("decision_unusable");
    expect(listRuns(db, { state: "active" }, NOW)).toHaveLength(1);
  } finally {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
}, 30_000);
