import { describe, expect, test } from "bun:test";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { ingestBatch, validateIngestBody } from "../src/server/ingest.ts";
import { approveRun, getRunLog, progressRun } from "../src/server/runs.ts";

const discovery = { processed: 1, total: 1, unresolved: 0, complete: true };
function setup() {
  const db = openDb(":memory:");
  migrate(db, MIGRATIONS);
  return db;
}
function batch(extra: object = {}) {
  return {
    harness: "markdown",
    sessions: [{ native_id: "one", kind: "main", title: "older prefix" }],
    events: [],
    source_health: { state: "ok" },
    discovery,
    ...extra,
  };
}
function send(db: ReturnType<typeof setup>, body: object, now: number) {
  const v = validateIngestBody(body);
  expect(v.ok).toBe(true);
  if (v.ok) ingestBatch(db, "node", v.batch, now);
}

describe("metadata discovery persistence", () => {
  test("records discovery without changing indexed metadata, activity, or markdown events", () => {
    const db = setup();
    send(
      db,
      batch({
        discovery: undefined,
        sessions: [
          {
            native_id: "one",
            kind: "main",
            title: "rich current title",
            last_event_at: 50,
          },
        ],
        events: [
          {
            session_native_id: "one",
            seq: 1,
            ts: 50,
            role: "assistant",
            text: "keep history",
            orig_len: 12,
            raw_pos: 0,
          },
        ],
      }),
      100,
    );
    send(db, batch(), 200);
    expect(db.query("SELECT title,last_event_at FROM sessions").get()).toEqual({
      title: "rich current title",
      last_event_at: 50,
    });
    expect(db.query("SELECT text FROM events").all()).toEqual([
      { text: "keep history" },
    ]);
    expect(
      db
        .query(
          "SELECT last_discovered_at,last_ingested_at FROM session_inventory",
        )
        .get(),
    ).toEqual({ last_discovered_at: 200, last_ingested_at: 100 });
    expect(db.query("SELECT last_ingest_at FROM sources").get()).toEqual({
      last_ingest_at: 100,
    });
  });
  test("adds metadata-only sessions without treating discovery as transcript activity", () => {
    const db = setup();
    send(
      db,
      batch({
        sessions: [{ native_id: "old", kind: "main", last_event_at: 999 }],
      }),
      200,
    );
    expect(db.query("SELECT last_event_at FROM sessions").get()).toEqual({
      last_event_at: null,
    });
    expect(
      db
        .query(
          "SELECT last_discovered_at,last_ingested_at FROM session_inventory",
        )
        .get(),
    ).toEqual({ last_discovered_at: 200, last_ingested_at: null });
  });
  test("rejects discovery events, replacement/pruning, and malformed progress", () => {
    for (const extra of [
      {
        events: [
          {
            session_native_id: "one",
            seq: 1,
            ts: 1,
            role: "user",
            text: "no",
            orig_len: 2,
            raw_pos: 0,
          },
        ],
      },
      { sessions: [{ native_id: "one", kind: "main", replace_events: true }] },
      { markdown_live_refs: [] },
      { quota: [] },
      { discovery: { ...discovery, processed: -1 } },
      { discovery: { ...discovery, processed: 0, complete: true } },
    ])
      expect(validateIngestBody(batch(extra)).ok).toBe(false);
  });
  test("keeps only the documented discovery progress fields", () => {
    using db = setup();
    send(db, batch({ discovery: { ...discovery, unexpected: "ignored" } }), 200);
    expect(db.query("SELECT progress_json FROM source_discovery").get()).toEqual({
      progress_json: JSON.stringify(discovery),
    });
  });
});

import {
  listSessionInventory,
  pollWorkStatus,
  WorkError,
} from "../src/server/work.ts";
import type { HubConfig } from "../src/config/schema.ts";
const config: HubConfig = {
  version: 1,
  services: { hub: { url: "http://localhost", listen: "localhost:0" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: { node: { os: "linux", harnesses: {} } },
};
function session(
  db: ReturnType<typeof setup>,
  node: string,
  id: string,
  time = 50,
) {
  const v = validateIngestBody({
    harness: "codex",
    sessions: [{ native_id: id, kind: "main", title: id, last_event_at: time }],
    events: [],
    source_health: { state: "ok" },
  });
  if (v.ok) ingestBatch(db, node, v.batch, 100);
}
function run(
  db: ReturnType<typeof setup>,
  id: string,
  state: string,
  sessionId: string | null,
  created = 100,
  lease: number | null = 1000,
) {
  db.query(
    `INSERT INTO runs (id,requester,target_node,harness,profile,title,prompt,state,created_at,timeout_seconds,session_id,lease_until,started_at,finished_at) VALUES (?,'node','node','codex','read','Task','prompt',?,?,60,?,?,?,?)`,
  ).run(
    id,
    state,
    created,
    sessionId,
    lease,
    created,
    state === "succeeded" || state === "needs_input" ? created + 10 : null,
  );
}

describe("stable session inventory and honest status", () => {
  test("filters/groups by node, metadata-only discovery has stable history reference and unknown lifecycle", () => {
    const db = setup();
    session(db, "z", "two");
    session(db, "a", "one");
    send(db, batch({ harness: "codex" }), 200);
    const all = listSessionInventory(db, config, {}, 300);
    expect(all.sessions.map((s) => s.node)).toEqual(["a", "node", "z"]);
    expect(all.groups.map((g) => [g.node, g.sessions])).toEqual([
      ["a", 1],
      ["node", 1],
      ["z", 1],
    ]);
    const filtered = listSessionInventory(
      db,
      config,
      { node: "node", harness: "codex" },
      300,
    );
    expect(filtered.sessions[0]!.lifecycle.state).toBe("unknown");
    expect(filtered.sessions[0]!.last_ingested_at).toBeNull();
    expect(filtered.sessions[0]!.history.path).toBe(
      "/v1/sessions/node%3Acodex%3Aone",
    );
    expect(filtered.coverage[0]!.state).toBe("complete");
  });
  test("keyset pages survive activity changes, concurrent inserts and deletion/reinsert", () => {
    const db = setup();
    for (const id of ["a", "b", "c"]) session(db, "node", id);
    const first = listSessionInventory(db, config, { limit: 1 }, 300);
    expect(first.sessions[0]!.native_id).toBe("a");
    session(db, "node", "a", 999);
    session(db, "node", "aa");
    db.query("DELETE FROM sessions WHERE native_id='c'").run();
    session(db, "node", "c");
    const second = listSessionInventory(
      db,
      config,
      { limit: 1, cursor: first.next_cursor! },
      301,
    );
    expect(second.sessions.map((s) => s.native_id)).toEqual(["b"]);
    expect(second.next_cursor).toBeNull();
    expect(() =>
      listSessionInventory(
        db,
        config,
        { node: "other", cursor: first.next_cursor! },
        302,
      ),
    ).toThrow(WorkError);
    expect(() =>
      listSessionInventory(db, config, { cursor: "garbage" }, 302),
    ).toThrow(WorkError);
    expect(() => listSessionInventory(db, config, { limit: 0 }, 302)).toThrow(
      WorkError,
    );
    expect(
      listSessionInventory(db, config, { order: "desc" }, 302).sessions.map(
        (s) => s.native_id,
      ),
    ).toEqual(["c", "b", "aa", "a"]);
  });
  test("latest linked run is authoritative; stale active lifecycle is unknown rather than false completion", () => {
    const db = setup();
    session(db, "node", "one");
    run(db, "r1", "succeeded", "node:codex:one", 100);
    run(db, "r2", "running", "node:codex:one", 200, 500);
    const fresh = listSessionInventory(db, config, {}, 300).sessions[0]!
      .lifecycle;
    expect(fresh).toMatchObject({
      state: "running",
      provenance: "hub_run",
      run_id: "r2",
      stale: false,
    });
    expect(
      listSessionInventory(db, config, {}, 501).sessions[0]!.lifecycle,
    ).toMatchObject({
      state: "unknown",
      last_reported_state: "running",
      stale: true,
    });
  });
});

describe("explicit work polling", () => {
  test("polls only selected refs and supports run before transcript and unknown refs", () => {
    const db = setup();
    run(db, "r1", "needs_input", null);
    const result = pollWorkStatus(
      db,
      config,
      { refs: [{ run_id: "r1" }, { session_id: "missing" }] },
      300,
    );
    expect(result.statuses).toHaveLength(2);
    expect(result.statuses[0]).toMatchObject({
      found: true,
      session_id: null,
      lifecycle: { state: "needs_input" },
    });
    expect(result.statuses[1]).toMatchObject({
      found: false,
      lifecycle: { state: "unknown" },
    });
    expect(() =>
      pollWorkStatus(
        db,
        config,
        { refs: Array.from({ length: 101 }, () => ({ run_id: "r1" })) },
        300,
      ),
    ).toThrow(WorkError);
    expect(() =>
      pollWorkStatus(
        db,
        config,
        { refs: [{ run_id: "r1", session_id: "x" }] },
        300,
      ),
    ).toThrow(WorkError);
  });
  test("links an active native session before finish with the same identity as the run log", () => {
    using db = setup();
    const sessionId = "node:codex:one";
    run(db, "finished", "succeeded", sessionId, 100);
    run(db, "active", "running", null, 200);
    progressRun(db, config, "node", "active", { session_native_id: "one" }, 250);
    const status = () => pollWorkStatus(
      db,
      config,
      { refs: [{ run_id: "active" }, { session_id: sessionId }] },
      300,
    ).statuses;
    expect(getRunLog(db, "active", 10, 300)?.session_id).toBe(sessionId);
    expect(status()[0]).toMatchObject({ session_id: sessionId, session: null });

    session(db, "node", "one");
    session(db, "other", "one");
    run(db, "explicit-link", "running", "other:codex:one", 260);
    db.query("UPDATE runs SET session_native_id='one' WHERE id='explicit-link'").run();

    const [byRun, bySession] = status();
    expect(byRun).toMatchObject({ session_id: sessionId, session: { kind: "hub_run" }, lifecycle: { run_id: "active" } });
    expect(bySession).toMatchObject({ found: true, session_id: sessionId, lifecycle: { state: "running", run_id: "active" } });
    expect(listSessionInventory(db, config, { node: "node" }, 300).sessions[0]?.lifecycle.run_id).toBe("active");
    expect(listSessionInventory(db, config, { node: "other" }, 300).sessions[0]?.lifecycle.run_id).toBe("explicit-link");
    expect(db.query("SELECT session_id FROM runs WHERE id='active'").get()).toEqual({ session_id: null });
  });
  test("does not treat an OpenClaw helper reference as an indexed native session", () => {
    using db = setup();
    run(db, "helper", "running", null);
    db.query("UPDATE runs SET harness='openclaw', session_native_id='delegated#1' WHERE id='helper'").run();
    const sessionId = "node:openclaw:delegated#1";
    send(db, batch({ harness: "openclaw", sessions: [{ native_id: "delegated#1", kind: "main" }] }), 200);
    expect(getRunLog(db, "helper", 10, 300)?.session_id).toBeNull();
    const [byRun, bySession] = pollWorkStatus(
      db, config, { refs: [{ run_id: "helper" }, { session_id: sessionId }] }, 300,
    ).statuses;
    expect(byRun).toMatchObject({ session_id: null, session: null, lifecycle: { run_id: "helper" } });
    expect(bySession).toMatchObject({ session_id: sessionId, lifecycle: { provenance: "unverified" } });
  });
  test("tokens ignore ordinary heartbeat/response time but change on activity, outcome and stale crossing", () => {
    const db = setup();
    session(db, "node", "one");
    run(db, "r1", "running", "node:codex:one", 100, 500);
    const poll = (now: number) =>
      pollWorkStatus(
        db,
        config,
        { refs: [{ session_id: "node:codex:one" }] },
        now,
      ).statuses[0]!.change_token;
    const original = poll(200);
    expect(poll(201)).toBe(original);
    db.query("UPDATE runs SET lease_until=600 WHERE id='r1'").run();
    expect(poll(202)).toBe(original);
    expect(poll(601)).not.toBe(original);
    session(db, "node", "one", 999);
    expect(poll(203)).not.toBe(original);
    const changed = poll(203);
    db.query(
      "UPDATE runs SET state='succeeded',finished_at=204 WHERE id='r1'",
    ).run();
    expect(poll(205)).not.toBe(changed);
  });
  test("repeated progress labels renew the lease without changing watch evidence", () => {
    using db = setup();
    session(db, "node", "one");
    run(db, "r1", "running", "node:codex:one");
    const poll = (now: number) =>
      pollWorkStatus(db, config, { refs: [{ run_id: "r1" }, { session_id: "node:codex:one" }] }, now).statuses;
    progressRun(db, config, "node", "r1", { activity: "Reading" }, 200);
    const first = poll(201);
    progressRun(db, config, "node", "r1", { activity: "Reading" }, 300);
    const renewed = poll(301);
    expect(renewed.map((entry) => entry.change_token)).toEqual(first.map((entry) => entry.change_token));
    expect(renewed[0]?.lifecycle.lease_until).toBeGreaterThan(first[0]!.lifecycle.lease_until!);
    expect(renewed[0]?.lifecycle.observed_at).toBe(200);

    progressRun(db, config, "node", "r1", { activity: "Editing" }, 400);
    const changed = poll(401);
    expect(changed[0]?.change_token).not.toBe(first[0]?.change_token);
    expect(changed[1]?.change_token).not.toBe(first[1]?.change_token);
    expect(changed[0]?.lifecycle.observed_at).toBe(400);
  });
  test("approval projection clears on decision, expiry, and a stale run", () => {
    using db = setup();
    session(db, "node", "one");
    run(db, "r1", "running", "node:codex:one");
    db.query("UPDATE runs SET access_json=? WHERE id='r1'").run(JSON.stringify({ mode: "ask" }));
    const poll = (now: number) =>
      pollWorkStatus(db, config, { refs: [{ run_id: "r1" }, { session_id: "node:codex:one" }] }, now).statuses;
    const progress = (id: string, now: number) => progressRun(db, config, "node", "r1", {
      approval: { id, tool: "Bash", input: "printf fixture" },
    }, now);
    const first = progress("a1", 200);
    expect(poll(200).every((entry) => entry.lifecycle.awaiting_approval)).toBe(true);

    approveRun(db, config, "node", "r1", { approval_id: "a1", decision: "deny" }, 201);
    expect(poll(201).every((entry) => !entry.lifecycle.awaiting_approval)).toBe(true);
    expect(db.query("SELECT approval_json IS NOT NULL AS present FROM runs WHERE id='r1'").get()).toEqual({ present: 1 });

    const second = progress("a2", 300);
    const deadline = second.approval!.expires_at;
    expect(deadline).toBeGreaterThan(first.approval!.expires_at);
    db.query("UPDATE runs SET lease_until=? WHERE id='r1'").run(deadline + 1);
    const pending = poll(deadline - 1);
    expect(pending.every((entry) => entry.lifecycle.awaiting_approval)).toBe(true);
    const expired = poll(deadline);
    expect(expired.every((entry) => !entry.lifecycle.awaiting_approval && !entry.lifecycle.stale)).toBe(true);
    expect(expired[0]?.change_token).not.toBe(pending[0]?.change_token);

    db.query("UPDATE runs SET lease_until=? WHERE id='r1'").run(deadline - 1);
    const stale = poll(deadline - 1);
    expect(stale.every((entry) => !entry.lifecycle.awaiting_approval && entry.lifecycle.stale)).toBe(true);
  });
});

import { createServer } from "../src/server/http.ts";
import { sha256hex } from "../src/server/auth.ts";
test("HTTP inventory/watch routes enforce search scope, validate inputs, hand off history, and never call embeddings", async () => {
  const db = setup();
  session(db, "node", "one");
  db.query(
    "INSERT INTO nodes(name,os,token_hash,scopes) VALUES ('reader','linux',?,'search'),('writer','linux',?,'ingest')",
  ).run(sha256hex("reader-token"), sha256hex("writer-token"));
  const server = createServer({
    db,
    config,
    configVersion: "test",
    distDir: ".",
    port: 0,
    embedStatus: () => {
      throw Error("must not depend on embeddings");
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const get = (path: string, token = "reader-token") =>
    fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
  const post = (body: unknown, token = "reader-token") =>
    fetch(base + "/v1/work/status", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  try {
    expect((await fetch(base + "/v1/sessions")).status).toBe(401);
    expect((await get("/v1/sessions", "writer-token")).status).toBe(403);
    expect((await post({ refs: [] }, "writer-token")).status).toBe(403);
    for (const query of [
      "limit=0",
      "limit=nope",
      "limit=201",
      "order=bad",
      "harness=bad",
      "cursor=bad",
    ])
      expect((await get("/v1/sessions?" + query)).status).toBe(400);
    const result = await get("/v1/sessions?node=node&harness=codex");
    expect(result.status).toBe(200);
    const body = (await result.json()) as {
      sessions: { history: { path: string } }[];
    };
    expect((await get(body.sessions[0]!.history.path)).status).toBe(200);
    expect(
      (await post({ refs: [{ session_id: "node:codex:one" }] })).status,
    ).toBe(200);
    expect((await post({ refs: [{}] })).status).toBe(400);
  } finally {
    server.stop(true);
    db.close();
  }
});

test("node/source freshness is separate from unknown lifecycle and watch deduplication", () => {
  const db = setup();
  session(db, "node", "one");
  db.query(
    "INSERT INTO nodes(name,os,last_seen_at) VALUES ('node','linux',100)",
  ).run();
  const poll = (now: number) =>
    pollWorkStatus(
      db,
      config,
      { refs: [{ session_id: "node:codex:one" }] },
      now,
    ).statuses[0]!;
  const first = poll(200);
  expect(first.freshness).toMatchObject({
    node_last_seen_at: 100,
    node_online: true,
    source_state: "ok",
    source_last_ingest_at: 100,
  });
  db.query("UPDATE nodes SET last_seen_at=200 WHERE name='node'").run();
  const next = poll(300);
  expect(next.freshness.node_last_seen_at).toBe(200);
  expect(next.change_token).toBe(first.change_token);
  expect(next.lifecycle.state).toBe("unknown");
});

test("discovery validation refuses ill-typed metadata rather than causing an ingestion error", () => {
  for (const s of [
    { native_id: "one", kind: "main", title: {} },
    { native_id: "one", kind: "main", cwd: 7 },
  ])
    expect(validateIngestBody(batch({ sessions: [s] })).ok).toBe(false);
});

test("metadata discovered after a run finishes is linked as Hub work without inventing activity", () => {
  const db = setup();
  run(db, "finished", "succeeded", "node:codex:one");
  send(db, batch({ harness: "codex" }), 200);
  expect(
    db
      .query(
        "SELECT kind,run_id,last_event_at FROM sessions WHERE id='node:codex:one'",
      )
      .get(),
  ).toEqual({ kind: "hub_run", run_id: "finished", last_event_at: null });
});

test("transcript ingestion backfills legacy Antigravity links for metadata-first sessions", () => {
  using db = setup();
  run(db, "finished", "succeeded", null);
  db.query("UPDATE runs SET harness='antigravity', session_native_id='one' WHERE id='finished'").run();
  send(db, batch({ harness: "antigravity" }), 200);
  send(db, batch({ harness: "antigravity", discovery: undefined }), 300);
  expect(db.query("SELECT kind, run_id FROM sessions WHERE id='node:antigravity:one'").get()).toEqual({
    kind: "hub_run", run_id: "finished",
  });
});

test("empty exact filters are rejected instead of mixing empty inventory with unfiltered coverage", () => {
  const db = setup();
  expect(() => listSessionInventory(db, config, { node: "" }, 100)).toThrow(
    WorkError,
  );
  expect(() => listSessionInventory(db, config, { harness: "" }, 100)).toThrow(
    WorkError,
  );
});
