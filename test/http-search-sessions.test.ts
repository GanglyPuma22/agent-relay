import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { IngestBatchRequest, SearchResponse, SessionShowResponse } from "../src/shared/api.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

function startServer(retrieve?: Parameters<typeof createServer>[0]["retrieve"]) {
  const dir = mkdtempSync(join(tmpdir(), "hub-http-search-test-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir, port: 0, retrieve });
  return { server, baseUrl: `http://127.0.0.1:${server.port}`, db };
}

async function enrollToken(baseUrl: string, db: ReturnType<typeof openDb>, scopes: string[]): Promise<string> {
  const { code } = createEnrollCode(db, "atticpc", scopes as never, 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
  });
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function ingest(baseUrl: string, token: string, batch: IngestBatchRequest): Promise<void> {
  const res = await fetch(`${baseUrl}/v1/ingest`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(batch),
  });
  expect(res.status).toBe(200);
}

function sampleBatch(): IngestBatchRequest {
  return {
    harness: "claude",
    sessions: [{ native_id: "s1", kind: "main", cwd: "/home/demo/project", started_at: 1000, last_event_at: 6000 }],
    events: [
      { session_native_id: "s1", seq: 1, ts: 1000, role: "user", text: "please fix the widget loader bug", orig_len: 33, raw_pos: 1 },
      { session_native_id: "s1", seq: 2, ts: 2000, role: "assistant", text: "sure, looking at the widget loader now", orig_len: 39, raw_pos: 2 },
      { session_native_id: "s1", seq: 3, ts: 3000, role: "tool_call", text: '{"cmd":"grep widget"}', orig_len: 22, raw_pos: 3 },
      { session_native_id: "s1", seq: 4, ts: 4000, role: "tool_result", text: "found it in loader.ts", orig_len: 22, raw_pos: 4 },
      { session_native_id: "s1", seq: 5, ts: 5000, role: "assistant", text: "fixed the widget loader bug", orig_len: 28, raw_pos: 5 },
    ],
    source_health: { state: "ok" },
  };
}

describe("POST /v1/search", () => {
  test("requires the search scope", async () => {
    const { baseUrl, db } = startServer();
    const ingestToken = await enrollToken(baseUrl, db, ["ingest"]);
    await ingest(baseUrl, ingestToken, sampleBatch());
    const res = await fetch(`${baseUrl}/v1/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${ingestToken}` },
      body: JSON.stringify({ q: "widget loader" }),
    });
    expect(res.status).toBe(403);
  });

  test("finds an ingested session and groups its hits", async () => {
    const { baseUrl, db } = startServer();
    // One node can only hold one active token (re-enrolling overwrites the
    // previous token_hash), so a test needing both capabilities enrolls
    // once with both scopes rather than enrolling twice for the same node.
    const token = await enrollToken(baseUrl, db, ["ingest", "search"]);
    await ingest(baseUrl, token, sampleBatch());

    const res = await fetch(`${baseUrl}/v1/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ q: "widget loader" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SearchResponse;
    expect(body.results.length).toBe(1);
    expect(body.results[0]!.session_id).toBe("atticpc:claude:s1");
    expect(body.results[0]!.hits.length).toBeGreaterThan(0);
    expect(body.results[0]!.hits.length).toBeLessThanOrEqual(3);
  });

  test("rejects a request with no q", async () => {
    const { baseUrl, db } = startServer();
    const searchToken = await enrollToken(baseUrl, db, ["search"]);
    const res = await fetch(`${baseUrl}/v1/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${searchToken}` },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  test("passes min_score on, and refuses a bad one without searching", async () => {
    const searched: (number | undefined)[] = [];
    const { baseUrl, db } = startServer(async (req) => (searched.push(req.min_score), { results: [] }));
    const token = await enrollToken(baseUrl, db, ["search"]);
    const post = (min_score: unknown) =>
      fetch(`${baseUrl}/v1/search`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ q: "widget loader", min_score }),
      });
    for (const ok of [undefined, null, 0, 0.35, 1]) expect((await post(ok)).status).toBe(200);
    expect(searched).toEqual([undefined, undefined, 0, 0.35, 1]);
    for (const bad of ["0.5", "", true, false, -0.1, 1.1, [], {}]) {
      const res = await post(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_min_score" });
    }
    expect(searched.length).toBe(5);
  });
});

describe("GET /v1/sessions/:id", () => {
  test("returns session metadata and a context window of events around a seq", async () => {
    const { baseUrl, db } = startServer();
    const token = await enrollToken(baseUrl, db, ["ingest", "search"]);
    await ingest(baseUrl, token, sampleBatch());

    const res = await fetch(
      `${baseUrl}/v1/sessions/${encodeURIComponent("atticpc:claude:s1")}?around=3&context=1`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionShowResponse;
    expect(body.session.id).toBe("atticpc:claude:s1");
    expect(body.session.native_id).toBe("s1");
    expect(body.session.cwd).toBe("/home/demo/project");
    // around=3, context=1 -> seqs 2,3,4
    expect(body.events.map((e) => e.seq)).toEqual([2, 3, 4]);
  });

  test("with no around, returns the first 2*context+1 events", async () => {
    const { baseUrl, db } = startServer();
    const token = await enrollToken(baseUrl, db, ["ingest", "search"]);
    await ingest(baseUrl, token, sampleBatch());

    const res = await fetch(`${baseUrl}/v1/sessions/${encodeURIComponent("atticpc:claude:s1")}?context=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionShowResponse;
    expect(body.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  test("unknown session id -> 404", async () => {
    const { baseUrl, db } = startServer();
    const searchToken = await enrollToken(baseUrl, db, ["search"]);
    const res = await fetch(`${baseUrl}/v1/sessions/${encodeURIComponent("atticpc:claude:nope")}`, {
      headers: { authorization: `Bearer ${searchToken}` },
    });
    expect(res.status).toBe(404);
  });

  test("missing scope -> 403", async () => {
    const { baseUrl, db } = startServer();
    const ingestToken = await enrollToken(baseUrl, db, ["ingest"]);
    await ingest(baseUrl, ingestToken, sampleBatch());
    const res = await fetch(`${baseUrl}/v1/sessions/${encodeURIComponent("atticpc:claude:s1")}`, {
      headers: { authorization: `Bearer ${ingestToken}` },
    });
    expect(res.status).toBe(403);
  });

  test("invalid around/context -> 400", async () => {
    const { baseUrl, db } = startServer();
    const searchToken = await enrollToken(baseUrl, db, ["search"]);
    const res = await fetch(`${baseUrl}/v1/sessions/${encodeURIComponent("atticpc:claude:s1")}?around=nope`, {
      headers: { authorization: `Bearer ${searchToken}` },
    });
    expect(res.status).toBe(400);
  });
});
