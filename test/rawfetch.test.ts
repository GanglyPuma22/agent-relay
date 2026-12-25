import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCursors, saveCursors } from "../src/agent/cursors.ts";
import { readRawTranscript } from "../src/agent/rawfetch.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimFetch, createFetch, finishFetch, getFetch, MAX_RAW_CHARS } from "../src/server/rawfetch.ts";
import type { ClaimResponse, FetchSpec, RawFetchResponse } from "../src/shared/api.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const spec = (over: Partial<FetchSpec>): FetchSpec => ({
  id: "fabc234",
  session_id: "atticpc:claude:s1",
  harness: "claude",
  native_id: "s1",
  raw_ref: "",
  ...over,
});

describe("readRawTranscript (node side)", () => {
  const home = tmp("hub-raw-home-");
  mkdirSync(join(home, "projects", "p"), { recursive: true });
  const file = join(home, "projects", "p", "s1.jsonl");
  writeFileSync(file, `{"n":1}\n{"n":2,"k":"sk-ant-api03-${"B".repeat(40)}"}\n`);
  const cfg = { node: { harnesses: { claude: { home } } } };
  // Only files the ingester has a cursor for are served.
  const dataDir = tmp("hub-raw-data-");
  const ingested = (...paths: string[]) =>
    saveCursors(join(dataDir, "cursors.json"), {
      ...loadCursors(join(dataDir, "cursors.json")),
      ...Object.fromEntries(paths.map((p) => [p, {} as never])),
    });
  ingested(file);
  const read = (s: Partial<FetchSpec>, c: object = cfg, max?: number) => readRawTranscript(spec(s), c as never, dataDir, max);

  test.skipIf(process.platform !== "linux")("Codex compressed fallback requires a cursor and still redacts", () => {
    const ref = join(home,"archived.jsonl");
    const codex = { node: { harnesses: { codex: { home } } } };
    const spec = { harness: "codex" as const, raw_ref: ref };
    writeFileSync(ref + ".zst", Bun.zstdCompressSync(Buffer.from("test sk-ant-api03-" + "B".repeat(40))));
    expect(read(spec,codex).error).toContain("not a transcript");
    ingested(ref);
    const result = read(spec,codex);
    expect(result.content).toContain("test");
    expect(result.content).not.toContain("B".repeat(40));
    writeFileSync(ref + ".zst", "corrupt");
    expect(read(spec,codex).error).toContain("decompress");
  });

  test.skipIf(process.platform !== "linux")("Codex archived directory requires exact native id", () => {
    const ref = join(home,"sessions","rollout-2026-s7.jsonl");
    const codex = { node: { harnesses: { codex: { home } } } };
    mkdirSync(join(home,"archived_sessions"));
    ingested(ref);
    writeFileSync(join(home,"archived_sessions","rollout-2026-s7.jsonl.zst"), Bun.zstdCompressSync(Buffer.from("archive")));
    expect(read({harness:"codex", native_id:"s7", raw_ref:ref},codex).content).toBe("archive\n");
    expect(read({harness:"codex", native_id:"s8", raw_ref:ref},codex).error).toBeDefined();
  });

  test("serves the transcript inside the harness home, redacted", () => {
    const r = read({ raw_ref: file });
    expect(r.error).toBeUndefined();
    expect(r.content).toContain('{"n":1}');
    expect(r.content).not.toContain("B".repeat(40));
    expect([r.truncated, r.bytes]).toEqual([false, Bun.file(file).size]);
  });

  test("keeps the newest part of a big transcript, from a line start", () => {
    const big = join(home, "projects", "p", "big.jsonl");
    writeFileSync(big, Array.from({ length: 100 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(50) })).join("\n") + "\n");
    ingested(big);
    const r = read({ raw_ref: big }, cfg, 1000);
    expect(r.truncated).toBe(true);
    expect(r.content!.length).toBeLessThanOrEqual(1000);
    expect(r.content!.startsWith('{"i":')).toBe(true);
    expect(r.content).toContain('{"i":99,');
  });

  test("blanks results of tool calls that touched a never-ship path, even when the call is cut off", () => {
    const t = join(home, "projects", "p", "tools.jsonl");
    const call = (id: string, path: string) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: path } }] } });
    const result = (id: string, text: string) =>
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text } ] } });
    const codexCall = JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "shell", arguments: '{"command":["cat","C:\\\\app\\\\.env"]}', call_id: "call_9" } });
    const codexOut = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "call_9", output: "CODEX_SECRET_VALUE" } });
    const pad = JSON.stringify({ type: "assistant", pad: "x".repeat(400) });
    writeFileSync(
      t,
      [call("toolu_1", "/srv/app/.env"), pad, codexCall, codexOut, result("toolu_2", "ordinary file text"), call("toolu_2", "/srv/app/README.md"), result("toolu_1", "DB_SECRET_VALUE")].join("\n") + "\n",
    );
    ingested(t);
    const whole = read({ raw_ref: t });
    expect(whole.content).not.toContain("DB_SECRET_VALUE");
    expect(whole.content).not.toContain("CODEX_SECRET_VALUE");
    expect(whole.content).toContain("ordinary file text");
    expect(whole.content).toContain('"hub_omitted"');
    expect(whole.content).toContain("/srv/app/.env"); // the call itself stays, as in ingestion
    const tail = read({ raw_ref: t }, cfg, 600); // the .env call line is dropped from the tail
    expect(tail.truncated).toBe(true);
    expect(tail.content).not.toContain("/srv/app/.env");
    expect(tail.content).not.toContain("DB_SECRET_VALUE");
  });

  test("refuses anything else the hub might ask for", () => {
    const outside = join(tmp("hub-raw-out-"), "x.jsonl");
    writeFileSync(outside, "secret\n");
    const link = join(home, "projects", "p", "link.jsonl");
    symlinkSync(outside, link);
    mkdirSync(join(home, "projects", ".env"), { recursive: true });
    const envFile = join(home, "projects", ".env", "a.jsonl");
    writeFileSync(envFile, "x\n");
    const notIngested = join(home, "projects", "p", "other.jsonl");
    writeFileSync(notIngested, '{"n":3}\n');
    ingested(outside, link, envFile, join(home, "projects", "p", "gone.jsonl"), "//host/share/x.jsonl");
    const refused = (s: Partial<FetchSpec>, c: object = cfg) => read(s, c).error ?? "";
    expect(refused({ raw_ref: outside })).toContain("not under this node's claude home");
    expect(refused({ raw_ref: link })).toContain("not under this node's claude home");
    expect(refused({ raw_ref: join(home, "..", "x.jsonl") })).toMatch(/refused/);
    expect(refused({ raw_ref: join(home, "settings.json") })).toContain("not a transcript file");
    expect(refused({ raw_ref: "projects/p/s1.jsonl" })).toContain("not a transcript file");
    expect(refused({ raw_ref: "//host/share/x.jsonl" })).toContain("not a transcript file");
    expect(refused({ raw_ref: "\\\\host\\share\\x.jsonl" })).toContain("not a transcript file");
    expect(refused({ raw_ref: notIngested })).toContain("not a transcript this node ingested");
    expect(refused({ raw_ref: envFile })).toContain("never-ship");
    expect(refused({ raw_ref: file, harness: "codex" })).toContain("codex isn't configured");
    expect(refused({ raw_ref: join(home, "projects", "p", "gone.jsonl") })).toContain("no longer exists");
  });

  test("openclaw: rows of the configured db only", () => {
    const dir = tmp("hub-raw-oc-");
    const dbPath = join(dir, "agent.sqlite");
    const db = new Database(dbPath);
    db.run("PRAGMA user_version=19");
    db.run("CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT)");
    db.run(`INSERT INTO transcript_events VALUES ('s9', 2, '{"b":2}'), ('s9', 1, '{"a":1}'), ('other', 1, '{"z":0}')`);
    db.close();
    const oc = { node: { harnesses: { openclaw: { db: dbPath } } } };
    const r = read({ harness: "openclaw", native_id: "s9", raw_ref: `${dbPath}#agent:main:x` }, oc);
    expect(r.content).toBe('{"a":1}\n{"b":2}\n');
    const other = join(dir, "other.sqlite");
    new Database(other).close();
    expect(read({ harness: "openclaw", native_id: "s9", raw_ref: `${other}#k` }, oc).error).toContain("not this node's OpenClaw database");
    expect(read({ harness: "openclaw", native_id: "nope", raw_ref: `${dbPath}#k` }, oc).error).toContain("no transcript rows");
  });
});

function config() {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:1", listen: "127.0.0.1:1" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: { claude: {} } }, laptop: { os: "windows", harnesses: { codex: {} } } },
  });
}

function seededDb() {
  const db = openDb(join(tmp("hub-raw-db-"), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  ingestBatch(
    db,
    "laptop",
    {
      harness: "codex",
      sessions: [{ native_id: "t1", kind: "main", started_at: 1, last_event_at: 1, raw_ref: "C:\\Users\\u\\.codex\\sessions\\t1.jsonl" }],
      events: [{ session_native_id: "t1", seq: 1, ts: 1, role: "user", text: "hi", orig_len: 2, raw_pos: 1 }],
      source_health: { state: "ok" },
    } as never,
    1,
  );
  return db;
}

describe("raw fetch (server side)", () => {
  const T0 = Date.parse("2026-09-25T10:00:00Z");

  test("goes to the owning node only, and finishes once", () => {
    const db = seededDb();
    const f = createFetch(db, "atticpc", "laptop:codex:t1", T0);
    expect(f).toMatchObject({ node: "laptop", state: "queued" });
    expect(claimFetch(db, "atticpc", T0)).toBeNull();
    const claimed = claimFetch(db, "laptop", T0)!;
    expect(claimed).toEqual({ id: f.id, session_id: "laptop:codex:t1", harness: "codex", native_id: "t1", raw_ref: "C:\\Users\\u\\.codex\\sessions\\t1.jsonl" });
    expect(claimFetch(db, "laptop", T0 + 1)).toBeNull(); // leased
    expect(() => finishFetch(db, config(), "atticpc", f.id, { content: "x" }, T0)).toThrow();
    finishFetch(db, config(), "laptop", f.id, { content: '{"a":1}\n', bytes: 8 }, T0 + 2);
    finishFetch(db, config(), "laptop", f.id, { error: "late" }, T0 + 3);
    expect(getFetch(db, f.id, T0 + 4)).toMatchObject({ state: "done", content: '{"a":1}\n', bytes: 8, truncated: false, error: null });
  });

  test("errors, oversized content, unanswered fetches, unknown sessions, retention", () => {
    const db = seededDb();
    const c = config();
    const a = createFetch(db, "atticpc", "laptop:codex:t1", T0);
    claimFetch(db, "laptop", T0);
    expect(finishFetch(db, c, "laptop", a.id, { error: "refused: nope" }, T0)).toMatchObject({ state: "failed", error: "refused: nope" });
    const b = createFetch(db, "atticpc", "laptop:codex:t1", T0);
    claimFetch(db, "laptop", T0);
    finishFetch(db, c, "laptop", b.id, { content: "y".repeat(MAX_RAW_CHARS + 5) }, T0);
    const got = getFetch(db, b.id, T0)!;
    expect([got.truncated, got.content!.length]).toEqual([true, MAX_RAW_CHARS]);
    const quiet = createFetch(db, "atticpc", "laptop:codex:t1", T0);
    expect(getFetch(db, quiet.id, T0 + 121_000)).toMatchObject({ state: "failed" });
    expect(claimFetch(db, "laptop", T0 + 121_000)).toBeNull();
    expect(() => createFetch(db, "atticpc", "laptop:codex:nope", T0)).toThrow("no session");
    createFetch(db, "atticpc", "laptop:codex:t1", T0 + 86_400_001);
    expect(getFetch(db, a.id, T0 + 86_400_001)).toBeNull();
  });

  test("HTTP: request, the node's claim long-poll picks it up, the waiting client gets the content", async () => {
    const db = seededDb();
    const dir = tmp("hub-raw-http-");
    mkdirSync(join(dir, "dist"));
    const server = createServer({ db, config: config(), configVersion: "v", distDir: join(dir, "dist"), port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const token = async (node: string, scopes: string[]) => {
      const { code } = createEnrollCode(db, node, scopes as never, 10);
      const r = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
      return ((await r.json()) as { token: string }).token;
    };
    try {
      const reader = await token("atticpc", ["search"]);
      const laptop = await token("laptop", ["claim"]);
      const h = (t: string) => ({ authorization: `Bearer ${t}` });
      const claiming = fetch(`${base}/v1/jobs/claim?wait=5`, { headers: h(laptop) });
      await Bun.sleep(100);
      const created = await fetch(`${base}/v1/sessions/${encodeURIComponent("laptop:codex:t1")}/raw`, { method: "POST", headers: h(reader) });
      expect(created.status).toBe(201);
      const f = (await created.json()) as RawFetchResponse;
      const claim = (await (await claiming).json()) as ClaimResponse;
      expect(claim.fetch?.id).toBe(f.id);
      const waiting = fetch(`${base}/v1/fetches/${f.id}?wait=5`, { headers: h(reader) });
      await Bun.sleep(100);
      await fetch(`${base}/v1/fetches/${f.id}/finish`, { method: "POST", headers: h(laptop), body: JSON.stringify({ content: "RAW", bytes: 3 }) });
      expect(((await (await waiting).json()) as RawFetchResponse).content).toBe("RAW");
      expect((await fetch(`${base}/v1/fetches/${f.id}/finish`, { method: "POST", headers: h(reader), body: "{}" })).status).toBe(403);
      expect((await fetch(`${base}/v1/sessions/nope/raw`, { method: "POST", headers: h(reader) })).status).toBe(404);
    } finally {
      server.stop(true);
    }
  });
});
