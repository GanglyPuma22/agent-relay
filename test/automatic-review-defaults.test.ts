import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema } from "../src/config/schema.ts";
import { buildInvocation } from "../src/agent/exec/harness.ts";
import { preparePreflight } from "../src/agent/exec/preflight.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { poolFor, setQuota } from "../src/server/quota.ts";
import { claimRun, createRun, finishRun, getRun, parseAccess, replyRun, startRun } from "../src/server/runs.ts";

const now = Date.parse("2026-11-11T12:00:00Z");
const config = hubConfigSchema.parse({
  version: 1,
  services: { hub: { url: "http://localhost:7440", listen: "127.0.0.1:7440" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: {
    linux: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} }, codex_ask: true },
    windows: { os: "windows", harnesses: { claude: {}, codex: {}, antigravity: {} }, codex_ask: true },
    macos: { os: "darwin", harnesses: { claude: {}, codex: {} }, codex_ask: true },
  },
  targets: Object.fromEntries(["linux:claude", "linux:codex", "linux:openclaw", "windows:claude", "windows:codex", "windows:antigravity", "macos:claude", "macos:codex"].map(to => [to, {}])),
  rules: { dispatch_matrix: { linux: ["*"] }, max_runs_per_hour: 100 },
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hub-auto-defaults-"));
  const db = openDb(join(root, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  return { root, db };
}

describe("automatic permission review defaults", () => {
  test("omitted edit mode is auto on every Claude/Codex node, including nodes without a codex_auto setting", () => {
    const { db } = fixture();
    for (const node of ["linux", "windows", "macos"]) {
      for (const harness of ["claude", "codex"]) {
        const run = createRun(db, config, "linux", { to: `${node}:${harness}`, prompt: "edit a file" }, now);
        expect(run.profile).toBe("edit");
        expect(run.access!.mode).toBe("auto");
        expect(claimRun(db, config, node, now)!.access!.mode).toBe("auto");
      }
    }
  });

  test("explicit read, research, allowlist and ask retain their meaning; OpenClaw gets no Hub access policy", () => {
    for (const harness of ["claude", "codex"]) {
      expect(parseAccess(config, `linux:${harness}`, "read", null, {})!.mode).toBe("allowlist");
      expect(parseAccess(config, `linux:${harness}`, "edit", null, { mode: "allowlist" })!.mode).toBe("allowlist");
      expect(parseAccess(config, `linux:${harness}`, "edit", null, { mode: "ask" })!.mode).toBe("ask");
    }
    expect(parseAccess(config, "linux:claude", "research", null, {})!.mode).toBe("allowlist");
    expect(parseAccess(config, "windows:antigravity", "edit", null, {})!.mode).toBe("allowlist");
    expect(parseAccess(config, "linux:openclaw", "edit", null, {})).toBeNull();
  });

  test("an explicit node opt-out rejects default or explicit Codex auto without falling back to a weaker mode", () => {
    const off = { ...config, nodes: { ...config.nodes, linux: { ...config.nodes.linux!, codex_auto: false } } };
    expect(() => parseAccess(off, "linux:codex", "edit", null, {})).toThrow("codex_auto");
    expect(() => parseAccess(off, "linux:codex", "edit", null, { mode: "auto" })).toThrow("codex_auto");
    expect(parseAccess(off, "linux:codex", "read", null, {})!.mode).toBe("allowlist");
    expect(parseAccess(off, "linux:codex", "edit", null, { mode: "ask" })!.mode).toBe("ask");
    expect(parseAccess(off, "linux:codex", "edit", null, { mode: "allowlist" })!.mode).toBe("allowlist");
  });

  test("default jobs reach each real harness reviewer, on new and resumed turns, never bypass/full-access", () => {
    for (const harness of ["claude", "codex"] as const) {
      const { db, root } = fixture();
      const run = createRun(db, config, "linux", { to: `linux:${harness}`, prompt: "edit a file" }, now);
      const job = claimRun(db, config, "linux", now)!;
      const prepared = preparePreflight(job, { workRoot: join(root, "work"), harnessBin: "/bin/true", onPath: () => false, os: "linux" });
      expect(prepared.preflight.ok).toBe(true);
      const spoolDir = join(root, "spool");
      mkdirSync(spoolDir);
      const ref = "11111111-1111-4111-8111-111111111111";
      for (const resume of [null, { native_id: ref, workdir_id: job.id }]) {
        const invocation = buildInvocation({ ...job, resume }, { bin: harness, cwd: prepared.preflight.cwd!, spoolDir, sessionId: ref, plan: prepared.plan });
        expect(invocation.argv.join(" ")).not.toMatch(/bypassPermissions|danger-full-access|dangerously-bypass/);
        if (harness === "claude") {
          const flag = invocation.argv.indexOf("--permission-mode");
          expect(invocation.argv[flag + 1]).toBe("auto");
        } else {
          expect(invocation.argv).toContain('approval_policy="on-request"');
          expect(invocation.argv).toContain('approvals_reviewer="auto_review"');
          expect(invocation.argv).toContain("--ignore-rules");
          expect(invocation.argv).not.toContain('approval_policy="never"');
        }
      }
      startRun(db, config, "linux", run.id, { session_native_id: ref }, now);
      finishRun(db, config, "linux", run.id, { state: "succeeded", session_native_id: ref }, now);
      expect(replyRun(db, config, "linux", run.id, { prompt: "next edit" }, now).access!.mode).toBe("auto");
    }
  });

  test("replies keep an existing explicit ask or allowlist choice", () => {
    for (const mode of ["ask", "allowlist"] as const) {
      const { db } = fixture();
      const run = createRun(db, config, "linux", { to: "linux:claude", prompt: "edit a file", mode }, now);
      claimRun(db, config, "linux", now);
      const ref = "11111111-1111-4111-8111-111111111111";
      startRun(db, config, "linux", run.id, { session_native_id: ref }, now);
      finishRun(db, config, "linux", run.id, { state: "succeeded", session_native_id: ref }, now);
      expect(replyRun(db, config, "linux", run.id, { prompt: "next edit" }, now).access!.mode).toBe(mode);
    }
  });

  test("default auto keeps quota fallback, skips targets without an enabled reviewer, but explicit auto stays pinned", () => {
    const cfg = hubConfigSchema.parse({
      ...config,
      nodes: { ...config.nodes, windows: { ...config.nodes.windows!, codex_auto: false } },
      targets: {
        ...config.targets,
        "linux:codex": { fallback: ["windows:codex", "windows:antigravity", "macos:claude"] },
        "windows:codex": { pool: "windows-codex" },
        "linux:openclaw": { fallback: ["windows:codex", "windows:antigravity", "macos:claude"] },
      },
    });
    for (const [source, explicit] of [["codex", false], ["codex", true], ["openclaw", false]] as const) {
      for (const afterFailure of [false, true]) {
        const { db } = fixture();
        for (const node of ["linux", "windows", "macos"]) {
          db.query("INSERT INTO nodes (name, os, hostname, token_hash, scopes, enrolled_at, last_seen_at) VALUES (?, 'linux', 'test', ?, 'claim', ?, ?)")
            .run(node, `hash-${node}`, now, now);
        }
        if (!afterFailure) setQuota(db, poolFor(cfg, `linux:${source}`, null), { state: "limited" }, "test", now);
        let run = createRun(db, cfg, "linux", { to: `linux:${source}`, prompt: "edit", ...(explicit ? { mode: "auto" } : {}) }, now);
        if (afterFailure) {
          claimRun(db, cfg, "linux", now);
          startRun(db, cfg, "linux", run.id, {}, now);
          const failed = finishRun(db, cfg, "linux", run.id, { state: "failed", error_kind: "rate_limit" }, now);
          if (explicit) {
            expect(failed.rerouted_to).toBeNull();
            continue;
          }
          expect(failed.rerouted_to).toBeString();
          run = getRun(db, cfg, failed.rerouted_to!, now)!;
        }
        expect(run.target_node).toBe(explicit ? "linux" : "macos");
        expect(run.harness).toBe(explicit ? "codex" : "claude");
        expect(run.access!.mode).toBe("auto");
        expect((db.query("SELECT no_fallback FROM runs WHERE id = ?").get(run.id) as { no_fallback: number }).no_fallback).toBe(explicit ? 1 : 0);
      }
    }
  });


  test("OpenClaw read runs can still fall back to read-only harness access", () => {
    const { db } = fixture();
    const cfg = hubConfigSchema.parse({ ...config, targets: { ...config.targets, "linux:openclaw": { fallback: ["macos:codex"] } } });
    db.query("INSERT INTO nodes (name, os, hostname, token_hash, scopes, enrolled_at, last_seen_at) VALUES ('macos', 'darwin', 'test', 'hash-macos', 'claim', ?, ?)").run(now, now);
    setQuota(db, poolFor(cfg, "linux:openclaw", null), { state: "limited" }, "test", now);
    const run = createRun(db, cfg, "linux", { to: "linux:openclaw", profile: "read", prompt: "read evidence" }, now);
    expect(run.target_node).toBe("macos");
    expect(run.profile).toBe("read");
    expect(run.access!.mode).toBe("allowlist");
  });

});
