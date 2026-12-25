import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { run as statusCliRun } from "../src/cli/status.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    const code = await fn();
    return { code, stdout: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

describe("hub status: SOURCES table", () => {
  test("lists ingested harness sources alongside nodes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-cli-status-server-"));
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    const db = openDb(join(dir, "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir, port: 0 });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const { code } = createEnrollCode(db, "atticpc", ["ingest", "search"] as never, 10);
    const enrollRes = await fetch(`${baseUrl}/v1/enroll`, {
      method: "POST",
      body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
    });
    const { token } = (await enrollRes.json()) as { token: string };

    const batch: IngestBatchRequest = {
      harness: "claude",
      sessions: [{ native_id: "s1", kind: "main", started_at: 1000, last_event_at: 1000 }],
      events: [
        { session_native_id: "s1", seq: 1, ts: 1000, role: "user", text: "hello", orig_len: 5, raw_pos: 1 },
      ],
      source_health: { state: "ok" },
    };
    await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(batch),
    });

    const configDir = mkdtempSync(join(tmpdir(), "hub-cli-status-config-"));
    const saved = process.env.HUB_CONFIG_DIR;
    process.env.HUB_CONFIG_DIR = configDir;
    writeNodeFile({ server_url: baseUrl, node: "atticpc", token });

    try {
      const { code: exitCode, stdout } = await capture(() => statusCliRun([]));
      expect(exitCode).toBe(0);
      expect(stdout).toContain("SOURCES");
      expect(stdout).toContain("claude");
      expect(stdout).toContain("atticpc");
      // events_count should reflect the one accepted event.
      expect(stdout).toMatch(/claude\s+ok\s+.*\s+1\s/);
    } finally {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });
});
