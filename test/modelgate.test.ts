import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInvocation, isModelFamily, newestInFamily, resolveCodexFamily } from "../src/agent/exec/harness.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { setQuota } from "../src/server/quota.ts";
import { chooseTier } from "../src/server/router/modelgate.ts";
import { route } from "../src/server/router/pipeline.ts";
import { ClassifyError, type Classifier, type ClassifyInput } from "../src/server/router/types.ts";
import { claimRun, createRun, finishRun, getRun, listTargets, replyRun, RunError } from "../src/server/runs.ts";
import type { JobSpec, ModelGateDecision, RouteDecision, RunDetail } from "../src/shared/api.ts";

const T0 = Date.parse("2026-09-30T10:00:00Z");

const TIERS = {
  claude: { top: ["claude-opus-5-5"], worker: ["claude-sonnet-5-5", "claude-sonnet-5"] },
  codex: { top: ["gpt-6.1-sol", "gpt-6-astra"], worker: ["gpt-6-luna"] },
};

function raw(extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } } },
    targets: {
      "atticpc:claude": { description: "Claude", tiers: TIERS.claude, fallback: ["atticpc:codex"] },
      "atticpc:codex": { description: "Codex", tiers: TIERS.codex },
      "atticpc:openclaw": { description: "OpenClaw" },
    },
    rules: { dispatch_matrix: { atticpc: ["*"] }, max_runs_per_hour: 30 },
    router: {},
    ...extra,
  };
}

function config(extra: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse(raw(extra));
}

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-modelgate-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  d.query(
    `INSERT INTO nodes (name, os, hostname, token_hash, scopes, tailnet_ip, enrolled_at, last_seen_at, agent_version, revoked_at)
     VALUES ('atticpc', 'linux', 'h', 'hash', 'claim', NULL, ?, ?, 'v', NULL)`,
  ).run(T0, T0);
  return d;
}

/** A classifier with a fixed answer that records what it saw. */
function fake(choice: string, confidence: number, pWorker = choice === "worker" ? confidence : 1 - confidence): Classifier & { seen: ClassifyInput[] } {
  const seen: ClassifyInput[] = [];
  return {
    name: "fake:test",
    seen,
    async classify(input) {
      seen.push(input);
      return { choice, probabilities: { top: 1 - pWorker, worker: pWorker }, confidence, latency_ms: 9, cost: 0.00002 };
    },
  };
}

function failing(): Classifier {
  return {
    name: "fake:down",
    async classify() {
      throw new ClassifyError("fake:down: timeout");
    },
  };
}

function gateOf(tier: "top" | "worker", id = "mabcdef"): ModelGateDecision {
  return { id, classifier: "fake:test", tier, confidence: 0.9, p_worker: 0.9, reason: `picked ${tier}`, latency_ms: 1, cost: null, error: null };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof RunError) return e.code;
    throw e;
  }
  throw new Error("expected a RunError");
}

describe("config", () => {
  test("tiers, default_effort, and their checks", () => {
    expect(config().targets!["atticpc:codex"]!.tiers!.worker).toEqual(["gpt-6-luna"]);
    const bad = (targets: Record<string, unknown>) => {
      const r = hubConfigSchema.safeParse(raw({ targets }));
      return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    };
    expect(bad({ "atticpc:claude": { tiers: TIERS.claude, default_model: "x" } })).toEqual([
      "targets.atticpc:claude.default_model: use either tiers or default_model, not both",
    ]);
    expect(bad({ "atticpc:claude": { tiers: TIERS.claude, models: ["claude-opus-5-5"] } })).toEqual([
      'targets.atticpc:claude.tiers.worker.0: "claude-sonnet-5-5" isn\'t in this target\'s models',
      'targets.atticpc:claude.tiers.worker.1: "claude-sonnet-5" isn\'t in this target\'s models',
    ]);
    expect(bad({ "atticpc:claude": { default_effort: "ultra" } })).toEqual(["targets.atticpc:claude.default_effort: claude takes low|medium|high|xhigh|max"]);
    expect(bad({ "atticpc:openclaw": { default_effort: "high" } })).toEqual(["targets.atticpc:openclaw.default_effort: openclaw takes no effort level"]);
    expect(bad({ "atticpc:codex": { default_effort: "ultra", tiers: { top: ["gpt-6.1-sol"] } } })).toEqual([]);
    expect(bad({ "atticpc:codex": { tiers: { top: [] } } }).length).toBe(1);
    expect(bad({ "atticpc:codex": { tiers: { top: ["a", "b", "a"] } } })).toEqual(['targets.atticpc:codex.tiers.top.2: "a" is listed twice']);
    expect(config().router!.model_gate.step_down_at).toBe(0.7);
  });
});

describe("chooseTier", () => {
  test("steps down only when the classifier picks worker at step_down_at or more", async () => {
    const d = db();
    const cfg = config();
    const sure = await chooseTier(d, cfg, fake("worker", 0.84), "atticpc", { prompt: "what's the capital of France?" }, "dispatch", T0);
    expect([sure.tier, sure.reason]).toEqual(["worker", "fake:test rated it simple at 84%; worker tier"]);
    const unsure = await chooseTier(d, cfg, fake("worker", 0.6), "atticpc", { prompt: "x" }, "dispatch", T0);
    expect([unsure.tier, unsure.reason]).toEqual(["top", "fake:test leaned simple at 60%, under step_down_at 70%; top tier"]);
    const top = await chooseTier(d, cfg, fake("top", 0.95), "atticpc", { prompt: "x" }, "dispatch", T0);
    expect([top.tier, top.reason]).toEqual(["top", "fake:test picked the top tier at 95%"]);
    const custom = config({ router: { model_gate: { step_down_at: 0.5 } } });
    expect((await chooseTier(d, custom, fake("worker", 0.6), "atticpc", { prompt: "x" }, "dispatch", T0)).tier).toBe("worker");
  });

  test("offers the two tier cards, the profile, and only the redacted task", async () => {
    const d = db();
    const c = fake("top", 0.9);
    const key = `sk-ant-api03-${"A".repeat(40)}`;
    await chooseTier(d, config(), c, "atticpc", { prompt: `use ${key} to ${"x".repeat(9000)}`, profile: "read" }, "dispatch", T0);
    const seen = c.seen[0]!;
    expect(seen.options.map((o) => o.id)).toEqual(["top", "worker"]);
    expect(seen.options[0]!.description).toContain("Needs the strongest model");
    expect(seen.options[1]!.description).toContain("drafting a short message");
    expect(seen.context).toEqual({ profile: "read-only" });
    expect(seen.instructions).toBe("Pick the model tier this task needs.");
    expect(seen.task).not.toContain(key);
    expect(seen.task.length).toBe(6000);
    const logged = d.query("SELECT task FROM model_decisions").get() as { task: string };
    expect(logged.task).not.toContain(key);
  });

  test("any failure, no classifier, the gate off, or no budget: top, and still logged", async () => {
    const d = db();
    const cfg = config();
    const down = await chooseTier(d, cfg, failing(), "atticpc", { prompt: "x" }, "dispatch", T0);
    expect([down.tier, down.error, down.reason]).toEqual(["top", "fake:down: timeout", "the model gate failed (fake:down: timeout); top tier"]);
    expect((await chooseTier(d, cfg, undefined, "atticpc", { prompt: "x" }, "dispatch", T0)).reason).toBe(
      "no classifier is set up (hub.yaml router:); top tier",
    );
    const c = fake("worker", 0.99);
    const off = await chooseTier(d, config({ router: { model_gate: { enabled: false } } }), c, "atticpc", { prompt: "x" }, "dispatch", T0);
    expect(off.tier).toBe("top");
    let asked = 0;
    await chooseTier(d, config({ router: { model_gate: { enabled: false } } }), c, "atticpc", { prompt: "x" }, "dispatch", T0, () => ++asked > 0);
    expect(asked).toBe(0); // no call, so no slot of the per-minute budget
    const spent = await chooseTier(d, cfg, c, "atticpc", { prompt: "x" }, "dispatch", T0, () => false);
    expect([spent.tier, spent.reason]).toEqual(["top", "over router.max_per_minute, so no model gate call; top tier"]);
    expect(c.seen.length).toBe(0);
    const rows = d.query("SELECT tier, mode, error FROM model_decisions ORDER BY rowid").all();
    expect(rows.length).toBe(5);
  });
});

describe("the run's model and effort", () => {
  test("no gate: the top tier's first model, effort high", () => {
    const d = db();
    const run = createRun(d, config(), "atticpc", { to: "atticpc:claude", prompt: "x" }, T0);
    expect([run.model, run.tier, run.effort, run.model_note]).toEqual(["claude-opus-5-5", "top", "high", "top tier (no model gate for this run)"]);
  });

  test("the gate's tier picks the model, and the decision links to the run", async () => {
    const d = db();
    const cfg = config();
    const gate = await chooseTier(d, cfg, fake("worker", 0.9), "atticpc", { prompt: "note that I parked on level 3" }, "dispatch", T0);
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "note that I parked on level 3" }, T0, undefined, gate);
    expect([run.model, run.tier]).toEqual(["gpt-6-luna", "worker"]);
    expect(run.model_note).toBe("model gate: fake:test rated it simple at 90%; worker tier");
    expect(d.query("SELECT run_id FROM model_decisions WHERE id = ?").get(gate.id)).toEqual({ run_id: run.id });
    expect((d.query("SELECT model_decision_id FROM runs WHERE id = ?").get(run.id) as { model_decision_id: string }).model_decision_id).toBe(gate.id);
  });

  test("a named model or tier skips the gate; both at once is an error", () => {
    const d = db();
    const cfg = config();
    const named = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", model: "claude-sonnet-5" }, T0);
    expect([named.model, named.tier, named.model_note]).toEqual(["claude-sonnet-5", null, "named in the request"]);
    const tier = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", tier: "worker" }, T0);
    expect([tier.model, tier.tier, tier.model_note]).toEqual(["gpt-6-luna", "worker", "worker tier (asked for)"]);
    expect(codeOf(() => createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", tier: "worker", model: "gpt-6-luna" }, T0))).toBe("invalid_request");
    expect(codeOf(() => createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", tier: "cheap" }, T0))).toBe("invalid_request");
  });

  test("a target without tiers keeps its default model (OpenClaw: its own), and takes no effort", () => {
    const d = db();
    const cfg = config();
    const oc = createRun(d, cfg, "atticpc", { to: "atticpc:openclaw", prompt: "x" }, T0);
    expect([oc.model, oc.tier, oc.effort, oc.model_note]).toEqual([null, null, null, "openclaw's own default model"]);
    const asked = createRun(d, cfg, "atticpc", { to: "atticpc:openclaw", prompt: "x", tier: "worker", effort: "max" }, T0);
    expect([asked.effort, asked.model_note]).toEqual([
      null,
      "openclaw's own default model; atticpc:openclaw has no tiers, so the worker tier doesn't apply; openclaw takes no effort level, so \"max\" is ignored",
    ]);
  });

  test("effort: named, a target default, clamped to what the harness takes", () => {
    const d = db();
    const cfg = config({
      targets: {
        "atticpc:claude": { tiers: TIERS.claude, default_effort: "xhigh" },
        "atticpc:codex": { tiers: TIERS.codex },
      },
    });
    expect(createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0).effort).toBe("xhigh");
    expect(createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", effort: "ultra" }, T0).effort).toBe("ultra");
    const clamped = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", effort: "ultra" }, T0);
    expect([clamped.effort, clamped.model_note]).toEqual(["max", 'top tier (no model gate for this run); effort max (claude has no "ultra")']);
    expect(codeOf(() => createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", effort: "extreme" }, T0))).toBe("invalid_request");
  });

  test("the claimed job carries the effort; hub targets shows tiers and the default effort", () => {
    const d = db();
    const cfg = config();
    createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", effort: "max" }, T0);
    const job = claimRun(d, cfg, "atticpc", T0 + 1)!;
    expect([job.model, job.effort]).toEqual(["gpt-6.1-sol", "max"]);
    const targets = listTargets(d, cfg, "atticpc", T0).targets;
    const codex = targets.find((t) => t.target === "atticpc:codex")!;
    expect([codex.tiers, codex.default_effort]).toEqual([{ top: TIERS.codex.top, worker: TIERS.codex.worker }, "high"]);
    const oc = targets.find((t) => t.target === "atticpc:openclaw")!;
    expect([oc.tiers, oc.default_effort]).toEqual([null, null]);
  });

  test("a rate-limit fallback keeps the tier and effort, on the fallback's own models", () => {
    const d = db();
    const cfg = config();
    setQuota(d, "claude", { state: "limited", until: T0 + 3_600_000 }, "test", T0);
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", effort: "xhigh" }, T0, undefined, gateOf("worker"));
    expect([run.harness, run.model, run.tier, run.effort]).toEqual(["codex", "gpt-6-luna", "worker", "xhigh"]);
    expect(run.model_note).toBe("worker tier, as on atticpc:claude");
  });

  test("a fallback re-resolves the asked effort on its own harness, or uses its default", () => {
    const d = db();
    const cfg = config({
      targets: {
        "atticpc:claude": { tiers: TIERS.claude, fallback: ["atticpc:codex"] },
        "atticpc:codex": { tiers: TIERS.codex, default_effort: "xhigh" },
      },
    });
    setQuota(d, "claude", { state: "limited", until: T0 + 3_600_000 }, "test", T0);
    expect(createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0).effort).toBe("xhigh");
    expect(createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", effort: "ultra" }, T0).effort).toBe("ultra");
  });

  test("a rate-limit failure re-queues with the tier and the asked effort", () => {
    const d = db();
    const cfg = config();
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", effort: "ultra" }, T0, undefined, gateOf("worker"));
    expect(run.effort).toBe("max");
    claimRun(d, cfg, "atticpc", T0 + 1);
    const failed = finishRun(d, cfg, "atticpc", run.id, { state: "failed", error_kind: "rate_limit" }, T0 + 2);
    const next = getRun(d, cfg, failed.rerouted_to!, T0 + 3)!;
    expect([next.harness, next.model, next.tier, next.effort]).toEqual(["codex", "gpt-6-luna", "worker", "ultra"]);
    expect((d.query("SELECT model_decision_id FROM runs WHERE id = ?").get(next.id) as { model_decision_id: string }).model_decision_id).toBe("mabcdef");
  });

  test("a reply that names another model drops the thread's tier", () => {
    const d = db();
    const cfg = config();
    const first = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0, undefined, gateOf("worker"));
    claimRun(d, cfg, "atticpc", T0 + 1);
    finishRun(d, cfg, "atticpc", first.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0 + 2);
    const reply = replyRun(d, cfg, "atticpc", first.id, { prompt: "and?", model: "claude-opus-5-5" }, T0 + 3);
    expect([reply.model, reply.tier, reply.model_note]).toEqual(["claude-opus-5-5", null, "named in the request"]);
  });

  test("a reply to a run on the harness default stays on it after tiers are added", () => {
    const d = db();
    const before = config({ targets: { "atticpc:claude": { description: "Claude" } } });
    const first = createRun(d, before, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0);
    expect(first.model).toBeNull();
    claimRun(d, before, "atticpc", T0 + 1);
    finishRun(d, before, "atticpc", first.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0 + 2);
    const after = config();
    const reply = replyRun(d, after, "atticpc", first.id, { prompt: "and?" }, T0 + 3);
    expect([reply.model, reply.tier, reply.model_note]).toEqual([null, null, "the thread's model (the harness default)"]);
  });

  test("a reply keeps the thread's model, tier and effort unless it names others", () => {
    const d = db();
    const cfg = config();
    const first = createRun(d, cfg, "atticpc", { to: "atticpc:claude", prompt: "x", effort: "max" }, T0, undefined, gateOf("worker"));
    claimRun(d, cfg, "atticpc", T0 + 1);
    finishRun(d, cfg, "atticpc", first.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0 + 2);
    const reply = replyRun(d, cfg, "atticpc", first.id, { prompt: "and?" }, T0 + 3);
    expect([reply.model, reply.tier, reply.effort]).toEqual(["claude-sonnet-5-5", "worker", "max"]);
    claimRun(d, cfg, "atticpc", T0 + 4);
    finishRun(d, cfg, "atticpc", reply.id, { state: "succeeded" }, T0 + 5);
    const lower = replyRun(d, cfg, "atticpc", first.id, { prompt: "and?", effort: "low" }, T0 + 6);
    expect(lower.effort).toBe("low");
  });
});

test("a tiered target's pool is its top model's, in hub targets and in routing", async () => {
  const d = db();
  const cfg = config({
    targets: {
      "atticpc:claude": { description: "Claude", tiers: TIERS.claude },
      "atticpc:openclaw": { description: "OpenClaw", tiers: { top: ["opencode-go/deepseek-v4-pro"] } },
    },
  });
  expect(listTargets(d, cfg, "atticpc", T0).targets.find((t) => t.target === "atticpc:openclaw")!.pool).toBe("openclaw:opencode-go");
  setQuota(d, "openclaw:opencode-go", { state: "limited", until: T0 + 3_600_000 }, "test", T0);
  const decision = await route(d, cfg, fake("top", 0.9), "atticpc", { prompt: "x" }, T0);
  expect(decision.excluded.map((x) => x.target)).toContain("atticpc:openclaw");
});

test("routing with an explicit tier checks that tier's pool", async () => {
  const d = db();
  const cfg = config({
    targets: {
      "atticpc:openclaw": { description: "OpenClaw", tiers: { top: ["opencode-go/deepseek-v4-pro"], worker: ["openrouter/deepseek/deepseek-v4-flash"] } },
    },
  });
  setQuota(d, "openclaw:opencode-go", { state: "limited", until: T0 + 3_600_000 }, "test", T0);
  const worker = await route(d, cfg, fake("top", 0.9), "atticpc", { prompt: "x", tier: "worker" }, T0);
  expect(worker.excluded.map((x) => x.target)).not.toContain("atticpc:openclaw");
  const top = await route(d, cfg, fake("top", 0.9), "atticpc", { prompt: "x", tier: "top" }, T0);
  expect(top.excluded.map((x) => x.target)).toContain("atticpc:openclaw");
  await expect(route(d, cfg, fake("top", 0.9), "atticpc", { prompt: "x", tier: "middle" }, T0)).rejects.toThrow("tier must be");
});

describe("a tier model that's unavailable", () => {
  test("re-queues on the next model of the tier, then stops at the end of the list", () => {
    const d = db();
    const cfg = config();
    const run = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", notify: undefined, tags: ["test"] }, T0);
    expect(run.model).toBe("gpt-6.1-sol");
    claimRun(d, cfg, "atticpc", T0 + 1);
    const failed = finishRun(d, cfg, "atticpc", run.id, { state: "failed", error: "model not found", error_kind: "model" }, T0 + 2);
    expect(failed.rerouted_to).not.toBeNull();
    const next = getRun(d, cfg, failed.rerouted_to!, T0 + 3)!;
    expect([next.target_node, next.harness, next.model, next.tier, next.effort, next.rerouted_from, next.tags]).toEqual([
      "atticpc",
      "codex",
      "gpt-6-astra",
      "top",
      "high",
      run.id,
      ["test"],
    ]);
    expect(next.model_note).toBe("top tier: gpt-6.1-sol was unavailable, so the next one");
    expect(next.route_note).toBe(`re-queued from ${run.id}: gpt-6.1-sol was unavailable on atticpc:codex`);
    claimRun(d, cfg, "atticpc", T0 + 4);
    const last = finishRun(d, cfg, "atticpc", next.id, { state: "failed", error: "model not found", error_kind: "model" }, T0 + 5);
    expect(last.rerouted_to).toBeNull();
  });

  test("a run that produced output isn't retried, nor is OpenClaw (it can't show it did nothing)", () => {
    const d = db();
    const cfg = config();
    const busy = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0);
    claimRun(d, cfg, "atticpc", T0 + 1);
    const failed = finishRun(d, cfg, "atticpc", busy.id, { state: "failed", error_kind: "model", usage: { output_tokens: 812 } }, T0 + 2);
    expect(failed.rerouted_to).toBeNull();

    const oc = config({
      targets: { "atticpc:openclaw": { tiers: { top: ["opencode-go/deepseek-v4-pro", "openrouter/deepseek/deepseek-v4-pro"] } } },
    });
    const run = createRun(d, oc, "atticpc", { to: "atticpc:openclaw", prompt: "x" }, T0 + 3);
    expect(run.pool).toBe("openclaw:opencode-go");
    claimRun(d, oc, "atticpc", T0 + 4);
    expect(finishRun(d, oc, "atticpc", run.id, { state: "failed", error_kind: "model" }, T0 + 5).rerouted_to).toBeNull();
  });

  test("a model named by hand, or another kind of failure, isn't retried", () => {
    const d = db();
    const cfg = config();
    const named = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x", model: "gpt-6.1-sol" }, T0);
    claimRun(d, cfg, "atticpc", T0 + 1);
    expect(finishRun(d, cfg, "atticpc", named.id, { state: "failed", error_kind: "model" }, T0 + 2).rerouted_to).toBeNull();
    const other = createRun(d, cfg, "atticpc", { to: "atticpc:codex", prompt: "x" }, T0 + 3);
    claimRun(d, cfg, "atticpc", T0 + 4);
    expect(finishRun(d, cfg, "atticpc", other.id, { state: "failed", error_kind: "other" }, T0 + 5).rerouted_to).toBeNull();
  });
});

describe("harness argv", () => {
  const job = (harness: "claude" | "codex", effort: string | null): JobSpec => ({
    id: "rabc234",
    requester: "atticpc",
    harness,
    model: "m",
    effort,
    profile: "read",
    title: "t",
    prompt: "p",
    timeout_seconds: 60,
    repo: null,
    repo_path: null,
    repo_policy: null,
    created_at: T0,
  });
  const opts = () => ({ bin: "x", cwd: "/tmp", spoolDir: mkdtempSync(join(tmpdir(), "hub-mg-spool-")), sessionId: "s" });

  test("claude gets --effort, codex gets model_reasoning_effort; odd or missing values add nothing", () => {
    const claude = buildInvocation(job("claude", "max"), opts()).argv;
    expect(claude[claude.indexOf("--effort") + 1]).toBe("max");
    const codex = buildInvocation(job("codex", "ultra"), opts()).argv;
    expect(codex).toContain('model_reasoning_effort="ultra"');
    expect(buildInvocation(job("claude", "ultra"), opts()).argv).not.toContain("--effort");
    expect(buildInvocation(job("codex", 'high" -c x="y'), opts()).argv.join(" ")).not.toContain("model_reasoning_effort");
    expect(buildInvocation(job("claude", null), opts()).argv).not.toContain("--effort");
  });
});

describe("HTTP", () => {
  test("POST /v1/runs runs the gate only without a model or tier (and not for --check); hub route shows it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-mg-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const cfg = config({ router: { max_per_minute: 3 } });
    const c: Classifier & { seen: ClassifyInput[] } = (() => {
      const seen: ClassifyInput[] = [];
      return {
        name: "fake:test",
        seen,
        async classify(input) {
          seen.push(input);
          const ids = input.options.map((o) => o.id);
          if (ids.includes("worker")) return { choice: "worker", probabilities: { top: 0.1, worker: 0.9 }, confidence: 0.9, latency_ms: 1, cost: null };
          const probabilities = Object.fromEntries(ids.map((id) => [id, id === "atticpc:codex" ? 1 : 0]));
          return { choice: "atticpc:codex", probabilities, confidence: 0.9, latency_ms: 1, cost: null };
        },
      };
    })();
    const server = createServer({ db: d, config: cfg, configVersion: "v1", distDir: join(dir, "dist"), port: 0, classifier: c });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const { code } = createEnrollCode(d, "atticpc", ["dispatch"] as never, 10);
      const tok = ((await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) })).json()) as {
        token: string;
      }).token;
      const post = async (path: string, body: unknown) => {
        const r = await fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
        return { status: r.status, body: (await r.json()) as unknown };
      };
      // A request that would be refused never reaches the classifier.
      expect((await post("/v1/runs", { to: "atticpc:codex", prompt: "  " })).status).toBe(400);
      expect((await post("/v1/runs", { to: "atticpc:codex", prompt: "x", no_fallback: "yes" })).status).toBe(400);
      expect((await post("/v1/runs", { to: "atticpc:codex", prompt: "x", tags: ["Not A Tag"] })).status).toBe(400);
      expect(c.seen.length).toBe(0);
      const gated = await post("/v1/runs", { to: "atticpc:codex", prompt: "what time is it in Tokyo?" });
      expect(gated.status).toBe(201);
      expect([(gated.body as RunDetail).model, (gated.body as RunDetail).tier]).toEqual(["gpt-6-luna", "worker"]);
      expect(c.seen.length).toBe(1);

      await post("/v1/runs", { to: "atticpc:codex", prompt: "x", model: "gpt-6-astra" });
      await post("/v1/runs", { to: "atticpc:codex", prompt: "x", tier: "top" });
      await post("/v1/runs", { to: "atticpc:openclaw", prompt: "x" });
      expect(c.seen.length).toBe(1);

      const dry = await post("/v1/route", { prompt: "note this down", explain: true });
      const decision = dry.body as RouteDecision;
      expect(decision.target).toBe("atticpc:codex");
      expect(decision.model_gate?.tier).toBe("worker");
      expect(c.seen.length).toBe(3);
      // The per-minute budget (3) is shared: the next gate call is skipped, and the run still goes, on top.
      const over = await post("/v1/runs", { to: "atticpc:claude", prompt: "x" });
      expect([(over.body as RunDetail).model, (over.body as RunDetail).model_note]).toEqual([
        "claude-opus-5-5",
        "model gate: over router.max_per_minute, so no model gate call; top tier",
      ]);
      expect(c.seen.length).toBe(3);
      const modes = d.query("SELECT mode, COUNT(*) AS n FROM model_decisions GROUP BY mode ORDER BY mode").all();
      expect(modes).toEqual([
        { mode: "dispatch", n: 2 },
        { mode: "explain", n: 1 },
      ]);
    } finally {
      server.stop(true);
    }
  });
});

describe("Codex model families", () => {
  const catalog = (slugs: [string, string?][]) => JSON.stringify({ models: slugs.map(([slug, visibility]) => ({ slug, visibility: visibility ?? "list" })) });

  test("the newest listed model of the family, compared by number", () => {
    const c = catalog([["gpt-6-sol"], ["gpt-6.1-sol"], ["gpt-5.6-sol"], ["gpt-6-luna"], ["gpt-6-astra"], ["gpt-6.10-sol"], ["gpt-7-sol", "hide"], ["gpt-7-sol-preview"]]);
    expect(newestInFamily(c, "sol")).toBe("gpt-6.10-sol");
    expect(newestInFamily(c, "luna")).toBe("gpt-6-luna");
    expect(newestInFamily(catalog([["gpt-6.9-sol"], ["gpt-7-sol"]]), "sol")).toBe("gpt-7-sol");
    expect(newestInFamily(c, "terra")).toBeUndefined();
    expect(newestInFamily("not json", "sol")).toBeUndefined();
    expect(newestInFamily("{}", "sol")).toBeUndefined();
    expect(newestInFamily(catalog([["gpt-6-sol"]]), ".*")).toBeUndefined();
  });

  test("aliases are bare lowercase words; resolution reports a failing catalog", () => {
    expect([isModelFamily("sol"), isModelFamily("gpt-6.1-sol"), isModelFamily("opus"), isModelFamily(null), isModelFamily("Sol")]).toEqual([true, false, true, false, false]);
    expect(resolveCodexFamily("codex", "sol", () => ({ status: 0, stdout: catalog([["gpt-6.1-sol"]]) }))).toEqual({ model: "gpt-6.1-sol" });
    expect(resolveCodexFamily("codex", "terra", () => ({ status: 0, stdout: catalog([["gpt-6.1-sol"]]) })).kind).toBe("model");
  });

  test("a catalog that can't be read is a node problem, not a missing model", () => {
    // An exported Claude token isn't for Codex, not even to list its models.
    const dir = mkdtempSync(join(tmpdir(), "hub-codex-"));
    const bin = join(dir, "codex");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" > "${dir}/seen"\n`, { mode: 0o755 });
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "for-claude-only";
    resolveCodexFamily(bin, "sol");
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    expect(readFileSync(join(dir, "seen"), "utf8")).toBe("");
    const exited = resolveCodexFamily("codex", "sol", () => ({ status: 2, stdout: "" }));
    expect(exited).toMatchObject({ kind: "other" });
    expect(exited.error).toContain("exited 2");
    expect(resolveCodexFamily("codex", "sol", () => ({ status: null, stdout: "" })).error).toContain("killed or timed out");
    const missing = resolveCodexFamily("codex", "sol", () => ({ status: null, stdout: "", error: "spawnSync codex ENOENT" }));
    expect(missing).toMatchObject({ kind: "other" });
    expect(missing.error).toContain("ENOENT");
    for (const stdout of ["not json", "{}", "null", '{"models":{}}']) {
      expect(resolveCodexFamily("codex", "sol", () => ({ status: 0, stdout }))).toMatchObject({ kind: "other" });
    }
    // The real spawn: a binary that isn't there.
    expect(resolveCodexFamily("/nonexistent/codex", "sol")).toMatchObject({ kind: "other" });
  });
});
