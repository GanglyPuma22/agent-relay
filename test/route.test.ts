import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MACHINE_STATUS_STALE_MS, MachineStatus, type Snapshot } from "../src/server/machine-status.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { setQuota } from "../src/server/quota.ts";
import { DEFAULT_CONFIRM_RULES, OWNER, route } from "../src/server/router/pipeline.ts";
import { ClassifyError, type Classifier, type ClassifyInput } from "../src/server/router/types.ts";
import { createRun, repeatedRun, RunError } from "../src/server/runs.ts";
import { recordHealth } from "../src/server/health.ts";
import { buildClassifier } from "../src/server/services.ts";
import type { RouteDecision } from "../src/shared/api.ts";

const T0 = Date.parse("2026-09-26T10:00:00Z");

function config(extra: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } },
      laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
    },
    targets: {
      "atticpc:claude": { description: "Claude Code on the Linux server; reviews, debugging" },
      "atticpc:codex": { description: "Codex on the Linux server; coding and tests", max_profile: "read" },
      "atticpc:openclaw": { description: "Cheap assistant; summaries, drafting" },
      "laptop:codex": { description: "Codex on the Windows GPU laptop; GPU, games" },
      "laptop:claude": {},
    },
    repos: {
      hub: { policy: "worktree", paths: { atticpc: "/home/u/code/hub" } },
      notes: { policy: "readonly", paths: { atticpc: "/home/u/notes" } },
      example: { policy: "forbidden", paths: { laptop: "C:\\example" } },
    },
    rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["laptop:*", "atticpc:claude"] }, max_runs_per_hour: 30 },
    router: { auto_run_at: 0.6, ask_owner_at: 0.15 },
    redact: { extra_patterns: ["CORP-[0-9]{4}"] },
    ...extra,
  });
}

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-route-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  return d;
}

/** A classifier that answers with fixed probabilities (spread over whatever options it's given) and records what it saw. */
function fake(probs: Record<string, number>, confidence?: number): Classifier & { seen: ClassifyInput[] } {
  const seen: ClassifyInput[] = [];
  return {
    name: "fake:test",
    seen,
    async classify(input) {
      seen.push(input);
      const probabilities = Object.fromEntries(input.options.map((o) => [o.id, probs[o.id] ?? 0]));
      const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0];
      return { choice, probabilities, confidence: confidence ?? probabilities[choice]!, latency_ms: 12, cost: 0.00003 };
    },
  };
}

async function errorOf(p: Promise<unknown>): Promise<RunError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RunError) return e;
    throw e;
  }
  throw new Error("expected a RunError");
}

describe("what the classifier is offered", () => {
  test("only targets this node could use, each with its description, plus the owner option", async () => {
    const d = db();
    const cfg = config();
    const c = fake({ "atticpc:claude": 0.9 });
    const decision = await route(d, cfg, c, "atticpc", { prompt: "fix the flaky test", profile: "edit" }, T0);
    const offered = c.seen[0]!.options.map((o) => o.id);
    expect(offered).toEqual(["atticpc:claude", "atticpc:openclaw", "laptop:codex", OWNER]);
    expect(c.seen[0]!.options[0]!.description).toBe("Claude Code on the Linux server; reviews, debugging");
    expect(c.seen[0]!.options.at(-1)!.description).toContain("Needs the owner");
    expect(c.seen[0]!.context).toEqual({ from: "atticpc", profile: "may edit files" });
    expect(c.seen[0]!.instructions).toBe("Pick where this task should run.");
    expect(decision.excluded).toEqual([
      { target: "atticpc:codex", reason: 'allows at most the "read" profile' },
      { target: "laptop:claude", reason: "no description in hub.yaml, so routing never picks it" },
    ]);
  });

  test("a target that goes down while it is being picked, or right after, gets nothing by itself", async () => {
    const d = db();
    const cfg = config();
    const down = () => {
      const checks = [{ harness: "claude", state: "down" as const, reason: `login refused for hub_${"aB3-".repeat(11)}`, bin: null, version: null, auth: "failed" as const, canary: "failed" as const, canary_ms: null }];
      for (const t of [T0, T0 + 1]) recordHealth(d, cfg, "atticpc", { trigger: "schedule", agent_version: "dev", disk_free_gib: 100, checks }, t, "dev");
    };
    const c = fake({ "atticpc:claude": 0.9 });
    const picked = await route(d, cfg, c, "atticpc", { prompt: "x" }, T0);
    expect(picked.action).toBe("run");
    const during = await route(d, cfg, { ...c, classify: async (i: ClassifyInput) => (down(), c.classify(i)) }, "atticpc", { prompt: "y" }, T0 + 2);
    expect(during).toMatchObject({ action: "ask", target: "atticpc:claude" });
    expect(during.reason).toContain("it just went down");
    const sent = { to: "atticpc:claude", prompt: "x", decision_id: picked.id };
    let refused: unknown;
    try {
      createRun(d, cfg, "atticpc", sent, T0 + 2);
    } catch (e) {
      refused = e;
    }
    expect(refused).toMatchObject({ code: "route_needs_choice" });
    // Chosen by hand it still goes, with the warning, and without the login the check printed.
    const run = createRun(d, cfg, "atticpc", { ...sent, manual_target: true }, T0 + 2);
    expect(run.route_note).toContain("login refused for [REDACTED:hub_token]");
    expect(during.reason).toContain("login refused for [REDACTED:hub_token]");
    // A decision whose job turned out to be running already is used up too.
    d.query("UPDATE health_targets SET state = 'ok'").run();
    const again = await route(d, cfg, c, "atticpc", { prompt: "x" }, T0 + 3);
    const repeat = { ...sent, decision_id: again.id };
    expect(repeatedRun(d, cfg, "atticpc", repeat, T0 + 3)?.id).toBe(run.id);
    expect(() => createRun(d, cfg, "atticpc", repeat, T0 + 3)).toThrow(`already started run ${run.id}`);
    down();
    const after = await route(d, cfg, c, "atticpc", { prompt: "z" }, T0 + 3);
    expect(after.excluded.find((x) => x.target === "atticpc:claude")?.reason).toBe("down in hub health: login refused for [REDACTED:hub_token]");
    expect(JSON.stringify(d.query("SELECT * FROM route_decisions").all())).not.toContain("aB3-aB3-");
  });

  test("the matrix, the repo, and limited pools narrow it further", async () => {
    const d = db();
    const cfg = config();
    const c = fake({ "atticpc:claude": 0.9 });
    await route(d, cfg, c, "laptop", { prompt: "x" }, T0);
    expect(c.seen[0]!.options.map((o) => o.id)).toEqual(["atticpc:claude", "laptop:codex", OWNER]);

    await route(d, cfg, c, "atticpc", { prompt: "x", repo: "hub" }, T0);
    expect(c.seen[1]!.options.map((o) => o.id)).toEqual(["atticpc:claude", "atticpc:codex", "atticpc:openclaw", OWNER]);
    expect(c.seen[1]!.context.repo).toBe("hub");

    setQuota(d, "codex", { state: "limited", until: T0 + 3_600_000 }, "atticpc", T0);
    const decision = await route(d, cfg, c, "atticpc", { prompt: "x" }, T0);
    expect(c.seen[2]!.options.map((o) => o.id)).not.toContain("laptop:codex");
    expect(decision.excluded.find((x) => x.target === "laptop:codex")?.reason).toContain("codex is rate-limited until");

    expect((await errorOf(route(d, cfg, c, "atticpc", { prompt: "x", repo: "nope" }, T0))).code).toBe("unknown_repo");
    expect((await errorOf(route(d, cfg, c, "atticpc", { prompt: "x", repo: "example" }, T0))).code).toBe("repo_forbidden");
    expect((await errorOf(route(d, cfg, c, "atticpc", { prompt: "x", repo: "notes", profile: "edit" }, T0))).code).toBe("repo_readonly");
  });

  test("the task is redacted and trimmed before it leaves", async () => {
    const d = db();
    const c = fake({ "atticpc:claude": 0.9 });
    const key = `sk-ant-api03-${"A".repeat(40)}`;
    await route(d, config(), c, "atticpc", { prompt: `use ${key} and ticket CORP-1234 ${"x".repeat(9000)}` }, T0);
    const task = c.seen[0]!.task;
    expect(task).not.toContain(key);
    expect(task).not.toContain("CORP-1234");
    expect(task.length).toBe(6000);
    const logged = d.query("SELECT task FROM route_decisions").get() as { task: string };
    expect(logged.task).not.toContain(key);
  });
});

describe("the decision", () => {
  test("confident: runs on the pick", async () => {
    const d = db();
    const decision = await route(d, config(), fake({ "laptop:codex": 0.93, "atticpc:claude": 0.07 }, 0.91), "atticpc", { prompt: "profile the GPU" }, T0);
    expect(decision).toMatchObject({ action: "run", target: "laptop:codex", confidence: 0.91, p_owner: 0, classifier: "fake:test", cost: 0.00003 });
    expect(decision.reason).toBe("fake:test picked laptop:codex at 91%; laptop is offline, so the run waits until it's back");
    expect(decision.ranked.map((o) => [o.target, o.p])).toEqual([
      ["laptop:codex", 0.93],
      ["atticpc:claude", 0.07],
      ["atticpc:codex", 0],
      ["atticpc:openclaw", 0],
    ]);
  });

  test("below auto_run_at: asks", async () => {
    const d = db();
    const decision = await route(d, config(), fake({ "atticpc:claude": 0.55, "atticpc:openclaw": 0.45 }), "atticpc", { prompt: "x" }, T0);
    expect(decision.action).toBe("ask");
    expect(decision.target).toBe("atticpc:claude");
    expect(decision.reason).toBe("not sure enough (55%, runs on its own at 60%); choose one");
  });

  test("owner picked, or owner at ask_owner_at or more even when confident: asks", async () => {
    const d = db();
    let decision = await route(d, config(), fake({ owner: 0.9, "atticpc:claude": 0.1 }), "atticpc", { prompt: "x" }, T0);
    expect([decision.action, decision.target]).toEqual(["ask", OWNER]);
    decision = await route(d, config(), fake({ "atticpc:claude": 0.8, owner: 0.2 }), "atticpc", { prompt: "x" }, T0);
    expect(decision.action).toBe("ask");
    expect(decision.reason).toBe('this looks like something for the owner (20% "needs the owner")');
    decision = await route(d, config(), fake({ "atticpc:claude": 0.86, owner: 0.14 }), "atticpc", { prompt: "x" }, T0);
    expect(decision.action).toBe("run");
  });

  test("an always-ask rule wins over any confidence; custom rules replace the built-in ones", async () => {
    const d = db();
    let decision = await route(d, config(), fake({ "atticpc:claude": 0.99 }), "atticpc", { prompt: "Flash the new firmware to the ESP32" }, T0);
    expect([decision.action, decision.confirm_rule]).toEqual(["ask", "physical hardware"]);
    expect(decision.reason).toBe("it matches an always-ask rule (physical hardware)");
    const custom = config({ router: { confirm_always: [{ pattern: "\\bbanana\\b", reason: "fruit" }] } });
    decision = await route(d, custom, fake({ "atticpc:claude": 0.99 }), "atticpc", { prompt: "Flash the new firmware" }, T0);
    expect(decision.action).toBe("run");
    decision = await route(d, custom, fake({ "atticpc:claude": 0.99 }), "atticpc", { prompt: "peel a Banana" }, T0);
    expect(decision.confirm_rule).toBe("fruit");
  });

  test("a classifier failure asks, with the error; no usable target asks without calling it", async () => {
    const d = db();
    const broken: Classifier = {
      name: "broken",
      classify: async () => {
        throw new ClassifyError("jev: HTTP 502");
      },
    };
    let decision = await route(d, config(), broken, "atticpc", { prompt: "x" }, T0);
    expect(decision).toMatchObject({ action: "ask", target: null, error: "jev: HTTP 502", ranked: [] });
    expect(decision.reason).toBe("the router's classifier failed (jev: HTTP 502); choose a target");

    const c = fake({});
    decision = await route(d, config({ rules: { dispatch_matrix: { atticpc: ["laptop:claude"] } } }), c, "atticpc", { prompt: "x" }, T0);
    expect(c.seen).toHaveLength(0);
    expect(decision.reason).toBe("no target can take this task (see excluded)");
  });

  test("not configured, or a bad request: errors", async () => {
    const d = db();
    const noRouter = hubConfigSchema.parse({ ...config(), router: undefined });
    expect((await errorOf(route(d, noRouter, fake({}), "atticpc", { prompt: "x" }, T0))).code).toBe("router_not_configured");
    expect((await errorOf(route(d, config(), undefined, "atticpc", { prompt: "x" }, T0))).code).toBe("router_not_configured");
    expect((await errorOf(route(d, config(), fake({}), "atticpc", { prompt: "  " }, T0))).code).toBe("invalid_request");
    expect((await errorOf(route(d, config(), fake({}), "atticpc", { prompt: "x", profile: "full" }, T0))).code).toBe("invalid_request");
  });
});

describe("the log, and the run that follows", () => {
  test("a run that follows the pick is 'auto'; another choice is 'chosen'; each decision starts one run", async () => {
    const d = db();
    const cfg = config();
    d.query("INSERT INTO nodes (name, os, last_seen_at) VALUES ('atticpc', 'linux', ?)").run(T0);
    const picked = await route(d, cfg, fake({ "atticpc:claude": 0.9 }), "atticpc", { prompt: "review it" }, T0);
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "review it", decision_id: picked.id }, T0);
    expect(run.route_note).toBe(`routed by fake:test at 90% (decision ${picked.id})`);
    expect(d.query("SELECT outcome, chosen_target, run_id FROM route_decisions WHERE id = ?").get(picked.id)).toEqual({
      outcome: "auto",
      chosen_target: "atticpc:claude",
      run_id: run.id,
    });
    expect((d.query("SELECT decision_id FROM runs WHERE id = ?").get(run.id) as { decision_id: string }).decision_id).toBe(picked.id);
    expect(() => createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "again", decision_id: picked.id }, T0)).toThrow("already started");

    const unsure = await route(d, cfg, fake({ "atticpc:claude": 0.5, "atticpc:openclaw": 0.5 }), "atticpc", { prompt: "draft it" }, T0);
    const chosen = createRun(d, cfg, "atticpc", { to: "atticpc:openclaw", prompt: "draft it", decision_id: unsure.id }, T0);
    expect(chosen.route_note).toBe(`chosen by hand; fake:test picked atticpc:claude at 50% (decision ${unsure.id})`);
    expect((d.query("SELECT outcome FROM route_decisions WHERE id = ?").get(unsure.id) as { outcome: string }).outcome).toBe("chosen");
  });

  test("decision ids are checked: format, owner, dry runs, age", async () => {
    const d = db();
    const cfg = config();
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        if (e instanceof RunError) return e.code;
        throw e;
      }
      return "ok";
    };
    const mine = await route(d, cfg, fake({ "atticpc:claude": 0.9 }), "atticpc", { prompt: "x" }, T0);
    const dry = await route(d, cfg, fake({ "atticpc:claude": 0.9 }), "atticpc", { prompt: "x", explain: true }, T0);
    const run = (id: string, by = "atticpc", at = T0) => code(() => createRun(d, cfg, by, { to: "atticpc:claude", prompt: "x", decision_id: id }, at));
    expect(run("zzz")).toBe("invalid_request");
    expect(run(mine.id, "laptop")).toBe("decision_not_found");
    expect(run(dry.id)).toBe("decision_unusable");
    expect(run(mine.id, "atticpc", T0 + 3_600_001)).toBe("decision_unusable");
    expect(run(mine.id)).toBe("ok");
  });
});

describe("automatic routing load guard", () => {
  const GiB = 1024 ** 3;
  const prompt = "review the diff";
  const chooseLaptop = () => fake({ "laptop:codex": 0.93, "atticpc:claude": 0.07 });

  function setup(loadGuard = true, capacities: Record<string, number> = { Laptop: 3, atticpc: 3 }) {
    const base = config();
    const cfg = config({
      nodes: {
        ...base.nodes,
        laptop: { ...base.nodes.laptop!, physical_host: "Laptop" },
        "gpu-lab": { os: "linux", physical_host: "Laptop", harnesses: { codex: {} } },
      },
      targets: {
        ...base.targets,
        "gpu-lab:codex": { description: "WSL with Codex" },
        "laptop:codex": { ...base.targets!["laptop:codex"], fallback: ["atticpc:claude"] },
      },
      rules: { ...base.rules, host_run_capacity: capacities },
      router: { load_guard: loadGuard },
    });
    const d = db();
    const clock = { now: T0 };
    const machine = new MachineStatus(d, cfg, () => clock.now);
    const add = d.query("INSERT INTO nodes (name, os, token_hash, last_seen_at) VALUES (?, ?, ?, ?)");
    for (const [node, settings] of Object.entries(cfg.nodes)) add.run(node, settings.os, node, T0);
    const sample = (node: string, overrides: Partial<Snapshot> = {}) => {
      const os = cfg.nodes[node]!.os;
      machine.put(node, {
        host: node, os, cpu: 25, cores: 16, mem_total: 32 * GiB, mem_used: 16 * GiB,
        disks: [{ name: os === "windows" ? "C:" : node === "gpu-lab" ? "/ (WSL)" : "/", total: 100 * GiB, free: 60 * GiB }],
        counts: {}, jobs: [], agents: { claude: [], codex: [] }, ...overrides,
      }, node);
    };
    const pick = (c = chooseLaptop(), body = { prompt }) => route(d, cfg, c, "atticpc", body, clock.now, machine);
    return { cfg, d, clock, machine, sample, pick };
  }

  test("portable placement is explicit, keeps the harness, and preserves a light preference", async () => {
    const { d, cfg, sample, machine } = setup();
    cfg.router!.portable_nodes = ["laptop", "atticpc"];
    const body = { prompt, tags: ["fleet-portable"], profile: "read" };
    const decide = (extra = {}) => route(d, cfg, chooseLaptop(), "atticpc", { ...body, ...extra }, T0, machine);
    sample("laptop", { cpu: 35 });
    sample("gpu-lab");
    sample("atticpc");
    expect((await decide()).target).toBe("laptop:codex");
    sample("laptop", { cpu: 84 });
    sample("atticpc", { cpu: 5 });
    expect((await decide()).target).toBe("atticpc:codex");
    sample("laptop", { cpu: 90 });
    for (const extra of [{ tags: [] }, { profile: undefined }, { check: true }]) {
      expect((await decide(extra)).reason).not.toContain("Balanced portable");
    }
    await expect(decide({ profile: "research" })).rejects.toThrow("search scope");
    expect((await decide({ prompt: "buy a book" })).action).toBe("ask");
    expect((await decide({ repo: "hub" })).reason).not.toContain("Balanced portable");
    expect((await route(d, cfg, fake({ "laptop:codex": 0.55, "atticpc:codex": 0.45 }), "atticpc", body, T0, machine)).action).toBe("ask");
    const pick = await decide();
    expect(pick).toMatchObject({ action: "run", target: "atticpc:codex", reason: expect.stringContaining("Balanced portable") });
    const request = { ...body, decision_id: pick.id, to: pick.target };
    const submit = (opts = {}) => createRun(d, cfg, "atticpc", { ...request, ...opts }, T0, undefined, undefined, machine);
    expect(() => submit({ tags: [] })).toThrow("portable placement");
    sample("atticpc", { cpu: 91 });
    expect((await decide()).action).toBe("ask");
    expect(() => submit()).toThrow("CPU is busy");
    sample("atticpc");
    expect(submit().target_node).toBe("atticpc");
    expect(() => submit()).toThrow("already started");
    d.close();
  });

  test("portable pool cannot widen descriptions, tiers or the dispatch matrix", async () => {
    const { d, cfg, sample, machine } = setup();
    cfg.router!.portable_nodes = ["laptop", "atticpc"];
    sample("laptop", { cpu: 94 }); sample("atticpc");
    const body = { prompt, tags: ["fleet-portable"], profile: "read" };
    const decide = () => route(d, cfg, chooseLaptop(), "atticpc", body, T0, machine);
    cfg.targets!["atticpc:codex"]!.tiers = { top: ["different"] };
    expect((await decide()).action).toBe("ask");
    delete cfg.targets!["atticpc:codex"]!.tiers;
    expect((await route(d, cfg, chooseLaptop(), "laptop", body, T0, machine)).action).toBe("ask");
    delete cfg.targets!["atticpc:codex"]!.description;
    expect((await decide()).action).toBe("ask");
    d.close();
  });

  test("defaults off and can be explicitly disabled", async () => {
    const { d, pick } = setup(false);
    const implicit = await route(d, config(), chooseLaptop(), "atticpc", { prompt }, T0);
    expect(implicit.action).toBe("run");
    expect((await pick()).action).toBe("run");
    d.close();
  });

  test("standalone provider activity follows the physical host without charging idle sessions", async () => {
    const { d, sample, pick } = setup();
    const active = (ref: string) => ({ ref, updated: T0, state: "likely" });
    sample("laptop", { agents: undefined });
    expect((await pick()).reason).toContain("session signals are incomplete");
    sample("laptop", { agents: { claude: [{ref:"00000001",updated:T0,state:"idle"}], codex: [active("00000002")] } });
    sample("gpu-lab", { agents: { claude: [], codex: [active("00000003")] } });
    expect((await pick()).action).toBe("run");
    sample("gpu-lab", { agents: { claude: [], codex: [active("00000003"), active("00000004")] } });
    expect(await pick()).toMatchObject({ action:"ask", reason:expect.stringContaining("3 active sessions, Hub's jobs included") });
    d.close();
  });

  test("missing, stale and incomplete samples ask with a specific reason", async () => {
    const { clock, d, sample, pick } = setup();
    expect(await pick()).toMatchObject({ action: "ask", target: "laptop:codex", reason: expect.stringContaining("telemetry is missing") });
    sample("laptop", { disks: [] });
    expect(await pick()).toMatchObject({ action: "ask", reason: expect.stringContaining("telemetry is incomplete") });
    sample("laptop");
    clock.now += MACHINE_STATUS_STALE_MS;
    expect(await pick()).toMatchObject({ action: "ask", reason: expect.stringContaining("telemetry is stale") });
    d.close();
  });

  test("valid samples continue routing and an uncapped host asks for a choice", async () => {
    const { d, sample, pick } = setup();
    sample("laptop");
    expect(await pick()).toMatchObject({ action: "run", target: "laptop:codex" });
    const uncapped = setup(true, { atticpc: 3 });
    uncapped.sample("laptop");
    expect(await uncapped.pick()).toMatchObject({ action: "ask", reason: expect.stringContaining("no configured Hub run capacity") });
    d.close();
    uncapped.d.close();
  });

  test("a fresh sampler with a stale or absent worker heartbeat still asks", async () => {
    const { d, clock, sample, pick } = setup();
    clock.now += 60_001;
    sample("laptop");
    expect(await pick()).toMatchObject({ action: "ask", reason: expect.stringContaining("heartbeat is offline or missing") });
    d.query("UPDATE nodes SET last_seen_at=? WHERE name='laptop'").run(clock.now);
    expect((await pick()).action).toBe("run");
    d.close();
  });

  test("a near quota holds auto routing and a later change also holds submission", async () => {
    const { d, cfg, machine, sample, pick } = setup();
    sample("laptop");
    const decision = await pick();
    d.query("INSERT INTO quota_windows VALUES ('codex', '7d', 95, ?, ?, 'test')").run(T0 + 60_000, T0);
    expect(await pick()).toMatchObject({ action: "ask", reason: expect.stringContaining("codex is at 95%") });
    const body = { to: "laptop:codex", prompt };
    expect(() => createRun(d, cfg, "atticpc", { ...body, decision_id: decision.id }, T0, undefined, undefined, machine)).toThrow("codex is at 95%");
    expect(createRun(d, cfg, "atticpc", body, T0).target_node).toBe("laptop");
    d.close();
  });

  test("CPU, memory and disk pressure hold the confident target without picking a different harness", async () => {
    const { d, sample, pick } = setup();
    sample("atticpc");
    const pressures: [Partial<Snapshot>, string][] = [
      [{ cpu: 85 }, "CPU is busy"],
      [{ mem_used: 31 * GiB }, "free memory"],
      [{ disks: [{ name: "C:", total: 100 * GiB, free: 9 * GiB }] }, "free on C:"],
    ];
    for (const [sampleOverrides, reason] of pressures) {
      sample("laptop", sampleOverrides);
      expect(await pick()).toMatchObject({ action: "ask", target: "laptop:codex", reason: expect.stringContaining(reason) });
    }
    expect(await pick(chooseLaptop(), { prompt: "Flash the new firmware" })).toMatchObject({
      action: "ask", reason: expect.stringContaining("always-ask rule"),
    });
    d.close();
  });

  test("a WSL pick uses both the Windows host and guest samples", async () => {
    const { d, sample, pick } = setup();
    const guest = fake({ "gpu-lab:codex": 0.95 });
    sample("gpu-lab");
    expect(await pick(guest)).toMatchObject({ action: "ask", reason: expect.stringContaining("laptop machine telemetry is missing") });
    sample("laptop", { cpu: 90 });
    expect(await pick(guest)).toMatchObject({ action: "ask", reason: expect.stringContaining("laptop CPU is busy") });
    sample("laptop");
    expect(await pick(guest)).toMatchObject({ action: "run", target: "gpu-lab:codex" });
    d.close();
  });

  test("queued, claimed and running jobs on sibling environments fill one shared cap", async () => {
    const { cfg, d, sample, pick } = setup();
    sample("laptop");
    const runs = ["queued", "claimed", "running", "failed"].map((state) => {
      const run = createRun(d, cfg, "atticpc", { to: "gpu-lab:codex", prompt, check: true }, T0);
      d.query("UPDATE runs SET state=? WHERE id=?").run(state, run.id);
      return run;
    });
    expect(await pick()).toMatchObject({ action: "ask", reason: expect.stringContaining("Laptop has 3 active Hub runs (limit 3)") });
    d.query("UPDATE runs SET state='cancelled' WHERE id=?").run(runs[0]!.id);
    expect((await pick()).action).toBe("run");
    d.close();
  });

  test("rechecks after routing and preserves explicit choices and preflight", async () => {
    const { cfg, clock, d, machine, sample, pick } = setup();
    sample("laptop");
    const decision = await pick();
    const body = { to: decision.target, decision_id: decision.id, prompt };
    clock.now += MACHINE_STATUS_STALE_MS;
    const submit = (extra = {}) => createRun(d, cfg, "atticpc", { ...body, ...extra }, clock.now, undefined, undefined, machine);
    expect(submit).toThrow("telemetry is stale");
    expect(d.query("SELECT run_id FROM route_decisions WHERE id=?").get(decision.id)).toEqual({ run_id: null });
    expect(submit({ manual_target: true }).target_node).toBe("laptop");
    const preflight = await route(d, cfg, chooseLaptop(), "atticpc", { prompt, check: true }, clock.now, machine);
    expect(preflight.action).toBe("run");
    expect(submit({ decision_id: preflight.id, check: true }).access?.check).toBe(true);
    d.close();
  });

  test("does not auto-substitute a quota fallback whose task fit has not been established", async () => {
    const { cfg, d, machine, sample, pick } = setup();
    sample("laptop");
    sample("atticpc");
    const decision = await pick();
    setQuota(d, "codex", { state: "limited", until: T0 + 60_000 }, "atticpc", T0);
    const body = { to: "laptop:codex", prompt };
    const auto = () => createRun(d, cfg, "atticpc", { ...body, decision_id: decision.id }, T0, undefined, undefined, machine);
    expect(auto).toThrow("quota changed the proposed destination");
    expect(createRun(d, cfg, "atticpc", body, T0).target_node).toBe("atticpc");
    d.close();
  });
});

describe("built-in always-ask rules", () => {
  const hit = (task: string) => DEFAULT_CONFIRM_RULES.find((r) => new RegExp(r.pattern, "i").test(task))?.reason;

  test("they catch hands-on, money, posting and deploy tasks, and not words that merely contain the keywords", () => {
    expect(hit("Flash the new firmware onto the controller board")).toBe("physical hardware");
    expect(hit("Pay the hosting invoice")).toBe("spending money");
    expect(hit("Deploy the main branch to production")).toBe("a production deploy or a merge to main");
    for (const ok of ["Check the payload schema", "Draft a friendly follow-up email", "the merged PRs", "Write the release notes"]) expect(hit(ok)).toBeUndefined();
  });
});

describe("HTTP", () => {
  test("uses live machine telemetry for automatic routing and rechecks an unused decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-route-load-http-"));
    mkdirSync(join(dir, "dist"));
    const d = db();
    const cfg = config({
      rules: { ...config().rules, host_run_capacity: { laptop: 2 } },
      router: { load_guard: true },
    });
    let now = T0;
    const server = createServer({
      db: d, config: cfg, configVersion: "x", distDir: join(dir, "dist"), port: 0,
      now: () => now, classifier: fake({ "laptop:codex": 0.95 }),
    });
    const post = (path: string, body: object, token?: string) => fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
    });
    try {
      const { code } = createEnrollCode(d, "laptop", ["ingest", "dispatch"], 10, now);
      const enrolled = await post("/v1/enroll", { code, os: "windows", hostname: "fixture" });
      const { token } = await enrolled.json() as { token: string };
      const prompt = "review the diff";
      const decide = async () => await (await post("/v1/route", { prompt }, token)).json() as RouteDecision;
      expect(await decide()).toMatchObject({ action: "ask", reason: expect.stringContaining("telemetry is missing") });
      d.query("UPDATE nodes SET last_seen_at=? WHERE name='laptop'").run(now);
      expect((await post("/v1/machine-status", {
        host: "fixture", os: "windows", cpu: 22, cores: 8, mem_total: 32e9, mem_used: 14e9,
        counts: {}, agents: { claude: [], codex: [] }, disks: [{ name: "C:", total: 1e12, free: 1e11 }],
      }, token)).status).toBe(204);
      const decision = await decide();
      expect(decision).toMatchObject({ action: "run", target: "laptop:codex" });
      now += MACHINE_STATUS_STALE_MS;
      const run = { to: "laptop:codex", prompt, decision_id: decision.id };
      const held = await post("/v1/runs", run, token);
      expect(held.status).toBe(409);
      expect(await held.json()).toMatchObject({ error: "route_needs_choice", detail: expect.stringContaining("telemetry is stale") });
      expect((await post("/v1/runs", { ...run, manual_target: true }, token)).status).toBe(201);
    } finally {
      server.stop(true);
      d.close();
    }
  });

  test("POST /v1/route: dispatch scope, rate limit, 503 when not configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-route-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const cfg = config({ router: { max_per_minute: 2 } });
    const withRouter = createServer({ db: d, config: cfg, configVersion: "v1", distDir: join(dir, "dist"), port: 0, classifier: fake({ "atticpc:claude": 0.9 }) });
    const without = createServer({ db: d, config: cfg, configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    const token = async (base: string, node: string, scopes: string[]) => {
      const { code } = createEnrollCode(d, node, scopes as never, 10);
      const r = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
      return ((await r.json()) as { token: string }).token;
    };
    const post = (base: string, tok: string, body: unknown) =>
      fetch(`${base}/v1/route`, { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
    try {
      const base = `http://127.0.0.1:${withRouter.port}`;
      const reader = await token(base, "laptop", ["search"]);
      const cli = await token(base, "atticpc", ["dispatch"]);
      expect((await post(base, reader, { prompt: "x" })).status).toBe(403);
      const ok = await post(base, cli, { prompt: "review the diff" });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as RouteDecision).target).toBe("atticpc:claude");
      expect((await post(base, cli, { prompt: "" })).status).toBe(400);
      expect((await post(base, cli, { prompt: "x" })).status).toBe(429);
      const res = await post(`http://127.0.0.1:${without.port}`, cli, { prompt: "x" });
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([503, "router_not_configured"]);
    } finally {
      withRouter.stop(true);
      without.stop(true);
    }
  });
});

test("buildClassifier: from router.classifier and the secrets", () => {
  const secrets = (vals: Record<string, string>) => ({ get: (k: string) => vals[k], warnings: [] });
  const noRouter = hubConfigSchema.parse({ ...config(), router: undefined });
  expect(buildClassifier(noRouter, secrets({}))).toEqual({});
  const jev = config({ router: { classifier: { key_env: "OPENROUTER_API_KEY" } } });
  expect(buildClassifier(jev, secrets({})).warning).toBe("router: disabled, OPENROUTER_API_KEY is not set; hub d needs --to");
  expect(buildClassifier(jev, secrets({ OPENROUTER_API_KEY: "k" })).classifier?.name).toBe("jev:typesafe/jev-1.13");
  // A keyless local decisions server.
  expect(buildClassifier(config(), secrets({})).classifier?.name).toBe("jev:typesafe/jev-1.13");
  const llm = config({ router: { classifier: { provider: "llm-json", url: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-flash" } } });
  expect(buildClassifier(llm, secrets({})).warning).toContain("needs key_env");
  const llmKey = config({ router: { classifier: { provider: "llm-json", url: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-flash", key_env: "K" } } });
  expect(buildClassifier(llmKey, secrets({ K: "k" })).classifier?.name).toBe("llm-json:deepseek/deepseek-v4-flash");
});
