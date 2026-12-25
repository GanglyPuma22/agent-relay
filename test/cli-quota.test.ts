import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { run as delegateRun } from "../src/cli/delegate.ts";
import { parseSpan, run as quotaRun } from "../src/cli/quota.ts";
import { run as targetsRun } from "../src/cli/targets.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { RunDetail } from "../src/shared/api.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

function testConfig(): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } } },
    targets: {
      "atticpc:claude": { default_model: "sonnet", models: ["haiku", "sonnet"], fallback: ["atticpc:openclaw:opencode-go/deepseek-v4-flash"] },
      "atticpc:codex": { max_profile: "read", note: "read-only here" },
      "atticpc:openclaw": {},
    },
    rules: { dispatch_matrix: { atticpc: ["*"] } },
  });
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "hub-cli-quota-"));
  mkdirSync(join(dir, "dist"));
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const { code } = createEnrollCode(db, "atticpc", ["search", "dispatch", "claim"], 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
  const { token } = (await res.json()) as { token: string };
  // A heartbeat makes the node online, which fallbacks require.
  await fetch(`${baseUrl}/v1/heartbeat`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ agent_version: "t", os: "linux", hostname: "h" }),
  });
  const saved = process.env.HUB_CONFIG_DIR;
  process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-cli-quota-config-"));
  writeNodeFile({ server_url: baseUrl, node: "atticpc", token });
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    call,
    restore: () => {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    },
  };
}

const ACCESS_LOG = /^(GET|POST)\s+\S+\s+\d+\s+\S+\s+\d+ms$/;

async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => {
    const line = a.map(String).join(" ");
    if (!ACCESS_LOG.test(line)) out.push(line);
  };
  console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
  try {
    const code = await fn();
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

test("parseSpan", () => {
  expect(parseSpan("30m")).toBe(30 * 60_000);
  expect(parseSpan("2h")).toBe(2 * 3_600_000);
  expect(parseSpan("1d")).toBe(86_400_000);
  for (const bad of ["0h", "2", "h", "1.5h", "-1h", "2w"]) expect(parseSpan(bad)).toBeUndefined();
});

describe("hub quota / hub targets", () => {
  test("set, list, clear", async () => {
    const { restore } = await setup();
    try {
      let r = await capture(() => quotaRun(["set", "claude", "--for", "2h", "--reason", "saving it"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("claude");
      expect(r.stdout).toContain("limited until");
      expect(r.stdout).toContain("(saving it)");
      expect(r.stdout).toContain("targets: atticpc:claude");

      r = await capture(() => quotaRun([]));
      expect(r.code).toBe(0);
      expect(r.stdout.split("\n").filter((l) => /^\S/.test(l) && !l.startsWith("(")).map((l) => l.split(/\s+/)[0])).toEqual([
        "claude",
        "codex",
        "openclaw",
      ]);

      r = await capture(() => targetsRun([]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("atticpc:claude     online");
      expect(r.stdout).toContain("model:    sonnet (allowed: haiku, sonnet)");
      expect(r.stdout).toContain("pool claude limited until");
      expect(r.stdout).toContain("fallback: atticpc:openclaw:opencode-go/deepseek-v4-flash");
      expect(r.stdout).toContain("profile:  up to read · 60 min · pool codex");
      expect(r.stdout).toContain("note:     read-only here");

      r = await capture(() => quotaRun(["clear", "claude"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^claude\s+ok/);

      expect((await capture(() => quotaRun(["set", "claude", "--for", "soon"]))).code).toBe(2);
      expect((await capture(() => quotaRun(["set", "claude", "--for", "1h", "--until", "2030-01-01"]))).code).toBe(2);
      expect((await capture(() => quotaRun(["bump", "claude"]))).code).toBe(2);
      expect((await capture(() => targetsRun(["--bogus"]))).code).toBe(2);
    } finally {
      restore();
    }
  });

  test("hub d on a limited pool goes to the fallback and says so; --no-fallback stays", async () => {
    const { restore } = await setup();
    try {
      await capture(() => quotaRun(["set", "claude", "--for", "1h"]));
      let r = await capture(() => delegateRun(["--to", "atticpc:claude", "hello", "--json"]));
      expect(r.code).toBe(0);
      const run = JSON.parse(r.stdout) as RunDetail;
      expect([run.harness, run.model]).toEqual(["openclaw", "opencode-go/deepseek-v4-flash"]);
      expect(run.route_note).toContain("sent to atticpc:openclaw instead");

      r = await capture(() => delegateRun(["--to", "atticpc:claude", "hello", "--no-fallback"]));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("→ atticpc:claude");
      expect(r.stderr).toContain("note: claude is rate-limited");
      expect(r.stderr).toContain("(--no-fallback)");
    } finally {
      restore();
    }
  });

  test("hub d --wait follows a run that hit its rate limit to the run that replaced it", async () => {
    const { call, restore } = await setup();
    try {
      const waiting = capture(() => delegateRun(["--to", "atticpc:claude", "do the thing", "--wait"]));
      // Play the node: the claude run fails on the limit, its replacement succeeds.
      const node = async (finish: Record<string, unknown>) => {
        const { job } = (await (await call("GET", "/v1/jobs/claim?wait=5")).json()) as { job: { id: string; harness: string } | null };
        if (!job) throw new Error("nothing claimed");
        await call("POST", `/v1/runs/${job.id}/start`, {});
        await call("POST", `/v1/runs/${job.id}/finish`, finish);
        return job;
      };
      const first = await node({ state: "failed", error: "usage limit reached", error_kind: "rate_limit" });
      expect(first.harness).toBe("claude");
      const second = await node({ state: "succeeded", final_text: "DONE BY DEEPSEEK" });
      expect(second.harness).toBe("openclaw");
      const r = await waiting;
      expect(r.code).toBe(0);
      expect(r.stderr).toContain(`${first.id} hit its rate limit; following its re-queued run ${second.id}`);
      expect(r.stdout).toContain(`run ${second.id} · succeeded`);
      expect(r.stdout).toContain(`replaces:  ${first.id}`);
      expect(r.stdout).toContain("DONE BY DEEPSEEK");
    } finally {
      restore();
    }
  });
});
