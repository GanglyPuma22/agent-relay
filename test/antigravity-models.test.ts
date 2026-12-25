import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityErrorHint, antigravityModelId, antigravityPlan } from "../src/config/antigravity-models.ts";
import { antigravityInvocation } from "../src/agent/exec/antigravity.ts";
import { antigravityParser } from "../src/agent/exec/parsers.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { claimRun, createRun, finishRun, startRun } from "../src/server/runs.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { JobSpec } from "../src/shared/api.ts";

const cfg = (target: Record<string, unknown> = {}) =>
  hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://localhost:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { laptop: { os: "windows", harnesses: { antigravity: {} } } },
    rules: { dispatch_matrix: { laptop: ["*"] } },
    targets: { "laptop:antigravity": target },
  });

function place(config: ReturnType<typeof cfg>, body: Record<string, unknown>) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-agy-models-")), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  try {
    return createRun(db, config, "laptop", { to: "laptop:antigravity", prompt: "hi", ...body }, 1000);
  } finally {
    db.close();
  }
}

describe("Antigravity models and effort", () => {
  test("short names become agy ids", () => {
    expect(antigravityModelId("neon")).toBe("gemini-4-neon");
    expect(antigravityModelId("Carbon")).toBe("gemini-4-carbon");
    expect(antigravityModelId("gemini-4-neon-high")).toBe("gemini-4-neon-high");
  });
  test("a config that still names the retired Argon runs on Neon and says so", () => {
    expect(antigravityModelId("gemini-4-argon")).toBe("gemini-4-neon");
    expect(antigravityModelId("gemini-4-argon-high")).toBe("gemini-4-neon-high");
    const r = place(cfg({ default_model: "gemini-4-argon" }), {});
    expect(r).toMatchObject({ model: "gemini-4-neon", effort: "high" });
    expect(r.model_note).toContain("no longer offered");
    const tiered = place(cfg({ tiers: { top: ["gemini-4-argon"] } }), {});
    expect(tiered.model).toBe("gemini-4-neon");
  });
  test("each model gets an effort it accepts (agy 1.5.24 table)", () => {
    expect(antigravityPlan("neon", "high")).toMatchObject({ model: "gemini-4-neon", effort: "high" });
    expect(antigravityPlan("gemini-4-neon", "xhigh").effort).toBe("xhigh");
    expect(antigravityPlan("gemini-4-neon", "max")).toMatchObject({ effort: "xhigh" });
    expect(antigravityPlan("gemini-4-carbon", "xhigh")).toMatchObject({ effort: "high" });
    expect(antigravityPlan("gemini-4-carbon", "xhigh").note).toContain('no "xhigh"');
    expect(antigravityPlan("claude-opus-5-5", "max").effort).toBe("high");
  });
  test("ids that fix or lack an effort send none", () => {
    expect(antigravityPlan("gemini-4-neon-high", "high").effort).toBeUndefined();
    expect(antigravityPlan("gemini-4-neon-high", "low").note).toContain("always high");
    expect(antigravityPlan("gemini-pro-orchestrator-neon", "high")).toMatchObject({ effort: undefined, note: expect.stringContaining("takes none") });
    expect(antigravityPlan("gemini-4-neon", undefined).effort).toBeUndefined();
  });
  test("a model hub does not know keeps the effort asked for", () => {
    expect(antigravityPlan("some-future-model", "max")).toEqual({ model: "some-future-model", effort: "max", note: undefined });
    expect(antigravityPlan(undefined, "high").effort).toBe("high");
  });

  test("hub d --model neon runs gemini-4-neon at the default effort", () => {
    const r = place(cfg(), { model: "neon" });
    expect(r.model).toBe("gemini-4-neon");
    expect(r.effort).toBe("high");
  });
  test("carbon with an explicit xhigh is lowered and says so; neon takes xhigh", () => {
    const carbon = place(cfg(), { model: "carbon", effort: "xhigh" });
    expect(carbon).toMatchObject({ model: "gemini-4-carbon", effort: "high" });
    expect(carbon.model_note).toContain('gemini-4-carbon has no "xhigh"');
    expect(place(cfg(), { model: "neon", effort: "xhigh" }).effort).toBe("xhigh");
  });
  test("a default effort never reaches a model that takes none, and no model means no default effort", () => {
    expect(place(cfg(), { model: "gemini-4-neon-high" }).effort).toBeNull();
    expect(place(cfg(), { model: "gemini-pro-orchestrator" }).effort).toBeNull();
    expect(place(cfg(), {}).effort).toBeNull();
    expect(place(cfg({ default_model: "gemini-4-carbon", default_effort: "xhigh" }), {}).effort).toBe("high");
  });
  test("a model allowlist matches either the short or the full name", () => {
    expect(place(cfg({ models: ["neon"] }), { model: "neon" }).model).toBe("gemini-4-neon");
    expect(place(cfg({ models: ["gemini-4-neon"] }), { model: "neon" }).model).toBe("gemini-4-neon");
    expect(() => place(cfg({ models: ["gemini-4-neon"] }), { model: "carbon" })).toThrow();
  });

  test("short-name allowlists and tiers keep working at claim time and for tier failover", () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-agy-claim-")), "hub.sqlite"));
    migrate(db, MIGRATIONS);
    try {
      const c = cfg({ models: ["neon", "carbon"], tiers: { top: ["neon", "carbon"] } });
      const run = createRun(db, c, "laptop", { to: "laptop:antigravity", prompt: "hi", tier: "top" }, 1000);
      expect(run.model).toBe("gemini-4-neon");
      const claimed = claimRun(db, c, "laptop", 1001);
      expect(claimed?.id).toBe(run.id);
      startRun(db, c, "laptop", run.id, {}, 1002);
      finishRun(db, c, "laptop", run.id, { state: "failed", error: "model gemini-4-neon is not available", error_kind: "model" }, 1003);
      const rerun = db.query("SELECT model FROM runs WHERE id != ? ORDER BY created_at DESC LIMIT 1").get(run.id) as { model: string } | null;
      expect(rerun?.model).toBe("gemini-4-carbon");
    } finally {
      db.close();
    }
  });
  test("an older server's job is repaired on the node before agy sees it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-agy-argv-"));
    const job = { id: "r1", requester: "laptop", harness: "antigravity", model: "neon", effort: "max", profile: "read", title: "t", prompt: "p", timeout_seconds: 60, repo: null, repo_path: null, repo_policy: null, created_at: 0 } as JobSpec;
    const { argv } = antigravityInvocation(job, {
      bin: "agy",
      cwd: dir,
      spoolDir: join(dir, "runs", "r1"),
      plan: { antigravity: { reads: [], readonly: [], protected: [], commands: [] } } as never,
      instructions: "x",
      env: {},
    });
    expect(argv.slice(argv.indexOf("--model"), argv.indexOf("--model") + 4)).toEqual(["--model", "gemini-4-neon", "--effort", "xhigh"]);
  });

  test("agy's misleading effort error gets a hint that names the real problem", () => {
    const err = 'invalid model selection (--model "neon" --effort "high"): --effort is not supported for model "neon"';
    expect(antigravityErrorHint(err)).toContain("agy models");
    const p = antigravityParser();
    p.push(JSON.stringify({ event: "result", result: { status: "ERROR", error: err } }));
    expect(p.observe()).toMatchObject({ ok: false, errorKind: "model", error: expect.stringContaining("agy models") });
    expect(antigravityErrorHint("quota exceeded")).toBeUndefined();
  });
});
