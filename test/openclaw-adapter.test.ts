import { readRawTranscript } from "../src/agent/rawfetch.ts";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openclawAdapter, openclawInitialCursor } from "../src/agent/sources/openclaw.ts";
import { OPENCLAW_PAGE_LIMIT, TOOL_CALL_INPUT_HEAD_CHARS } from "../src/shared/limits.ts";

function freshDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-openclaw-test-"));
  return join(dir, "openclaw-agent.sqlite");
}

function schema(db: Database, userVersion: number): void {
  db.exec(`PRAGMA user_version = ${userVersion};`);
  db.exec(`
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER);
    CREATE TABLE session_nodes (
      session_key TEXT PRIMARY KEY, current_session_id TEXT, parent_session_key TEXT,
      label TEXT, display_name TEXT, last_activity_at INTEGER
    );
  `);
}

function insertEvent(db: Database, sessionId: string, seq: number, createdAt: number, event: unknown): void {
  db.query("INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)").run(
    sessionId,
    seq,
    JSON.stringify(event),
    createdAt,
  );
}

function insertNode(
  db: Database,
  key: string,
  currentSessionId: string,
  opts: { parentKey?: string; label?: string; displayName?: string } = {},
): void {
  db.query(
    "INSERT INTO session_nodes (session_key, current_session_id, parent_session_key, label, display_name, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(key, currentSessionId, opts.parentKey ?? null, opts.label ?? null, opts.displayName ?? null, Date.now());
}

describe("openclawAdapter.discover", () => {
  test("returns exactly one db unit", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    db.close();
    const units = await openclawAdapter.discover(path);
    expect(units.length).toBe(1);
    expect(units[0]!.kind).toBe("db");
  });
});

test("a call whose stored input is cut still carries the whole one for the redactor", async () => {
  const path = freshDbPath();
  const db = new Database(path, { create: true });
  schema(db, 19);
  insertNode(db, "telegram:x", "s1");
  const command = `${"echo x; ".repeat(100)}cat ~/.aws/credentials`;
  insertEvent(db, "s1", 1, 1001, { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "Bash", input: { command } }] } });
  db.close();
  const { events } = await openclawAdapter.read({ id: path, kind: "db", path }, undefined, { maxChars: 1_000_000 });
  expect(events[0]!.text.length).toBe(TOOL_CALL_INPUT_HEAD_CHARS);
  expect(events[0]!.full_input).toBe(JSON.stringify({ command }));
});

describe("openclawAdapter.read: schema version gate", () => {
  test("a mismatched user_version is reported degraded with no events", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 18);
    insertEvent(db, "s1", 0, 1000, { type: "message", message: { role: "user", content: "hello" } });
    db.close();

    const result = await openclawAdapter.read({ id: path, kind: "db", path }, undefined, {
      maxChars: 1_000_000,
    });
    expect(result.degraded).toBeDefined();
    expect(result.degraded!.sample.user_version).toBe(18);
    expect(result.events.length).toBe(0);
  });
});

describe("openclawAdapter.read: happy path", () => {
  test("maps roles, pairs toolCall/toolResult, skips thinking, harvests cwd/model/title", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    const sid = "11111111-aaaa-bbbb-cccc-111111111111";
    insertNode(db, "telegram:main-thread", sid, { displayName: "Demo Chat" });

    insertEvent(db, sid, 0, 1000, { type: "session", cwd: "/home/demo/openclaw-project", version: 3 });
    insertEvent(db, sid, 1, 1001, { type: "message", message: { role: "user", content: "Please check the deploy pipeline." } });
    insertEvent(db, sid, 2, 1002, {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "internal reasoning not for indexing" },
          { type: "text", text: "Checking the pipeline now." },
          { type: "toolCall", id: "tc1", name: "Bash", input: { command: "systemctl status deploy" } },
        ],
      },
    });
    insertEvent(db, sid, 3, 1003, {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "Bash",
        content: [{ type: "toolResult", toolCallId: "tc1", content: "active (running)" }],
      },
    });
    insertEvent(db, sid, 4, 1004, { type: "model_change", modelId: "deepseek-v4-flash", provider: "openrouter" });
    insertEvent(db, sid, 5, 1005, { type: "custom", customType: "openclaw.cache-ttl", data: {} });
    db.close();

    const result = await openclawAdapter.read({ id: path, kind: "db", path }, undefined, {
      maxChars: 1_000_000,
    });
    expect(result.degraded).toBeUndefined();
    expect(result.sessions.length).toBe(1);
    const session = result.sessions[0]!;
    expect(session.native_id).toBe(sid);
    expect(session.title).toBe("Demo Chat");
    expect(session.cwd).toBe("/home/demo/openclaw-project");
    expect(session.model).toBe("deepseek-v4-flash");
    expect(session.raw_ref).toBe(`${path}#telegram:main-thread`);
    expect(session.harness_version).toBe("19");

    expect(result.unknownTypeCounts["session"]).toBe(1);
    expect(result.unknownTypeCounts["model_change"]).toBe(1);
    expect(result.unknownTypeCounts["custom"]).toBe(1);

    expect(result.events.filter((e) => e.role === "user").length).toBe(1);
    expect(result.events.filter((e) => e.role === "assistant").length).toBe(1);
    expect(result.events.filter((e) => e.role === "tool_call").length).toBe(1);
    expect(result.events.filter((e) => e.role === "tool_result").length).toBe(1);

    // The assistant row (seq=2) holds both a text block and a toolCall
    // block, so its two events share the same raw_pos (the plain row seq)
    // but must NOT share the same seq — that field is the DB's per-session
    // uniqueness key, and a collision would silently drop one of them via
    // `ON CONFLICT (session_id, seq) DO NOTHING`.
    const fromRow2 = result.events.filter((e) => e.raw_pos === 2);
    expect(fromRow2.length).toBe(2);
    expect(fromRow2[0]!.seq).not.toBe(fromRow2[1]!.seq);
    expect(new Set(result.events.map((e) => e.seq)).size).toBe(result.events.length);

    const call = result.events.find((e) => e.role === "tool_call")!;
    expect(call.tool_name).toBe("Bash");
    expect(call.correlation_id).toBe("tc1");
    expect(call.text.length).toBeLessThanOrEqual(TOOL_CALL_INPUT_HEAD_CHARS);
    const toolResult = result.events.find((e) => e.role === "tool_result")!;
    expect(toolResult.correlation_id).toBe("tc1");
    expect(toolResult.tool_name).toBe("Bash");
    expect(toolResult.text).toBe("active (running)");

    expect(result.nextCursor).toMatchObject({ since: 0, rowid: 6, key: [sid, 5], createdAt: 1005 });
  });

  test("a session with a parent_session_key is kind subagent with a resolved parent_id", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    const mainSid = "22222222-aaaa-bbbb-cccc-222222222222";
    const subSid = "33333333-aaaa-bbbb-cccc-333333333333";
    insertNode(db, "main-key", mainSid, { displayName: "Main thread" });
    insertNode(db, "sub-key", subSid, { parentKey: "main-key", displayName: "Sub thread" });
    insertEvent(db, subSid, 0, 2000, { type: "message", message: { role: "user", content: "sub-agent task" } });
    db.close();

    const result = await openclawAdapter.read({ id: path, kind: "db", path }, undefined, {
      maxChars: 1_000_000,
    });
    const session = result.sessions.find((s) => s.native_id === subSid)!;
    expect(session.kind).toBe("subagent");
    expect(session.parent_id).toBe(mainSid);
  });
});

const unitOf = (path: string) => ({ id: path, kind: "db" as const, path });
const userMsg = (text: string) => ({ type: "message", message: { role: "user", content: text } });

describe("openclawAdapter.read: rowid cursor", () => {
  test("resumes after the last row without re-sending anything", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    const sid = "44444444-aaaa-bbbb-cccc-444444444444";
    insertEvent(db, sid, 0, 10_000, userMsg("first"));
    insertEvent(db, sid, 1, 20_000, userMsg("second"));
    db.close();

    const first = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
    expect(first.events.length).toBe(2);
    expect(first.nextCursor).toMatchObject({ rowid: 2, key: [sid, 1], createdAt: 20_000 });

    const db2 = new Database(path);
    insertEvent(db2, sid, 2, 30_000, userMsg("third"));
    db2.close();

    const second = await openclawAdapter.read(unitOf(path), first.nextCursor, { maxChars: 1_000_000 });
    expect(second.events.map((e) => e.text)).toEqual(["third"]);
  });

  test("more rows than a page share one timestamp: all are read, and a tiny budget still advances", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    const sid = "66666666-aaaa-bbbb-cccc-666666666666";
    const total = OPENCLAW_PAGE_LIMIT + 50;
    db.transaction(() => {
      for (let i = 0; i < total; i++) insertEvent(db, sid, i, 5_000, userMsg(`m${i}`));
    })();
    db.close();

    const all = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
    expect(all.events.length).toBe(total);

    let cursor: unknown = undefined;
    let seen = 0;
    for (let i = 0; i < 20 && seen < total; i++) {
      const r = await openclawAdapter.read(unitOf(path), cursor, { maxChars: 1_000 });
      expect(r.events.length).toBeGreaterThan(0);
      seen += r.events.length;
      cursor = r.nextCursor;
    }
    expect(seen).toBe(total);
  });

  test("a row inserted late with an old created_at is still picked up", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    insertEvent(db, "live", 0, 900_000_000, userMsg("live"));
    db.close();
    const first = await openclawAdapter.read(unitOf(path), openclawInitialCursor(1_000), { maxChars: 1_000_000 });

    const db2 = new Database(path);
    insertEvent(db2, "imported", 0, 5_000, userMsg("imported history"));
    insertEvent(db2, "ancient", 0, 500, userMsg("before the backfill floor"));
    db2.close();
    const second = await openclawAdapter.read(unitOf(path), first.nextCursor, { maxChars: 1_000_000 });
    expect(second.events.map((e) => e.text)).toEqual(["imported history"]);
  });

  test("deleting the newest rows and reusing their rowids rewinds instead of skipping", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    insertEvent(db, "keep", 0, 100_000, userMsg("keep"));
    insertEvent(db, "doomed", 0, 100_001, userMsg("doomed a"));
    insertEvent(db, "doomed", 1, 100_002, userMsg("doomed b"));
    db.close();
    const first = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
    expect(first.nextCursor).toMatchObject({ rowid: 3 });

    const db2 = new Database(path);
    db2.exec("DELETE FROM transcript_events WHERE session_id = 'doomed'");
    insertEvent(db2, "fresh", 0, 100_010, userMsg("fresh one")); // reuses rowid 2
    insertEvent(db2, "fresh", 1, 100_011, userMsg("fresh two")); // reuses rowid 3
    db2.close();

    const second = await openclawAdapter.read(unitOf(path), first.nextCursor, { maxChars: 1_000_000 });
    expect(second.warnings.some((w) => w.includes("rewound"))).toBe(true);
    expect(second.events.map((e) => e.text)).toContain("fresh one");
    expect(second.events.map((e) => e.text)).toContain("fresh two");
  });

  test("same-size transactions with identical timestamps still advance", async () => {
    const path = freshDbPath();
    const unit = unitOf(path);
    const stamp = 1700000000;
    let cursor: unknown;
    for (let i = 0; i < 3; i++) {
      const d = new Database(path, { create: true });
      if (!i) schema(d, 19);
      insertEvent(d, "s", i, 1000 + i, userMsg(String(i)));
      d.close();
      utimesSync(path, stamp, stamp);
      const r = await openclawAdapter.read(unit, cursor, { maxChars: 1_000_000 });
      expect(r.events.map(e => e.text)).toEqual([String(i)]);
      cursor = r.nextCursor;
    }
  });

  test("an unchanged database is not re-read once caught up", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    insertEvent(db, "s", 0, 1_000, userMsg("one"));
    db.close();
    const first = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
    expect((first.nextCursor as { idleStat?: string }).idleStat).toBeDefined();

    const idle = await openclawAdapter.read(unitOf(path), first.nextCursor, { maxChars: 1_000_000 });
    expect(idle.events).toEqual([]);
    expect(idle.sessions).toEqual([]);
    expect(idle.nextCursor).toEqual(first.nextCursor);

    const db2 = new Database(path);
    insertEvent(db2, "s", 1, 2_000, userMsg("two"));
    db2.close();
    const after = await openclawAdapter.read(unitOf(path), idle.nextCursor, { maxChars: 1_000_000 });
    expect(after.events.map((e) => e.text)).toEqual(["two"]);
  });

  test("a legacy {watermark} cursor becomes the backfill floor", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    insertEvent(db, "s", 0, 1_000, userMsg("old"));
    insertEvent(db, "s", 1, 9_000, userMsg("new"));
    db.close();
    const r = await openclawAdapter.read(unitOf(path), { watermark: 5_000 }, { maxChars: 1_000_000 });
    expect(r.events.map((e) => e.text)).toEqual(["new"]);
  });
});

describe("openclawAdapter.read: degraded", () => {
  test("freezes the cursor before a message missing 'role'", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    const sid = "55555555-aaaa-bbbb-cccc-555555555555";
    insertEvent(db, sid, 0, 100, { type: "message", message: { role: "user", content: "first message is fine" } });
    insertEvent(db, sid, 1, 200, { type: "message", message: { content: "missing role entirely" } });
    insertEvent(db, sid, 2, 300, { type: "message", message: { role: "user", content: "should never be reached" } });
    db.close();

    const result = await openclawAdapter.read({ id: path, kind: "db", path }, undefined, {
      maxChars: 1_000_000,
    });
    expect(result.degraded).toBeDefined();
    expect(JSON.stringify(result.degraded)).not.toContain("should never be reached");
    expect(result.events.length).toBe(1);
    expect(result.events[0]!.text).toBe("first message is fine");
    expect(result.nextCursor).toMatchObject({ rowid: 1, key: [sid, 0], createdAt: 100 });
    expect((result.nextCursor as { idleStat?: string }).idleStat).toBeUndefined();
  });
});

describe("openclawAdapter.isKnownVersion", () => {
  test("schemas 19, 24, 27 and 48 are known-good; unverified versions stay degraded", () => {
    expect(openclawAdapter.isKnownVersion("19")).toBe(true);
    expect(openclawAdapter.isKnownVersion("24")).toBe(true);
    expect(openclawAdapter.isKnownVersion("27")).toBe(true);
    expect(openclawAdapter.isKnownVersion("48")).toBe(true);
    expect(openclawAdapter.isKnownVersion("49")).toBe(false);
    expect(openclawAdapter.isKnownVersion("18")).toBe(false);
    expect(openclawAdapter.isKnownVersion("20")).toBe(false);
    expect(openclawAdapter.isKnownVersion("25")).toBe(false);
    expect(openclawAdapter.isKnownVersion("26")).toBe(false);
    expect(openclawAdapter.isKnownVersion("28")).toBe(false);
  });
});

function schema24(db: Database): void {
  schema(db, 24);
  db.exec(`ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
           ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;`);
}

function insertCompressed(db: Database, sid: string, seq: number, event: unknown): void {
  const bytes = Buffer.from(JSON.stringify(event));
  db.query(`INSERT INTO transcript_events
    (session_id, seq, event_zstd, event_utf8_bytes, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    sid, seq, Bun.zstdCompressSync(bytes), bytes.length, 1000 + seq,
  );
}

describe.each([24, 27, 48])("openclawAdapter.read: compressed schema %i", (version) => {
  test("reads mixed JSON and compressed messages with stable identities and tool correlations", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema24(db);
    db.exec(`PRAGMA user_version = ${version};`);
    insertNode(db, "agent:main:reader-test", "s24", { displayName: "Reader test" });
    insertEvent(db, "s24", 0, 1000, userMsg("older JSON message"));
    insertCompressed(db, "s24", 1, {
      type: "message", message: { role: "user", content: [
        { type: "text", text: "new UTF-8 message: café" },
        { type: "image", data: "image-data-must-not-be-indexed" },
      ] },
    });
    insertCompressed(db, "s24", 2, { type: "message", message: { role: "assistant", content: [
      { type: "text", text: "Reading the scratch file." },
      { type: "toolCall", id: "tc24", name: "bash", arguments: { command: "cat scratch.txt" } },
    ] } });
    insertCompressed(db, "s24", 3, { type: "message", message: {
      role: "toolResult", toolCallId: "tc24", toolName: "bash", content: [{ type: "text", text: "scratch-result" }],
    } });
    db.close();

    const raw = readRawTranscript(
      { id: "test", session_id: "test", harness: "openclaw", native_id: "s24", raw_ref: path + "#agent:main:reader-test" },
      { node: { harnesses: { openclaw: { db: path } } } }, tmpdir(),
    );
    expect(raw.content).toContain("new UTF-8 message: café");
    const before = Bun.file(path).size;
    const r = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
    expect(r.degraded).toBeUndefined();
    expect(r.sessions[0]).toMatchObject({ native_id: "s24", title: "Reader test", harness_version: String(version) });
    expect(r.events.map((e) => e.seq)).toEqual([0, 10_000, 20_000, 20_001, 30_000]);
    expect(r.events.map((e) => e.text)).toContain("new UTF-8 message: café");
    expect(r.events.some((e) => e.text.includes("image-data"))).toBe(false);
    expect(r.events.filter((e) => e.correlation_id === "tc24").map((e) => e.role)).toEqual(["tool_call", "tool_result"]);
    expect(r.nextCursor).toMatchObject({ rowid: 4, key: ["s24", 3] });
    expect(Bun.file(path).size).toBe(before);
    expect((await openclawAdapter.read(unitOf(path), r.nextCursor, { maxChars: 1_000_000 })).events).toEqual([]);
  });

  test("preserves the schema-19 cursor across an upgrade and collects a newly compressed row", async () => {
    const path = freshDbPath();
    const db = new Database(path, { create: true });
    schema(db, 19);
    insertEvent(db, "same-session", 0, 1000, userMsg("already indexed"));
    db.close();
    const first = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
    const upgraded = new Database(path);
    upgraded.exec(`PRAGMA user_version = ${version};
      ALTER TABLE transcript_events ADD COLUMN event_zstd BLOB;
      ALTER TABLE transcript_events ADD COLUMN event_utf8_bytes INTEGER;`);
    insertCompressed(upgraded, "same-session", 1, userMsg("new after upgrade"));
    upgraded.close();
    const second = await openclawAdapter.read(unitOf(path), first.nextCursor, { maxChars: 1_000_000 });
    expect(second.degraded).toBeUndefined();
    expect(second.events.map((e) => e.text)).toEqual(["new after upgrade"]);
    expect(second.events[0]).toMatchObject({ session_native_id: "same-session", seq: 10_000 });
  });

  test.each(["invalid zstd", "wrong UTF-8 length", "invalid JSON", "over-limit bytes"])(
    "freezes before a compressed payload with %s", async (problem) => {
      const path = freshDbPath();
      const db = new Database(path, { create: true });
      schema24(db);
      db.exec(`PRAGMA user_version = ${version};`);
      insertEvent(db, "bad", 0, 1000, userMsg("valid preceding event"));
      const text = problem === "invalid JSON" ? "{bad json}" : JSON.stringify(userMsg("must not skip"));
      const bytes = Buffer.from(text);
      db.query(`INSERT INTO transcript_events
        (session_id, seq, event_zstd, event_utf8_bytes, created_at) VALUES (?, ?, ?, ?, ?)`).run(
        "bad", 1, problem === "invalid zstd" ? Buffer.from("bad") : Bun.zstdCompressSync(bytes),
        problem === "over-limit bytes" ? 4 * 1024 * 1024 + 1 : bytes.length + (problem === "wrong UTF-8 length" ? 1 : 0), 1001,
      );
      db.close();
      const r = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });
      expect(r.degraded).toBeDefined();
      expect(r.events.map((e) => e.text)).toEqual(["valid preceding event"]);
      expect(r.nextCursor).toMatchObject({ rowid: 1, key: ["bad", 0] });
      expect((r.nextCursor as { idleStat?: string }).idleStat).toBeUndefined();
    },
  );
});

test("schema 24 to 27 preserves the checkpoint and reads canonical payloads, not navigation projections", async () => {
  const path = freshDbPath();
  const db = new Database(path, { create: true });
  schema24(db);
  insertNode(db, "parent-key", "parent", { displayName: "Parent" });
  insertNode(db, "child-key", "child", { parentKey: "parent-key", displayName: "Child" });
  insertEvent(db, "child", 0, 1000, userMsg("already indexed before upgrade"));
  const first = await openclawAdapter.read(unitOf(path), undefined, { maxChars: 1_000_000 });

  // Structure-only comparison with a real schema 27 database and OpenClaw's v25-27
  // migrations: canonical payload/identity columns are unchanged. Additional
  // writer validation, JSON predicates and outbox sequencing do not replace them.
  db.exec(`PRAGMA user_version = 27;
    ALTER TABLE transcript_events ADD COLUMN navigation_json TEXT;
    ALTER TABLE transcript_events ADD COLUMN navigation_type TEXT;
    ALTER TABLE transcript_events ADD COLUMN navigation_valid INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE session_nodes ADD COLUMN snapshot_revision INTEGER NOT NULL DEFAULT 0;`);
  insertCompressed(db, "child", 1, userMsg("canonical compressed event after upgrade"));
  insertEvent(db, "child", 2, 1002, userMsg("canonical plain event after upgrade"));
  db.exec(`UPDATE transcript_events SET navigation_json = '{"text":"projection must not be indexed"}',
    navigation_type = 'ignored' WHERE seq > 0;`);

  const before = Bun.hash(await Bun.file(path).arrayBuffer());
  const second = await openclawAdapter.read(unitOf(path), first.nextCursor, { maxChars: 1_000_000 });
  expect(second.degraded).toBeUndefined();
  expect(second.events.map((e) => e.text)).toEqual([
    "canonical compressed event after upgrade", "canonical plain event after upgrade",
  ]);
  expect(second.events.map((e) => e.seq)).toEqual([10_000, 20_000]);
  expect(second.sessions[0]).toMatchObject({ native_id: "child", kind: "subagent", parent_id: "parent", title: "Child", harness_version: "27" });
  expect(second.nextCursor).toMatchObject({ rowid: 3, key: ["child", 2], since: 0 });
  expect(Bun.hash(await Bun.file(path).arrayBuffer())).toBe(before);
  expect((await openclawAdapter.read(unitOf(path), second.nextCursor, { maxChars: 1_000_000 })).events).toEqual([]);
  db.close();
});

test("schema 48 reads authenticated cold chunks and stops at a corrupted archive", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "hub-cold-"));
  const cold = join(root,"sessions","cold");
  mkdirSync(cold,{recursive:true});
  mkdirSync(join(root,"agent"));
  const path = join(root,"agent","openclaw-agent.sqlite");
  const db = new Database(path,{create:true});
  schema24(db);
  db.exec("PRAGMA user_version=48; CREATE TABLE session_transcript_cold_archives(session_id,archive_name,archive_sha256,archive_bytes,event_count,generation,storage); CREATE TABLE session_transcript_cold_archive_chunks(session_id,archive_name,archive_sha256,archive_bytes,event_count,first_seq,last_seq)");
  const json = JSON.stringify(userMsg("cold test"));
  const raw = [{kind:"header",version:1,sessionId:"s",generation:"v"}, {kind:"event",row:{seq:1,event_json:json}}].map(x=>JSON.stringify(x)).join("\n");
  const bytes = Bun.zstdCompressSync(Buffer.from(raw));
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const file = sha+".jsonl.zst";
  writeFileSync(join(cold,file),bytes);
  db.query("INSERT INTO transcript_events VALUES ('s',1,NULL,1000,NULL,?)").run(Buffer.byteLength(json));
  db.query("INSERT INTO session_transcript_cold_archives VALUES ('s','manifest','unused',0,1,'v','file')").run();
  db.query("INSERT INTO session_transcript_cold_archive_chunks VALUES ('s',?,?,?,1,1,1)").run(file,sha,bytes.length);
  db.close();
  const read = () => openclawAdapter.read(unitOf(path),undefined,{maxChars:10000});
  expect((await read()).events[0]?.text).toBe("cold test");
  writeFileSync(join(cold,file), Buffer.alloc(bytes.length));
  const refused = await read();
  expect(refused.degraded).toBeDefined();
  expect(refused.events).toHaveLength(0);
});
