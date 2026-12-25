import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode, revokeNode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: {} },
      laptop: { os: "windows", harnesses: {} },
    },
  };
}

function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "hub-server-test-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const clock = { now: Date.now() };
  const server = createServer({
    db,
    config: testConfig(),
    configVersion: "abc123def456",
    distDir,
    port: 0,
    now: () => clock.now,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return { server, db, dir, distDir, clock, baseUrl };
}

async function enroll(
  baseUrl: string,
  code: string,
  opts: Partial<{ os: string; hostname: string; agent_version: string }> = {},
) {
  return fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({
      code,
      os: opts.os ?? "linux",
      hostname: opts.hostname ?? "test-host",
      agent_version: opts.agent_version ?? "0.0.0",
    }),
  });
}

describe("server", () => {
  test("enroll happy path", async () => {
    const { db, baseUrl, server } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search", "ingest"], 10);
    const res = await enroll(baseUrl, code);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { node: string; token: string; scopes: string[] };
    expect(body.node).toBe("atticpc");
    expect(body.token.startsWith("hub_")).toBe(true);
    expect(body.scopes.sort()).toEqual(["ingest", "search"]);
    server.stop(true);
  });

  test("reused code returns 400", async () => {
    const { db, baseUrl, server } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
    const first = await enroll(baseUrl, code);
    expect(first.status).toBe(200);
    const second = await enroll(baseUrl, code);
    expect(second.status).toBe(400);
    expect(await second.json()).toEqual({ error: "invalid_or_expired_code" });
    server.stop(true);
  });

  test("expired code returns 400", async () => {
    const { db, baseUrl, server, clock } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search"], 1, clock.now);
    clock.now += 2 * 60_000; // advance past the 1 minute ttl
    const res = await enroll(baseUrl, code);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_or_expired_code" });
    server.stop(true);
  });

  test("rate limit: 429 after 10 failed attempts within the window", async () => {
    const { baseUrl, server } = startServer();
    for (let i = 0; i < 10; i++) {
      const res = await enroll(baseUrl, "NOPE-NOPE-NOPE");
      expect(res.status).toBe(400);
    }
    const eleventh = await enroll(baseUrl, "NOPE-NOPE-NOPE");
    expect(eleventh.status).toBe(429);
    server.stop(true);
  });

  test("re-enrolling replaces the token; the old one is rejected", async () => {
    const { db, baseUrl, server } = startServer();
    const first = await createEnrollCode(db, "atticpc", ["search"], 10);
    const res1 = await enroll(baseUrl, first.code);
    const { token: token1 } = (await res1.json()) as { token: string };

    const second = createEnrollCode(db, "atticpc", ["search"], 10);
    const res2 = await enroll(baseUrl, second.code);
    const { token: token2 } = (await res2.json()) as { token: string };
    expect(token2).not.toBe(token1);

    const withOld = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token1}` },
    });
    expect(withOld.status).toBe(401);

    const withNew = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(withNew.status).toBe(200);
    server.stop(true);
  });

  test("heartbeat updates last_seen_at and status reports online", async () => {
    const { db, baseUrl, server, clock } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
    const enrolled = await enroll(baseUrl, code);
    const { token } = (await enrolled.json()) as { token: string };

    const hb = await fetch(`${baseUrl}/v1/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ agent_version: "1.2.3", os: "linux", hostname: "h" }),
    });
    expect(hb.status).toBe(200);
    const hbBody = (await hb.json()) as { config_version: string; cancel: unknown[] };
    expect(hbBody.config_version).toBe("abc123def456");
    expect(hbBody.cancel).toEqual([]);

    const status = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const statusBody = (await status.json()) as {
      nodes: { name: string; online: boolean; agent_version: string | null }[];
    };
    const node = statusBody.nodes.find((n) => n.name === "atticpc");
    expect(node?.online).toBe(true);
    expect(node?.agent_version).toBe("1.2.3");

    clock.now += 61_000; // past online_after_seconds: 60
    const status2 = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body2 = (await status2.json()) as { nodes: { name: string; online: boolean }[] };
    expect(body2.nodes.find((n) => n.name === "atticpc")?.online).toBe(false);
    server.stop(true);
  });

  test("revoked node's token returns 401", async () => {
    const { db, baseUrl, server } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
    const enrolled = await enroll(baseUrl, code);
    const { token } = (await enrolled.json()) as { token: string };

    expect(revokeNode(db, "atticpc")).toBe(true);

    const res = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
    server.stop(true);
  });

  test("ip mismatch returns 403", async () => {
    const { db, baseUrl, server } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
    const enrolled = await enroll(baseUrl, code);
    const { token } = (await enrolled.json()) as { token: string };

    // Simulate the node having enrolled from a different (non-loopback) IP.
    db.query("UPDATE nodes SET tailnet_ip = ? WHERE name = ?").run("9.9.9.9", "atticpc");

    const res = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` }, // no X-Forwarded-For -> socket ip 127.0.0.1
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "ip_mismatch" });
    server.stop(true);
  });

  test("status requires the search scope", async () => {
    const { db, baseUrl, server } = startServer();
    const { code } = createEnrollCode(db, "atticpc", ["ingest"], 10);
    const enrolled = await enroll(baseUrl, code);
    const { token } = (await enrolled.json()) as { token: string };

    const res = await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "missing_scope", scope: "search" });
    server.stop(true);
  });

  test("config returns only the caller's node slice", async () => {
    const { db, baseUrl, server } = startServer();
    const atticpcCode = createEnrollCode(db, "atticpc", ["search"], 10);
    const atticpcRes = await enroll(baseUrl, atticpcCode.code);
    const { token } = (await atticpcRes.json()) as { token: string };

    const res = await fetch(`${baseUrl}/v1/config`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { node: { os: string } };
    expect(body.node.os).toBe("linux"); // atticpc's slice, not laptop's
    server.stop(true);
  });

  test("dist: serves a whitelisted file, 404s unknown names and traversal attempts", async () => {
    const { baseUrl, distDir, server } = startServer();
    writeFileSync(join(distDir, "SHA256SUMS"), "deadbeef  hub-linux-x64\n");

    const ok = await fetch(`${baseUrl}/v1/dist/SHA256SUMS`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("deadbeef");

    const unknown = await fetch(`${baseUrl}/v1/dist/not-a-real-artifact`);
    expect(unknown.status).toBe(404);

    const traversal = await fetch(`${baseUrl}/v1/dist/..%2Fsecret`);
    expect(traversal.status).toBe(404);
    server.stop(true);
  });

  test("unknown route returns 404", async () => {
    const { baseUrl, server } = startServer();
    const res = await fetch(`${baseUrl}/v1/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    server.stop(true);
  });

  test("healthz needs no auth", async () => {
    const { baseUrl, server } = startServer();
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    server.stop(true);
  });
});
