import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { createIngestStorageLook, ingestBatch, validateIngestBody, type IngestStorageProblem } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { uploadsWatch } from "../src/server/watch.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

function startServer(checkIngestStorage?: () => IngestStorageProblem | undefined, onIngest?: (problem: unknown) => void) {
  const dir = mkdtempSync(join(tmpdir(), "hub-ingest-test-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const config = testConfig();
  config.auth.status_read_nodes = ["atticpc"];
  const server = createServer({ db, config, configVersion: "v1", distDir, port: 0, checkIngestStorage, onIngest });
  return { server, db, baseUrl: `http://127.0.0.1:${server.port}` };
}

async function enrollToken(db: ReturnType<typeof openDb>, baseUrl: string, scopes = ["ingest"]): Promise<string> {
  const { code } = createEnrollCode(db, "atticpc", scopes as never, 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
  });
  const body = (await res.json()) as { token: string };
  return body.token;
}

function sampleBatch(overrides: Partial<IngestBatchRequest> = {}): IngestBatchRequest {
  return {
    harness: "claude",
    sessions: [
      { native_id: "s1", kind: "main", cwd: "/home/demo/project", started_at: 1000, last_event_at: 2000 },
    ],
    events: [
      { session_native_id: "s1", seq: 0, ts: 1000, role: "user", text: "refactor the widget loader", orig_len: 27, raw_pos: 0 },
      { session_native_id: "s1", seq: 8, ts: 1500, role: "assistant", text: "sure, looking now", orig_len: 17, raw_pos: 8 },
    ],
    source_health: { state: "ok" },
    ...overrides,
  };
}

describe("validateIngestBody", () => {
  test("accepts a well-formed batch", () => {
    const result = validateIngestBody(sampleBatch());
    expect(result.ok).toBe(true);
  });

  test("rejects an unknown harness", () => {
    const result = validateIngestBody(sampleBatch({ harness: "bogus" as never }));
    expect(result.ok).toBe(false);
  });

  // One bad record must not stall the harness: the agent resends an identical
  // batch until it gets a 200, so bad records are dropped and counted instead.
  test("drops a session with a bad kind, keeps the rest of the batch", () => {
    const batch = sampleBatch();
    const good = batch.sessions.length - 1;
    batch.sessions[0] = { ...batch.sessions[0]!, kind: "bogus" as never };
    const result = validateIngestBody(batch);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.batch.sessions.length).toBe(good);
      expect(result.batch.events.length).toBe(batch.events.length);
      expect(result.rejected).toBe(1);
    }
  });

  test("drops events with a bad role or a non-finite ts, keeps the rest", () => {
    const batch = sampleBatch();
    batch.events[0] = { ...batch.events[0]!, role: "bogus" as never };
    batch.events.push({ ...batch.events[0]!, role: "user", ts: null as never, seq: 999 });
    const result = validateIngestBody(batch);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.batch.events.length).toBe(batch.events.length - 2);
      expect(result.rejected).toBe(2);
    }
  });

  test("still refuses a batch whose envelope is malformed", () => {
    expect(validateIngestBody({ harness: "claude", sessions: "nope", events: [] }).ok).toBe(false);
    expect(validateIngestBody({ harness: "bogus", sessions: [], events: [] }).ok).toBe(false);
  });

  test("ignores a body-supplied node field entirely (node comes from the token)", () => {
    const result = validateIngestBody({ ...sampleBatch(), node: "someone-elses-node" });
    expect(result.ok).toBe(true);
    if (result.ok) expect((result.batch as unknown as Record<string, unknown>).node).toBeUndefined();
  });
});

describe("ingestBatch", () => {
  test("upserts sessions and inserts events, keeping earliest started_at / latest last_event_at", () => {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS);
    ingestBatch(db, "atticpc", sampleBatch(), 5000);
    ingestBatch(
      db,
      "atticpc",
      sampleBatch({
        sessions: [{ native_id: "s1", kind: "main", started_at: 500, last_event_at: 9000 }],
        events: [],
      }),
      6000,
    );
    const session = db.query("SELECT * FROM sessions WHERE id = ?").get("atticpc:claude:s1") as {
      started_at: number;
      last_event_at: number;
    };
    expect(session.started_at).toBe(500);
    expect(session.last_event_at).toBe(9000);
  });

  test("a duplicate event (same session_id, seq) is a no-op via ON CONFLICT DO NOTHING", () => {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS);
    const first = ingestBatch(db, "atticpc", sampleBatch(), 1000);
    expect(first.accepted).toBe(2);
    expect(first.duplicates).toBe(0);
    const second = ingestBatch(db, "atticpc", sampleBatch(), 2000);
    expect(second.accepted).toBe(0);
    expect(second.duplicates).toBe(2);
    const count = db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number };
    expect(count.n).toBe(2);
  });

  test("updates the sources row (state, last_error, running events_count)", () => {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS);
    ingestBatch(db, "atticpc", sampleBatch(), 1000);
    ingestBatch(
      db,
      "atticpc",
      sampleBatch({
        sessions: [],
        events: [
          {
            session_native_id: "s1",
            seq: 99,
            ts: 3000,
            role: "user",
            text: "more",
            orig_len: 4,
            raw_pos: 99,
          },
        ],
        source_health: { state: "degraded", last_error: "unit X frozen" },
      }),
      2000,
    );
    const source = db.query("SELECT * FROM sources WHERE node = ? AND harness = ?").get(
      "atticpc",
      "claude",
    ) as { state: string; last_error: string; events_count: number; last_ingest_at: number };
    expect(source.state).toBe("degraded");
    expect(source.last_error).toBe("unit X frozen");
    expect(source.events_count).toBe(3);
    expect(source.last_ingest_at).toBe(2000);
  });
});

describe("POST /v1/ingest (HTTP)", () => {
  test("backing volume pause and recovery are visible in the status API", async () => {
    let free = 9;
    let hangs = false;
    const { space } = uploadsWatch(createIngestStorageLook("/data", {...testConfig().services.hub, ingest_host_volume:"/host"},
      async path => (hangs ? new Promise(() => {}) : (path === "/host" ? free : 90) * 1024 ** 3)));
    let now = Date.now();
    const { db, baseUrl, server } = startServer(() => space(now));
    try {
      const headers = { authorization: "Bearer " + await enrollToken(db, baseUrl) };
      const post = () => fetch(baseUrl + "/v1/ingest", {method:"POST", headers, body:JSON.stringify(sampleBatch())});
      const read = async () => (await (await fetch(baseUrl+"/v1/machine-status", {headers})).json()) as {last_ingest:{state:string}|null};
      expect((await read()).last_ingest).toBeNull();
      // Not looked yet: sent again in a minute.
      expect((await post()).status).toBe(503);
      expect((await post()).status).toBe(507);
      expect((await read()).last_ingest?.state).toBe("insufficient_storage");
      expect(db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({n:0});
      free = 15;
      space();
      await Bun.sleep(1);
      expect((await post()).status).toBe(200);
      expect((await read()).last_ingest?.state).toBe("accepted");
      expect(db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({n:sampleBatch().events.length});
      // The volume stops answering: batches are refused, and nothing waits for it.
      hangs = true;
      space(now);
      now += 60_000;
      expect((await post()).status).toBe(503);
      expect((await read()).last_ingest?.state).toBe("storage_check_unavailable");
    } finally {server.stop(true); db.close();}
  });
  test("SQLite full rolls back the batch and returns a retryable storage error", async () => {
    const outcomes: unknown[] = [];
    const { db, baseUrl, server } = startServer(undefined, (p) => outcomes.push(p));
    try {
      const token = await enrollToken(db, baseUrl);
      const { page_count } = db.query("PRAGMA page_count").get() as { page_count: number };
      db.exec(`PRAGMA max_page_count = ${page_count}`);
      const batch = sampleBatch();
      batch.events[0]!.text = "transcript ".repeat(100_000);
      const res = await fetch(`${baseUrl}/v1/ingest`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(batch),
      });
      expect(res.status).toBe(507);
      expect(res.headers.get("retry-after")).toBe("60");
      expect(await res.json()).toMatchObject({ error: "insufficient_storage" });
      expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
      // The server's watch hears of it, and of the next batch that is taken.
      expect(outcomes).toMatchObject([{ status: 507, message: expect.stringContaining("SQLite ran out of space") }]);
      db.exec(`PRAGMA max_page_count = ${page_count * 100}`);
      expect((await fetch(`${baseUrl}/v1/ingest`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(sampleBatch()) })).status).toBe(200);
      expect(outcomes[1]).toBeUndefined();
      expect(outcomes).toHaveLength(2);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("node comes from the token; a plain JSON body (no gzip) is accepted", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const res = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(sampleBatch()),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accepted: number; duplicates: number };
    expect(body.accepted).toBe(2);
    const session = db.query("SELECT node FROM sessions WHERE id = ?").get("atticpc:claude:s1") as {
      node: string;
    };
    expect(session.node).toBe("atticpc");
    server.stop(true);
  });

  test("a gzip body with Content-Encoding: gzip is decompressed", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const gz = Bun.gzipSync(Buffer.from(JSON.stringify(sampleBatch())));
    const res = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" },
      body: gz,
    });
    expect(res.status).toBe(200);
    server.stop(true);
  });

  test("oversize decompressed body is rejected with 413", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const huge = sampleBatch({
      events: [
        {
          session_native_id: "s1",
          seq: 0,
          ts: 1,
          role: "user",
          text: "x".repeat(9 * 1024 * 1024),
          orig_len: 9 * 1024 * 1024,
          raw_pos: 0,
        },
      ],
    });
    const res = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(huge),
    });
    expect(res.status).toBe(413);
    server.stop(true);
  });

  test("a small gzip bomb is stopped while inflating (413), not after", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const bomb = Bun.gzipSync(Buffer.alloc(64 * 1024 * 1024)); // ~64 KB on the wire
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);
    const res = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-encoding": "gzip" },
      body: bomb,
    });
    expect(res.status).toBe(413);
    server.stop(true);
  });

  test("requires the ingest scope", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl, ["search"]);
    const res = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(sampleBatch()),
    });
    expect(res.status).toBe(403);
    server.stop(true);
  });

  test("rejects a malformed body with 400", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const res = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ harness: "claude", sessions: "not-an-array", events: [] }),
    });
    expect(res.status).toBe(400);
    server.stop(true);
  });
});

test("database space below reserve or an unreadable backing volume blocks ingest", async () => {
  const minimum = 10;
  const gib = 1024 ** 3;
  const host = "/mounted/host";
  const config = { ...testConfig().services.hub, ingest_min_free_gib: minimum, ingest_host_volume: host };
  let dataFree = 5 * gib;
  const check = createIngestStorageLook("/data", config, async (path) => {
    if (path === host) throw new Error("not mounted");
    return dataFree;
  });
  expect(await check()).toMatchObject({ status: 507, message: expect.stringContaining("Hub database volume") });
  dataFree = 20 * gib;
  expect(await check()).toMatchObject({ status: 503, error: "storage_check_unavailable" });
});
