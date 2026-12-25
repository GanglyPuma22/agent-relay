import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCursors } from "../src/agent/cursors.ts";
import { ingestTick, newIngestState, postIngestBatch } from "../src/agent/ingest.ts";
import { readRawTranscript } from "../src/agent/rawfetch.ts";
import { markdownAdapter, parseFrontMatter } from "../src/agent/sources/markdown.ts";
import { loadConfig } from "../src/config/load.ts";
import { DISPATCH_HARNESSES } from "../src/config/schema.ts";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { VectorIndex } from "../src/server/embed/vector.ts";
import { createHybridRetrieve } from "../src/server/hybrid.ts";
import { ingestBatch, validateIngestBody } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { INGEST_DISCOVER_INTERVAL_MS } from "../src/shared/limits.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "markdown");
const LIMITS = { maxChars: 1_000_000 };

function copyFixtures(): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-md-home-"));
  cpSync(FIXTURES, dir, { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "NOTES.md"), "# git internals\n");
  mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "x", "README.md"), "# dep\n");
  return dir;
}

describe("markdown adapter", () => {
  test("parseFrontMatter reads scalars and lists", () => {
    const { meta, body } = parseFrontMatter("---\na: 1\nb: [x, 'y z']\nc: \"q\"  # note\n---\nhello\n");
    expect(meta).toEqual({ a: "1", b: ["x", "y z"], c: "q" });
    expect(body).toBe("hello\n");
    expect(parseFrontMatter("no front matter").meta).toEqual({});
  });

  test("discover lists *.md files, skipping .git and node_modules", async () => {
    const home = copyFixtures();
    const units = await markdownAdapter.discover(home);
    expect(units.map((u) => u.id.slice(home.length + 1)).sort()).toEqual(["plans/untitled-plan.md", "threads/search-ranking.md"]);
    expect(units[0]!.kind).toBe("main");
    expect(markdownAdapter.isKnownVersion("anything")).toBe(true);
  });

  test("read emits one session with front-matter facts and one event per section", async () => {
    const home = copyFixtures();
    const units = await markdownAdapter.discover(home);
    const unit = units.find((u) => u.id.endsWith("search-ranking.md"))!;
    const r = await markdownAdapter.read(unit, undefined, LIMITS);
    const s = r.sessions[0]!;
    expect(s).toMatchObject({
      native_id: "cmsg_fixture_001",
      kind: "main",
      title: "Search ranking",
      started_at: Date.parse("2026-10-14T05:00:00Z"),
      last_event_at: Date.parse("2026-10-14T06:30:00Z"),
      raw_ref: unit.id,
      cwd: home,
      replace_events: true,
    });
    expect(r.events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(r.events.every((e) => e.role === "assistant" && e.session_native_id === "cmsg_fixture_001")).toBe(true);
    expect(r.events[0]!.text).toContain("state: working");
    expect(r.events[0]!.text).toContain("prs: 118, 120");
    expect(r.events[1]!.text).toBe("Ask\nTune how the title matches count in the ranking.");
    expect(r.events[3]!.text).toContain("## not a heading inside a fence");
    expect(r.events[4]!.text.startsWith("Next steps\n")).toBe(true);
  });

  test("without front matter: id is the relative path, title the first heading", async () => {
    const home = copyFixtures();
    const unit = (await markdownAdapter.discover(home)).find((u) => u.id.endsWith("untitled-plan.md"))!;
    const r = await markdownAdapter.read(unit, undefined, LIMITS);
    expect(r.sessions[0]!.native_id).toBe("plans/untitled-plan.md");
    expect(r.sessions[0]!.title).toBe("Page layout plan");
    expect(r.events.some((e) => e.text.startsWith("Zones\n"))).toBe(true);
  });

  test("an unchanged file sends nothing, a touched one only moves the cursor", async () => {
    const home = copyFixtures();
    const unit = (await markdownAdapter.discover(home)).find((u) => u.id.endsWith("search-ranking.md"))!;
    const first = await markdownAdapter.read(unit, undefined, LIMITS);
    const same = await markdownAdapter.read(unit, first.nextCursor, LIMITS);
    expect(same.sessions).toEqual([]);
    expect(same.events).toEqual([]);
    const later = new Date(Date.now() + 60_000);
    utimesSync(unit.id, later, later);
    const touched = await markdownAdapter.read(unit, first.nextCursor, LIMITS);
    expect(touched.events).toEqual([]);
    expect(touched.nextCursor).not.toEqual(first.nextCursor);
  });

  test("a file that does not fit the remaining budget is deferred whole", async () => {
    const home = copyFixtures();
    const unit = (await markdownAdapter.discover(home))[0]!;
    const r = await markdownAdapter.read(unit, undefined, { maxChars: 10 });
    expect(r.events).toEqual([]);
    expect(r.nextCursor).toBeUndefined();
  });
});

describe("markdown ingest end to end", () => {
  test("a rewritten file replaces the session's old events on the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-md-e2e-"));
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    const db = openDb(join(dir, "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const cfg: HubConfig = {
      version: 1,
      services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
      auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
      nodes: { atticpc: { os: "linux", harnesses: {} } },
    };
    const server = createServer({ db, config: cfg, configVersion: "v1", distDir, port: 0 });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const { code } = createEnrollCode(db, "atticpc", ["ingest"], 10);
    const enrolled = (await (
      await fetch(`${baseUrl}/v1/enroll`, {
        method: "POST",
        body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
      })
    ).json()) as { token: string };

    const home = copyFixtures();
    const dataDir = mkdtempSync(join(tmpdir(), "hub-md-data-"));
    writeFileSync(
      join(dataDir, "config-cache.json"),
      JSON.stringify({
        config_version: "v1",
        services: {},
        node: { os: "linux", harnesses: { markdown: { home } } },
        ingest: { backfill_days: 1 },
        redact: { extra_patterns: [], never_ship_paths: [] },
      }),
    );
    const tick = () => ingestTick(dataDir, baseUrl, enrolled.token, Date.now, () => {}, postIngestBatch);
    const texts = (id: string) =>
      (db.query("SELECT text FROM events WHERE session_id = ? ORDER BY seq").all(id) as { text: string }[]).map((e) => e.text);
    const ftsHits = (q: string) => (db.query("SELECT COUNT(*) AS n FROM events_fts WHERE events_fts MATCH ?").get(q) as { n: number }).n;
    const id = "atticpc:markdown:cmsg_fixture_001";

    await tick();
    expect(texts(id).length).toBe(5);
    expect(ftsHits("stemmer")).toBe(1);
    expect((db.query("SELECT COUNT(*) AS n FROM sessions WHERE harness = 'markdown'").get() as { n: number }).n).toBe(2);

    await tick(); // unchanged: nothing resent
    expect(texts(id).length).toBe(5);

    const path = join(home, "threads", "search-ranking.md");
    writeFileSync(
      path,
      "---\nthread_id: cmsg_fixture_001\ntitle: Search ranking (done)\nstate: done\nlast_activity: 2026-10-15T09:00:00Z\n---\n\n## Where it stands\nShipped; the synonyms now count.\n",
    );
    const later = new Date(Date.now() + 60_000);
    utimesSync(path, later, later);
    await tick();

    const after = texts(id);
    expect(after.length).toBe(2);
    expect(after[1]).toContain("synonyms now count");
    expect(ftsHits("stemmer")).toBe(0);
    expect(ftsHits("synonyms")).toBe(1);
    expect((db.query("SELECT title FROM sessions WHERE id = ?").get(id) as { title: string }).title).toBe("Search ranking (done)");
    server.stop(true);
  });
});

describe("markdown config", () => {
  function yaml(extra: string, md = "{ home: ~/code/digests, label: example }"): string {
    const dir = mkdtempSync(join(tmpdir(), "hub-md-cfg-"));
    const path = join(dir, "hub.yaml");
    writeFileSync(
      path,
      `version: 1
services:
  hub: { url: "https://example.com", listen: "127.0.0.1:7440" }
auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }
nodes:
  atticpc:
    os: linux
    harnesses:
      claude: { home: ~/.claude }
      markdown: ${md}
${extra}`,
    );
    return path;
  }

  test("markdown is accepted as a node harness but is not a dispatch harness", () => {
    expect(loadConfig(yaml("")).config.nodes.atticpc!.harnesses.markdown).toBeDefined();
    expect((DISPATCH_HARNESSES as readonly string[]).includes("markdown")).toBe(false);
  });

  test("atticpc:markdown is rejected as a target", () => {
    expect(() => loadConfig(yaml("targets:\n  \"atticpc:markdown\": {}\n"))).toThrow(/harness must be one of/);
  });

  test("markdown needs a home and rejects unknown keys", () => {
    expect(() => loadConfig(yaml("", "{ label: x }"))).toThrow(/markdown/);
    expect(() => loadConfig(yaml("", "{ home: /x, extra: 1 }"))).toThrow(/markdown/);
  });
});

describe("markdown replace and prune on the server", () => {
  function freshDb() {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-md-db-")), "hub.sqlite"));
    migrate(db, MIGRATIONS);
    return db;
  }
  const ev = (id: string, seq: number, text: string) => ({
    session_native_id: id, seq, ts: 1, role: "assistant" as const, text, orig_len: text.length, raw_pos: seq,
  });
  const batch = (id: string, ref: string, texts: string[], extra: object = {}) => ({
    harness: "markdown" as const,
    sessions: [{ native_id: id, kind: "main" as const, raw_ref: ref, replace_events: true }],
    events: texts.map((t, i) => ev(id, i, t)),
    source_health: { state: "ok" as const },
    ...extra,
  });
  const count = (db: ReturnType<typeof freshDb>) =>
    (db.query("SELECT events_count AS n FROM sources WHERE node='n1' AND harness='markdown'").get() as { n: number }).n;

  test("replacing keeps the source event count equal to the stored events", () => {
    const db = freshDb();
    ingestBatch(db, "n1", batch("a", "/h/a.md", ["one", "two", "three"]), 1);
    expect(count(db)).toBe(3);
    ingestBatch(db, "n1", batch("a", "/h/a.md", ["uno"]), 2);
    expect(count(db)).toBe(1);
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(1);
  });

  test("replace_events is ignored for other harnesses", () => {
    const db = freshDb();
    const b = { ...batch("a", "/x", ["one", "two"]), harness: "claude" as const };
    ingestBatch(db, "n1", b, 1);
    ingestBatch(db, "n1", { ...b, events: [ev("a", 0, "changed")] }, 2);
    expect((db.query("SELECT text FROM events WHERE seq = 0").get() as { text: string }).text).toBe("one");
  });

  test("markdown_live_refs drops sessions of vanished files, only this node's markdown ones", () => {
    const db = freshDb();
    ingestBatch(db, "n1", batch("a", "/h/a.md", ["alpha"]), 1);
    ingestBatch(db, "n1", batch("b", "/h/b.md", ["beta"]), 1);
    ingestBatch(db, "n2", batch("c", "/h/b.md", ["gamma"]), 1);
    ingestBatch(db, "n1", { ...batch("z", "/h/z.jsonl", ["zeta"]), harness: "claude" as const }, 1);
    ingestBatch(db, "n1", { harness: "markdown", sessions: [], events: [], source_health: { state: "ok" }, markdown_live_refs: ["/h/a.md"] }, 2);
    const ids = (db.query("SELECT id FROM sessions ORDER BY id").all() as { id: string }[]).map((r) => r.id);
    expect(ids).toEqual(["n1:claude:z", "n1:markdown:a", "n2:markdown:c"]);
    expect((db.query("SELECT COUNT(*) AS n FROM events_fts WHERE events_fts MATCH 'beta'").get() as { n: number }).n).toBe(0);
    expect(count(db)).toBe(1);
  });

  test("validateIngestBody keeps markdown_live_refs only for the markdown harness", () => {
    const base = { sessions: [], events: [], markdown_live_refs: ["/a.md"] };
    expect((validateIngestBody({ ...base, harness: "markdown" }) as { batch: { markdown_live_refs?: string[] } }).batch.markdown_live_refs).toEqual(["/a.md"]);
    expect((validateIngestBody({ ...base, harness: "claude" }) as { batch: { markdown_live_refs?: string[] } }).batch.markdown_live_refs).toBeUndefined();
  });
});

describe("live vector index", () => {
  test("VectorIndex.remove drops chunks from search", () => {
    const idx = new VectorIndex(2);
    idx.add(1, Int8Array.of(100, 0), 0.01);
    idx.add(2, Int8Array.of(0, 100), 0.01);
    idx.add(3, Int8Array.of(100, 0), 0.01);
    expect(idx.remove([1, 99])).toBe(1);
    expect(idx.size).toBe(2);
    expect(idx.search(Float32Array.of(1, 0), 5).map((h) => h.chunkId).sort()).toEqual([2, 3]);
  });

  test("search evicts vectors whose chunk rows were deleted by a replace", async () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-md-vec-")), "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const mk = (text: string) => ({
      harness: "markdown" as const,
      sessions: [{ native_id: "a", kind: "main" as const, raw_ref: "/h/a.md", replace_events: true, last_event_at: Date.now() }],
      events: [{ session_native_id: "a", seq: 0, ts: Date.now(), role: "assistant" as const, text, orig_len: text.length, raw_pos: 0 }],
      source_health: { state: "ok" as const },
    });
    ingestBatch(db, "n1", mk("the old digest about stemmers"), 1);
    const e = db.query("SELECT id FROM events").get() as { id: number };
    const c = db
      .query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, model, embedded_at) VALUES (?, 'n1:markdown:a', 0, 10, 'done', 'm', 1) RETURNING id")
      .get(e.id) as { id: number };
    const index = new VectorIndex(2);
    index.add(c.id, Int8Array.of(100, 0), 0.01);

    ingestBatch(db, "n1", mk("the new digest about synonyms"), 2); // trigger removes the chunk row
    expect(index.size).toBe(1); // still in memory

    const retrieve = createHybridRetrieve({ db, index, embedQuery: async () => Float32Array.of(1, 0) });
    const res = await retrieve({ q: "zzzz-no-keyword-match" } as never);
    expect(index.size).toBe(0);
    expect(JSON.stringify(res)).not.toContain("stemmers");
  });
});

describe("markdown agent: vanished files and raw fetch", () => {
  test("a deleted digest is pruned from the server and its cursor dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-md-prune-"));
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    const db = openDb(join(dir, "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const cfg: HubConfig = {
      version: 1,
      services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
      auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
      nodes: { atticpc: { os: "linux", harnesses: {} } },
    };
    const server = createServer({ db, config: cfg, configVersion: "v1", distDir, port: 0 });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const { code } = createEnrollCode(db, "atticpc", ["ingest"], 10);
    const { token } = (await (
      await fetch(`${baseUrl}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }) })
    ).json()) as { token: string };
    const home = copyFixtures();
    const dataDir = mkdtempSync(join(tmpdir(), "hub-md-prune-data-"));
    writeFileSync(
      join(dataDir, "config-cache.json"),
      JSON.stringify({ config_version: "v1", services: {}, node: { os: "linux", harnesses: { markdown: { home } } }, ingest: {}, redact: {} }),
    );
    const state = newIngestState();
    let t = 0;
    const tick = () => ingestTick(dataDir, baseUrl, token, () => (t += INGEST_DISCOVER_INTERVAL_MS + 1), () => {}, postIngestBatch, state);

    await tick();
    expect((db.query("SELECT COUNT(*) AS n FROM sessions WHERE harness='markdown'").get() as { n: number }).n).toBe(2);
    rmSync(join(home, "plans", "untitled-plan.md"));
    await tick();
    const left = db.query("SELECT raw_ref FROM sessions WHERE harness='markdown'").all() as { raw_ref: string }[];
    expect(left.map((r) => r.raw_ref)).toEqual([join(home, "threads", "search-ranking.md")]);
    expect((db.query("SELECT COUNT(*) AS n FROM events_fts WHERE events_fts MATCH 'header'").get() as { n: number }).n).toBe(0);
    const cursors = JSON.parse(readFileSync(join(dataDir, "cursors.json"), "utf8"));
    expect(Object.keys(cursors)).toEqual([join(home, "threads", "search-ranking.md")]);
    server.stop(true);
  });

  test("readRawTranscript serves a markdown digest from the configured home only", () => {
    const home = copyFixtures();
    const other = copyFixtures();
    const dataDir = mkdtempSync(join(tmpdir(), "hub-md-raw-"));
    const file = join(home, "threads", "search-ranking.md");
    const outside = join(other, "threads", "search-ranking.md");
    saveCursors(join(dataDir, "cursors.json"), { [file]: { cursor: {} }, [outside]: { cursor: {} } });
    const cfg = { node: { harnesses: { markdown: { home } } } } as never;
    const spec = (raw_ref: string) => ({ id: "fabc234", session_id: "s", harness: "markdown" as const, native_id: "x", raw_ref });
    const ok = readRawTranscript(spec(file), cfg, dataDir);
    expect(ok.error).toBeUndefined();
    expect(ok.content).toContain("Tune how the title matches");
    expect(readRawTranscript(spec(outside), cfg, dataDir).error).toContain("not under");
    expect(readRawTranscript(spec(join(home, "x.txt")), cfg, dataDir).error).toBeDefined();
  });
});
