import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoveryTick, newDiscoveryState } from "../src/agent/inventory.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";
const dir = () => mkdtempSync(join(tmpdir(), "hub-inventory-"));
const logger = () => {};

test("metadata prefix discovery resolves Claude subagent identities without replaying history", async () => {
  const root = dir(),
    path = join(root, "agent-test.jsonl");
  writeFileSync(
    path,
    JSON.stringify({
      type: "user",
      sessionId: "parent",
      agentId: "child",
      message: { role: "user", content: "old secret history" },
    }) + "\n",
  );
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "claude",
    [{ id: path, path, kind: "subagent" }],
    root,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]!.sessions).toEqual([
    {
      native_id: "child",
      kind: "subagent",
      parent_id: "parent",
      raw_ref: path,
    },
  ]);
  expect(posts[0]!.events).toEqual([]);
  expect(posts[0]!.discovery).toEqual({
    processed: 1,
    total: 1,
    unresolved: 0,
    complete: true,
  });
});

test("metadata sweeps are bounded to 25 prefixes and retry a failed upload without skipping", async () => {
  const root = dir();
  const units = Array.from({ length: 30 }, (_, i) => ({
    id: String(i),
    nativeId: String(i),
    kind: "main" as const,
  }));
  const state = newDiscoveryState();
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "codex",
    units,
    root,
    state,
    100,
    async () => {
      throw Error("offline");
    },
    logger,
  );
  await discoveryTick(
    "codex",
    units,
    root,
    state,
    101,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]!.sessions).toHaveLength(25);
  expect(posts[0]!.discovery?.processed).toBe(25);
  await discoveryTick(
    "codex",
    units,
    root,
    state,
    102,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[1]!.sessions.map((s) => s.native_id)).toEqual([
    "25",
    "26",
    "27",
    "28",
    "29",
  ]);
  expect(posts[1]!.discovery?.complete).toBe(true);
});

test("changing the configured root discards the unfinished snapshot of the old root", async () => {
  const oldRoot = dir();
  const newRoot = dir();
  const units = Array.from({ length: 30 }, (_, i) => ({
    id: String(i),
    nativeId: String(i),
    kind: "main" as const,
  }));
  const state = newDiscoveryState();
  const posts: IngestBatchRequest[] = [];
  const post = async (b: IngestBatchRequest) => { posts.push(b); };

  await discoveryTick("codex", units, oldRoot, state, 100, post, logger);
  await discoveryTick("codex", [{ id: "new", nativeId: "new", kind: "main" }], newRoot, state, 101, post, logger);

  expect(posts[1]?.sessions.map((session) => session.native_id)).toEqual(["new"]);
  expect(posts[1]?.discovery).toEqual({ processed: 1, total: 1, unresolved: 0, complete: true });
});

test("markdown metadata reads only prefix even when body exceeds transcript budget and strips replace hint", async () => {
  const root = dir(),
    path = join(root, "large.md");
  writeFileSync(
    path,
    "---\nthread_id: stable\ntitle: Digest\n---\n" + "x".repeat(100_000),
  );
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "markdown",
    [{ id: path, path, root, kind: "main" }],
    root,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]!.sessions[0]).toMatchObject({
    native_id: "stable",
    title: "Digest",
  });
  expect(posts[0]!.sessions[0]!.replace_events).toBeUndefined();
  expect(posts[0]!.events).toEqual([]);
});

test("unresolved bounded prefixes are partial, never invented session identities", async () => {
  const root = dir(),
    path = join(root, "late.jsonl");
  writeFileSync(path, "x".repeat(70_000) + "\n");
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "claude",
    [{ id: path, path, kind: "main" }],
    root,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]!.sessions).toEqual([]);
  expect(posts[0]!.discovery).toEqual({
    processed: 1,
    total: 1,
    unresolved: 1,
    complete: false,
  });
});

test("OpenClaw metadata includes old transcript IDs and current empty sessions without decoding events", async () => {
  const root = dir(),
    path = join(root, "store.sqlite"),
    db = new Database(path);
  db.exec(
    `PRAGMA user_version=27; CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT); CREATE TABLE session_nodes(session_key TEXT,current_session_id TEXT,parent_session_key TEXT,label TEXT,display_name TEXT); INSERT INTO transcript_events VALUES ('historic',1,'not JSON'); INSERT INTO session_nodes VALUES ('key','current',NULL,'Current',NULL);`,
  );
  db.close();
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "openclaw",
    [{ id: path, path, kind: "db" }],
    path,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]!.sessions.map((s) => s.native_id)).toEqual([
    "current",
    "historic",
  ]);
  expect(posts[0]!.events).toEqual([]);
  expect(posts[0]!.discovery?.complete).toBe(true);
});

test("an unavailable configured root never reports a successful empty discovery", async () => {
  const root = join(dir(), "missing");
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "claude",
    [],
    root,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]?.discovery?.complete).not.toBe(true);
});

test("unverified OpenClaw schemas remain unavailable instead of reading arbitrary tables", async () => {
  const path = join(dir(), "unknown.sqlite"),
    db = new Database(path);
  db.exec("PRAGMA user_version=26;");
  db.close();
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "openclaw",
    [{ id: path, path, kind: "db" }],
    path,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts.every((b) => b.discovery?.complete !== true)).toBe(true);
});

test("metadata titles are bounded before upload so a long frontmatter title cannot stall a sweep", async () => {
  const root = dir(),
    path = join(root, "long-title.md");
  writeFileSync(
    path,
    "---\nthread_id: known\ntitle: " + "x".repeat(20000) + "\n---\n# Digest\n",
  );
  const posts: IngestBatchRequest[] = [];
  await discoveryTick(
    "markdown",
    [{ id: path, path, root, kind: "main" }],
    root,
    newDiscoveryState(),
    100,
    async (b) => {
      posts.push(b);
    },
    logger,
  );
  expect(posts[0]!.sessions[0]!.title!.length).toBeLessThanOrEqual(160);
});
