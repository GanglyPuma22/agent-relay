import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode, listNodes, revokeNode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "hub-admin-test-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({
    db,
    config: testConfig(),
    configVersion: "v1",
    distDir,
    port: 0,
  });
  return { server, db, baseUrl: `http://127.0.0.1:${server.port}` };
}

describe("admin", () => {
  test("createEnrollCode produces a code that enrolls against the running server", async () => {
    const { db, baseUrl, server } = startServer();
    const { code, expiresAt } = createEnrollCode(db, "atticpc", ["search", "dispatch"], 10);
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(expiresAt).toBeGreaterThan(Date.now());

    const res = await fetch(`${baseUrl}/v1/enroll`, {
      method: "POST",
      body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { node: string; scopes: string[] };
    expect(body.node).toBe("atticpc");
    expect(body.scopes.sort()).toEqual(["dispatch", "search"]);
    server.stop(true);
  });

  test("revokeNode marks a node revoked and is idempotent", () => {
    const { db, server } = startServer();
    createEnrollCode(db, "atticpc", ["search"], 10);
    db.query(
      `INSERT INTO nodes (name, os, token_hash, scopes, enrolled_at) VALUES ('atticpc','linux','deadbeef','search',?)`,
    ).run(Date.now());

    expect(revokeNode(db, "atticpc")).toBe(true);
    expect(listNodes(db).find((n) => n.name === "atticpc")?.revoked_at).not.toBeNull();

    // already revoked -> no further change reported
    expect(revokeNode(db, "atticpc")).toBe(false);

    // unknown node -> false
    expect(revokeNode(db, "ghost")).toBe(false);
    server.stop(true);
  });

  test("listNodes returns all enrolled nodes", () => {
    const { db, server } = startServer();
    db.query(
      `INSERT INTO nodes (name, os, token_hash, scopes, enrolled_at) VALUES ('atticpc','linux','h1','search',?), ('laptop','windows','h2','search',?)`,
    ).run(Date.now(), Date.now());
    const names = listNodes(db)
      .map((n) => n.name)
      .sort();
    expect(names).toEqual(["atticpc", "laptop"]);
    server.stop(true);
  });
});

describe("enroll CLI", () => {
  test("keeps the --server URL it enrolled through, accepts a lowercase code", async () => {
    const { db, baseUrl, server } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
    const configDir = mkdtempSync(join(tmpdir(), "hub-enroll-cli-"));
    const saved = process.env.HUB_CONFIG_DIR;
    process.env.HUB_CONFIG_DIR = configDir;
    try {
      const { run } = await import("../src/cli/enroll.ts");
      expect(await run(["--code", code.toLowerCase(), "--server", baseUrl])).toBe(0);
      const { readNodeFile } = await import("../src/shared/nodefile.ts");
      // The advertised services.hub.url differs in real deployments; the node keeps the one that worked.
      expect(readNodeFile()?.server_url).toBe(baseUrl);
    } finally {
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
      server.stop(true);
    }
  });
});
