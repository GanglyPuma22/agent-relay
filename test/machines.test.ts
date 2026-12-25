import { describe, expect, test } from "bun:test";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MachineStatus, sessionRef, type Snapshot } from "../src/server/machine-status.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { setQuota } from "../src/server/quota.ts";
import { machineLoad, rankTargets } from "../src/server/router/machines.ts";
import { claimRun, createRun, finishRun, getRun, listTargets, startRun } from "../src/server/runs.ts";
import { describeLoad } from "../src/shared/load.ts";
import { formatTarget } from "../src/cli/targets.ts";

const T0 = Date.parse("2026-12-23T20:00:00Z");
const GiB = 1024 ** 3;
const AGENTS = { harnesses: ["claude", "codex"] };

function config(extra: Record<string, unknown> = {}): HubConfig {
  const both = { claude: {}, codex: {} };
  const t = (description: string) => ({ description, tiers: { top: ["opus"], worker: ["opus"], worker_effort: "low" } });
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      server: { os: "linux", harnesses: both, always_on: true },
      pi: { os: "linux", harnesses: both, always_on: true, light: true },
      laptop: { os: "windows", physical_host: "Laptop", harnesses: both },
      wsl: { os: "linux", physical_host: "Laptop", harnesses: both },
    },
    targets: {
      "server:claude": t("Claude"), "server:codex": { description: "Codex" }, "pi:claude": t("Claude on the Pi"),
      "laptop:claude": t("Claude"), "laptop:codex": { description: "Codex" }, "wsl:codex": {},
    },
    repos: { game: { policy: "worktree", paths: { laptop: "C:\\src\\game" } } },
    rules: { dispatch_matrix: { server: ["*"], laptop: ["*"] }, max_runs_per_hour: 100, host_run_capacity: { server: 2, Laptop: 3, pi: 1 } },
    ...extra,
  });
}

function setup(extra: Record<string, unknown> = {}) {
  const cfg = config(extra);
  const d = openDb(":memory:");
  migrate(d, MIGRATIONS);
  const clock = { now: T0 };
  const machine = new MachineStatus(d, cfg, () => clock.now);
  for (const [node, n] of Object.entries(cfg.nodes)) d.query("INSERT INTO nodes (name, os, token_hash, last_seen_at) VALUES (?, ?, ?, ?)").run(node, n.os, node, T0);
  const sample = (node: string, o: Partial<Snapshot> = {}) => machine.put(node, {
    host: node, os: cfg.nodes[node]!.os, cpu: 10, cores: 16, mem_total: 32 * GiB, mem_used: 8 * GiB,
    disks: [{ name: cfg.nodes[node]!.os === "windows" ? "C:" : "/", total: 200 * GiB, free: 60 * GiB }],
    counts: {}, jobs: [], agents: { claude: [], codex: [] }, ...o,
  }, node);
  const rank = (body: Record<string, unknown> = {}, want: Parameters<typeof rankTargets>[5] = AGENTS) => rankTargets(d, cfg, machine, "laptop", body, want, clock.now);
  const order = (...a: Parameters<typeof rank>) => rank(...a).ranked.map((r) => r.target);
  const why = (r: ReturnType<typeof rank>, target: string) => r.excluded.find((e) => e.target === target)?.reason;
  return { cfg, d, clock, machine, sample, rank, order, why };
}
const session = (id: string) => ({ ref: sessionRef(id), state: "working", updated: 1 });

describe("how busy a machine is", () => {
  test("Hub's jobs and other sessions count once each, over the whole computer", () => {
    const { cfg, d, machine, sample } = setup();
    const run = createRun(d, cfg, "server", { to: "laptop:claude", prompt: "x" }, T0);
    claimRun(d, cfg, "laptop", T0);
    startRun(d, cfg, "laptop", run.id, { session_native_id: "mine" }, T0);
    sample("laptop", { agents: { claude: [session("mine"), session("other")], codex: [] } });
    sample("wsl", { cpu: 99, agents: { claude: null, codex: [{ ...session("third"), state: "likely" }] } });
    const load = machineLoad(d, cfg, machine, "wsl");
    expect(load).toEqual({ host: "Laptop", hub_jobs: 1, slots: 3, other_sessions: 2, cpu: 10, memory_gib: 32, memory_use: 25, free_memory_gib: 24, free_disk_gib: 60, disk_low: false });
    expect(describeLoad(load)).toBe("1 of 3 slots busy, CPU 10%, 2 other active sessions");
  });

  test("a reading counts for 15 seconds, then only Hub's own records do", () => {
    const { cfg, d, clock, machine, sample } = setup();
    sample("server");
    clock.now += 14_000;
    expect(machineLoad(d, cfg, machine, "server").cpu).toBe(10);
    clock.now += 1_000;
    const load = machineLoad(d, cfg, machine, "server");
    expect(load).toMatchObject({ hub_jobs: 0, cpu: null, other_sessions: null });
    expect(describeLoad(load)).toBe("0 of 2 slots busy, no current reading of the machine");
    // A sampler that sends no session states.
    sample("server", { agents: undefined });
    expect(describeLoad(machineLoad(d, cfg, machine, "server"))).toBe("0 of 2 slots busy, CPU 10%, other sessions unknown");
  });

  test("a run keeps the load it started under", () => {
    const { cfg, d, machine, sample } = setup();
    sample("server", { cpu: 70 });
    const run = createRun(d, cfg, "laptop", { to: "server:codex", prompt: "x" }, T0);
    expect(run.load).toBeNull();
    claimRun(d, cfg, "server", T0);
    startRun(d, cfg, "server", run.id, {}, T0, machine);
    sample("server", { cpu: 5 });
    startRun(d, cfg, "server", run.id, {}, T0 + 1, machine);
    finishRun(d, cfg, "server", run.id, { state: "succeeded" }, T0 + 2);
    expect(getRun(d, cfg, run.id, T0 + 3)!.load).toMatchObject({ host: "server", hub_jobs: 1, cpu: 70 });
  });
});

test("a job that ended keeps its session from counting as other work; an empty base is refused", () => {
  const { cfg, d, machine, sample } = setup();
  const run = createRun(d, cfg, "server", { to: "laptop:codex", prompt: "x" }, T0);
  claimRun(d, cfg, "laptop", T0);
  startRun(d, cfg, "laptop", run.id, { session_native_id: "mine" }, T0);
  finishRun(d, cfg, "laptop", run.id, { state: "timed_out" }, T0);
  sample("laptop", { agents: { claude: [], codex: [{ ...session("mine"), state: "likely" }] } });
  expect(machine.routingSample("laptop").sessions).toMatchObject({ hub: 0, hub_unmatched: 0, other_working: 0 });
  expect(() => createRun(d, cfg, "server", { to: "laptop:codex", repo: "game", base: "", prompt: "y" }, T0)).toThrow("base is empty");
});

describe("which target suits a job", () => {
  test("the one with the most room, with other agents' work counted", () => {
    const { sample, order } = setup();
    for (const n of ["server", "laptop", "wsl"]) sample(n);
    expect(order()).toEqual(["server:claude", "server:codex", "laptop:claude", "laptop:codex"]);
    sample("server", { agents: { claude: [session("a"), session("b")], codex: [] } });
    expect(order()[0]).toBe("laptop:claude");
    sample("server", { cpu: 95 });
    sample("laptop", { cpu: 20 });
    expect(order()[0]).toBe("laptop:claude");
  });

  test("a missing reading costs points and rules nothing out", () => {
    const { sample, order } = setup();
    expect(order()).toEqual(["server:claude", "server:codex", "laptop:claude", "laptop:codex"]);
    sample("laptop");
    expect(order()[0]).toBe("laptop:claude");
  });

  test("a light machine is last and takes one simple job that reads", () => {
    const { cfg, d, order, rank, why, sample } = setup();
    for (const n of ["server", "laptop", "wsl", "pi"]) sample(n);
    expect(why(rank(), "pi:claude")).toContain("light machine");
    const small = { ...AGENTS, small: true };
    expect(order({ profile: "read" }, small).at(-1)).toBe("pi:claude");
    createRun(d, cfg, "laptop", { to: "pi:claude", prompt: "x" }, T0);
    sample("server", { mem_total: 4 * GiB, mem_used: GiB });
    expect(why(rank(), "server:claude")).toContain("light machine");
    expect(rank({ profile: "read" }, small).excluded.find((e) => e.target === "pi:claude")).toMatchObject({ full: true });
  });

  test("hard limits: settings, offline, usage, slots, memory, disk, repo", () => {
    const { cfg, d, clock, sample, rank, why, order } = setup();
    for (const n of ["server", "laptop", "wsl"]) sample(n);
    expect(why(rank(), "wsl:codex")).toContain("no description");
    expect(why(rank({ repo: "game" }), "server:claude")).toContain("no path on server");
    expect(order({ repo: "game", base: "pr:61", profile: "read" })).toEqual(["laptop:claude", "laptop:codex"]);
    expect(order({ profile: "research" })).toEqual(["server:claude", "laptop:claude"]);
    sample("server", { mem_used: 31 * GiB });
    expect(why(rank(), "server:codex")).toContain("free memory");
    sample("server", { disks: [{ name: "/", total: 200 * GiB, free: 5 * GiB }] });
    expect(why(rank(), "server:codex")).toContain("nearly full");
    // A small disk keeps 10% rather than 10 GiB.
    sample("server", { disks: [{ name: "/", total: 40 * GiB, free: 5 * GiB }] });
    expect(why(rank(), "server:codex")).toBeUndefined();
    setQuota(d, "codex", { state: "limited", until: T0 + 60_000 }, "test", T0);
    expect(why(rank(), "server:codex")).toContain("codex");
    for (let i = 0; i < 2; i++) createRun(d, cfg, "laptop", { to: "server:claude", prompt: `x${i}` }, T0);
    expect(rank().excluded.find((e) => e.target === "server:claude")).toMatchObject({ reason: "server is full (2 of 2 slots busy)", full: true });
    clock.now += 61_000;
    expect(why(rank(), "laptop:claude")).toBe("offline");
  });
});

test("hub targets: each machine's load, and one suggestion", () => {
  const { cfg, d, machine, sample } = setup();
  for (const n of ["server", "laptop", "wsl"]) sample(n);
  const res = listTargets(d, cfg, "laptop", T0, machine);
  expect(res.suggested).toEqual({ target: "server:claude", reason: "0 of 2 slots busy, CPU 10%, 0 other active sessions" });
  const lines = formatTarget(res.targets.find((t) => t.target === "server:claude")!);
  expect(lines).toContain("  now:      0 of 2 slots busy, CPU 10%, 0 other active sessions");
  expect(lines).toContain("  worker:   opus · effort low");
  d.query("UPDATE nodes SET last_seen_at = 0").run();
  expect(listTargets(d, cfg, "laptop", T0, machine).suggested).toBeNull();
});

test("the worker tier's own effort, unless the job names one", () => {
  const { cfg, d } = setup({ rules: { dispatch_matrix: { laptop: ["*"] } } });
  const effort = (b: object) => createRun(d, cfg, "laptop", { to: "server:claude", prompt: JSON.stringify(b), ...b }, T0).effort;
  expect(effort({ tier: "worker" })).toBe("low");
  expect(effort({ tier: "worker", effort: "high" })).toBe("high");
  expect(effort({ tier: "top" })).toBe("high");
  const bad = { targets: { "server:claude": { tiers: { top: ["opus"], worker_effort: "ultra" } } } };
  expect(() => config(bad)).toThrow("no \\\"ultra\\\" effort");
});
