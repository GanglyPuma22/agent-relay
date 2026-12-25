import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { acquireLock, releaseLock, runAgent, writeAgentLogLine } from "../src/agent/daemon.ts";
import type { HubConfig } from "../src/config/schema.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "hub-daemon-server-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({
    db,
    config: testConfig(),
    configVersion: "cfgv1",
    distDir,
    port: 0,
  });
  return { server, db, baseUrl: `http://127.0.0.1:${server.port}` };
}

async function enrollToken(db: ReturnType<typeof openDb>, baseUrl: string): Promise<string> {
  const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
  });
  const body = (await res.json()) as { token: string };
  return body.token;
}

describe("agent daemon", () => {
  test("one heartbeat cycle then abort via signal resolves 0 and writes config cache", async () => {
    const { server, db, baseUrl } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-daemon-data-"));
    const controller = new AbortController();

    const run = runAgent({
      signal: controller.signal,
      serverUrl: baseUrl,
      token,
      dataDir,
      intervalMs: 50,
    });

    // let one heartbeat cycle happen, then stop
    await new Promise((r) => setTimeout(r, 120));
    controller.abort();
    const code = await run;

    expect(code).toBe(0);
    expect(existsSync(join(dataDir, "config-cache.json"))).toBe(true);
    const cache = JSON.parse(readFileSync(join(dataDir, "config-cache.json"), "utf8"));
    expect(cache.config_version).toBe("cfgv1");
    server.stop(true);
  }, 10_000);

  test("401 (revoked token) resolves with exit code 77", async () => {
    const { server, db, baseUrl } = startServer();
    const token = await enrollToken(db, baseUrl);
    db.query("UPDATE nodes SET revoked_at = ? WHERE name = 'atticpc'").run(Date.now());
    const dataDir = mkdtempSync(join(tmpdir(), "hub-daemon-data-"));
    const controller = new AbortController();

    const code = await runAgent({
      signal: controller.signal,
      serverUrl: baseUrl,
      token,
      dataDir,
      intervalMs: 50,
    });

    expect(code).toBe(77);
    server.stop(true);
  }, 10_000);

  test("single-instance lock rejects a second instance", async () => {
    const { server, db, baseUrl } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-daemon-data-"));
    const controller1 = new AbortController();

    const run1 = runAgent({
      signal: controller1.signal,
      serverUrl: baseUrl,
      token,
      dataDir,
      intervalMs: 200,
    });
    // give the first instance time to acquire the lock
    await new Promise((r) => setTimeout(r, 30));

    const controller2 = new AbortController();
    const code2 = await runAgent({
      signal: controller2.signal,
      serverUrl: baseUrl,
      token,
      dataDir,
      intervalMs: 200,
    });
    expect(code2).toBe(1);

    controller1.abort();
    expect(await run1).toBe(0);
    server.stop(true);
  }, 10_000);
});

describe("lock helpers", () => {
  test("acquireLock then releaseLock allows re-acquiring", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-lock-test-"));
    const lockPath = join(dir, "agent.lock");
    expect(acquireLock(lockPath)).toBe(true);
    expect(acquireLock(lockPath)).toBe(false); // our own pid is alive -> held
    releaseLock(lockPath);
    expect(acquireLock(lockPath)).toBe(true);
  });

  test.if(process.platform === "linux")("a lock whose pid now belongs to another program is reclaimed", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-lock-test-"));
    const lockPath = join(dir, "agent.lock");
    const other = Bun.spawn(["sleep", "30"]);
    try {
      writeFileSync(lockPath, String(other.pid));
      expect(acquireLock(lockPath)).toBe(true);
      expect(readFileSync(lockPath, "utf8")).toBe(String(process.pid));
    } finally {
      other.kill();
    }
  });

  test("stale lock (dead pid) is reclaimed", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-lock-test-"));
    const lockPath = join(dir, "agent.lock");
    writeFileSync(lockPath, "999999999"); // very unlikely to be a live pid
    expect(acquireLock(lockPath)).toBe(true);
  });
});

describe("writeAgentLogLine", () => {
  test("rotates agent.log to agent.log.1 past 5MB", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-log-test-"));
    const logPath = join(dir, "agent.log");
    writeFileSync(logPath, "x".repeat(6 * 1024 * 1024));
    writeAgentLogLine(dir, "next line");
    expect(existsSync(join(dir, "agent.log.1"))).toBe(true);
    const rotatedSize = statSync(join(dir, "agent.log.1")).size;
    expect(rotatedSize).toBeGreaterThan(5 * 1024 * 1024);
    const newContents = readFileSync(logPath, "utf8");
    expect(newContents).toBe("next line\n");
  });
});
