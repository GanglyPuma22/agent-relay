/** Every note on disk is indexed, what isn't is reported, and embeddings outlive what needn't cost them. */
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadCursors, saveCursors } from "../src/agent/cursors.ts";
import { ingestTick, newIngestState, type PostIngestFn } from "../src/agent/ingest.ts";
import { nameNotes, parseFrontMatter } from "../src/agent/sources/markdown.ts";
import type { DiscoverReport } from "../src/agent/sources/types.ts";
import { walkFiles } from "../src/agent/sources/walk.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { ingestBatch, validateIngestBody } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";
import { INGEST_DISCOVER_INTERVAL_MS, TEXT_MAX_CHARS } from "../src/shared/limits.ts";

const realStat = fs.statSync;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "hub-md-all-"));
  const home = join(dir, "notes");
  const dataDir = join(dir, "data");
  mkdirSync(home);
  mkdirSync(dataDir);
  const configure = (redact: object) =>
    writeFileSync(
      join(dataDir, "config-cache.json"),
      JSON.stringify({ config_version: "v1", services: {}, node: { os: "linux", harnesses: { markdown: { home } } }, ingest: {}, redact }),
    );
  configure({});
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const fail = { next: false };
  const posts: IngestBatchRequest[] = [];
  const logs: string[] = [];
  const post: PostIngestFn = async (_url, _token, body) => {
    posts.push(body);
    const checked = validateIngestBody(JSON.parse(JSON.stringify(body)));
    if (fail.next && body.events.length) {
      fail.next = false;
      throw new Error("503");
    }
    if (!checked.ok) throw new Error(checked.error);
    return ingestBatch(db, "n1", checked.batch, Date.now());
  };
  let state = newIngestState();
  let now = 0;
  return {
    home, db, fail, posts, logs, configure,
    cursorsPath: join(dataDir, "cursors.json"),
    restart: () => { state = newIngestState(); },
    tick: () => ingestTick(dataDir, "http://x", "t", () => (now += INGEST_DISCOVER_INTERVAL_MS + 1), (_l, m) => logs.push(m), post, state),
    write: (rel: string, text: string) => {
      const path = join(home, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      const at = new Date(Date.now() + (now += 1000));
      utimesSync(path, at, at);
    },
    /** Files whose text is in the index. */
    indexed: () =>
      (db.query("SELECT DISTINCT s.raw_ref AS r FROM sessions s JOIN events e ON e.session_id = s.id ORDER BY 1").all() as { r: string }[]).map((x) => x.r.slice(home.length + 1)),
    find: (q: string) =>
      (db.query("SELECT DISTINCT s.raw_ref AS r FROM events_fts f JOIN events e ON e.id = f.rowid JOIN sessions s ON s.id = e.session_id WHERE events_fts MATCH ? ORDER BY 1").all(q) as { r: string }[]).map((x) => x.r.slice(home.length + 1)),
    /** Gives every event without one a finished chunk, as the embedding queue would. */
    embed: () => db.exec("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, model, embedded_at) SELECT id, session_id, 0, 1, 'done', 'm', 1 FROM events WHERE id NOT IN (SELECT event_id FROM chunks)"),
    chunks: () => (db.query("SELECT id FROM chunks ORDER BY id").all() as { id: number }[]).map((c) => c.id),
    lastError: () => (db.query("SELECT last_error AS e FROM sources WHERE harness = 'markdown'").get() as { e: string | null }).e,
  };
}

describe("every note is indexed", () => {
  test("more than 2,000 files, at any depth, and new ones push none out", async () => {
    const h = setup();
    for (let i = 0; i < 2_400; i++) h.write(`a/${String(i).padStart(4, "0")}.md`, `# Note ${i}\nbody\n`);
    h.write("a/b/c/d/e/f/g/h/deep.md", "the walrus is deep\n");
    h.write("threads/last.md", "# Last\nthe narwhal comes last in path order\n");
    await h.tick();
    expect(h.indexed().length).toBe(2_402);
    expect(h.find("narwhal")).toEqual(["threads/last.md"]);
    expect(h.find("walrus")).toEqual(["a/b/c/d/e/f/g/h/deep.md"]);
    expect(h.lastError()).toBeNull();

    h.embed();
    const before = h.chunks();
    h.write("a/00.md", "sorts before the rest\n");
    await h.tick();
    expect(h.indexed().length).toBe(2_403);
    expect(h.chunks()).toEqual(before);
  }, 60_000);

  test("notes indexed by an older version are not sent again when the cap goes", async () => {
    const h = setup();
    h.write("a.md", "---\nthread_id: t1\n---\nalpha\n");
    h.write("b.md", "beta\n");
    await h.tick();
    h.embed();
    const before = h.chunks();
    const old = loadCursors(h.cursorsPath);
    for (const c of Object.values(old)) delete (c.cursor as { id?: string }).id; // as the older version wrote them
    saveCursors(h.cursorsPath, old);
    h.restart();
    h.posts.length = 0;
    await h.tick();
    expect(h.posts.flatMap((p) => p.events)).toEqual([]);
    expect(h.chunks()).toEqual(before);
    const ids = Object.values(loadCursors(h.cursorsPath)).map((c) => (c.cursor as { id?: string }).id);
    expect(ids.sort()).toEqual(["b.md", "t1"]);
  });

  test("a note over the size limit is named in the source's last error until it fits", async () => {
    const h = setup();
    h.write("a.md", "alpha\n");
    h.write("huge.md", "x".repeat(1024 * 1024 + 1));
    await h.tick();
    expect(h.lastError()).toContain("huge.md");
    await h.tick();
    h.write("b.md", "beta\n"); // a normal send must not wipe it
    await h.tick();
    expect(h.lastError()).toContain("huge.md");
    expect(h.logs.filter((l) => l.includes("huge.md")).length).toBe(1);
    h.write("huge.md", "small now\n");
    await h.tick();
    expect(h.lastError()).toBeNull();
    expect(h.indexed()).toEqual(["a.md", "b.md", "huge.md"]);
  });

  test("a long section is indexed to its end, and one cut by an older version is sent again", async () => {
    const h = setup();
    const long = `intro\n## Log\n${"filler words here\n".repeat(4_000)}the ocelot is at the end\n## After\nshort\n`;
    h.write("long.md", long);
    await h.tick();
    expect(h.find("ocelot")).toEqual(["long.md"]);

    // What the older version stored: the head of the long section, and a cursor without an id.
    const id = "n1:markdown:long.md";
    h.db.query("DELETE FROM events WHERE session_id = ? AND seq > 2 AND text NOT LIKE 'After%'").run(id);
    h.embed();
    const before = h.chunks();
    const old = loadCursors(h.cursorsPath);
    for (const c of Object.values(old)) delete (c.cursor as { id?: string }).id;
    saveCursors(h.cursorsPath, old);
    expect(h.find("ocelot")).toEqual([]);
    h.restart();
    await h.tick();
    expect(h.find("ocelot")).toEqual(["long.md"]);
    expect(h.chunks()).toEqual(before); // what was there kept its embeddings
    const texts = (h.db.query("SELECT text FROM events WHERE session_id = ? ORDER BY seq").all(id) as { text: string }[]).map((e) => e.text);
    expect(texts.at(-1)).toBe("After\nshort");
    expect(Math.max(...texts.map((t) => t.length))).toBe(TEXT_MAX_CHARS);
  });

  test("a key that crosses the end of a part is not sent", async () => {
    const h = setup();
    const key = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n".repeat(60)}-----END PRIVATE KEY-----`;
    h.write("k.md", `## K\n${"x ".repeat(TEXT_MAX_CHARS / 2 - 200)}\n${key}\n${"y ".repeat(2_000)}\n`);
    await h.tick();
    expect(JSON.stringify(h.posts)).not.toContain("MIIEvQIB");
    expect(h.find("y")).toEqual(["k.md"]);
  });

  test("nor is one that only a configured pattern knows", async () => {
    const h = setup();
    const secret = `acme_${"Q7".repeat(150)}`;
    h.configure({ extra_patterns: ["acme_[A-Za-z0-9]+"] });
    h.write("k.md", `## K\n${"x ".repeat(TEXT_MAX_CHARS / 2 - 130)}${secret}${" y".repeat(2_000)}\n`);
    await h.tick();
    expect(h.find("y")).toEqual(["k.md"]);
    expect(JSON.stringify(h.posts)).not.toContain("Q7Q7");
  });

  test("one file that can't be read doesn't stop the others", async () => {
    const h = setup();
    h.write("a.md", "alpha\n");
    mkdirSync(join(h.home, "b"));
    const stat = spyOn(fs, "statSync").mockImplementation(((p: string, o?: object) => {
      if (String(p).endsWith("bad.md")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return realStat(p, o);
    }) as typeof fs.statSync);
    h.write("b/bad.md", "bad\n");
    try {
      await h.tick();
      await h.tick();
    } finally {
      stat.mockRestore();
    }
    expect(h.indexed()).toEqual(["a.md"]);
    expect(h.lastError()).toContain("EACCES");
  });

  test("text between two horizontal rules is not taken for front matter", () => {
    expect(parseFrontMatter("---\nplain words\n---\nrest\n").body).toContain("plain words");
  });
});

describe("two notes with one thread_id", () => {
  const note = (id: string, text: string) => `---\nthread_id: ${id}\n---\n${text}\n`;

  test("both are found, and stay found when the first is deleted", async () => {
    const h = setup();
    h.write("a.md", note("t1", "the original aardvark"));
    h.write("copy/a.md", note("t1", "the copied badger"));
    await h.tick();
    expect(h.find("aardvark")).toEqual(["a.md"]);
    expect(h.find("badger")).toEqual(["copy/a.md"]);
    h.embed();
    const badger = h.db.query("SELECT c.id AS id FROM chunks c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'copy/a.md'").all();
    rmSync(join(h.home, "a.md"));
    h.restart();
    await h.tick();
    expect(h.indexed()).toEqual(["copy/a.md"]);
    expect(h.chunks()).toEqual((badger as { id: number }[]).map((b) => b.id));
  });

  test("notes that overwrote each other under an older version are both sent again", () => {
    const h = setup();
    h.write("a.md", note("t1", "one"));
    h.write("b.md", note("t1", "two"));
    h.write("c.md", note("t2", "three"));
    const units = ["a.md", "b.md", "c.md"].map((n) => ({ id: join(h.home, n), path: join(h.home, n), root: h.home, kind: "main" as const }));
    const cursors = Object.fromEntries(units.map((u) => [u.id, { cursor: { mtimeMs: 1, size: 1, sha256: "x" } }]));
    expect(nameNotes(units, cursors)).toBe(true);
    expect(Object.keys(cursors)).toEqual([join(h.home, "c.md")]);
    expect(units.map((u) => (u as { nativeId?: string }).nativeId)).toEqual(["t1", "b.md", "t2"]);
  });
});

describe("embeddings are kept", () => {
  test("a notes folder that is suddenly empty drops nothing, and says so", async () => {
    const h = setup();
    h.write("a.md", "alpha\n");
    h.write("t/b.md", "beta\n");
    await h.tick();
    h.embed();
    const before = h.chunks();
    renameSync(h.home, `${h.home}-away`);
    mkdirSync(h.home);
    h.restart();
    await h.tick();
    expect(h.chunks()).toEqual(before);
    expect(h.lastError()).toContain("empty");
    rmSync(h.home, { recursive: true });
    renameSync(`${h.home}-away`, h.home);
    h.posts.length = 0;
    await h.tick();
    expect(h.posts.flatMap((p) => p.events)).toEqual([]);
    expect(h.lastError()).toBeNull();
  });

  test("an empty folder drops nothing even when the agent has forgotten what it sent", async () => {
    const h = setup();
    h.write("a.md", "alpha\n");
    await h.tick();
    rmSync(join(h.home, "a.md"));
    rmSync(h.cursorsPath);
    h.restart();
    await h.tick();
    expect(h.indexed()).toEqual(["a.md"]);
  });

  test("a note with a thread_id keeps them when it moves to another folder", async () => {
    const h = setup();
    h.write("old/a.md", "---\nthread_id: t1\n---\n## One\nfirst\n");
    h.write("b.md", "beta\n");
    await h.tick();
    h.embed();
    const before = h.chunks();
    renameSync(join(h.home, "old"), join(h.home, "new"));
    h.fail.next = true; // the first try doesn't get through
    await h.tick();
    expect(h.chunks()).toEqual(before);
    await h.tick();
    expect(h.indexed()).toEqual(["b.md", "new/a.md"]);
    // Only the facts event changed: it names the file.
    expect(before.filter((c) => !h.chunks().includes(c)).length).toBe(1);
  });

  test("two notes an older agent sends under one id don't fail the batch", () => {
    const h = setup();
    const send = (texts: [number, string][]) =>
      ingestBatch(h.db, "n1", {
        harness: "markdown",
        sessions: ["/a.md", "/b.md"].map((raw_ref) => ({ native_id: "t1", kind: "main" as const, raw_ref, replace_events: true })),
        events: texts.map(([seq, text]) => ({ session_native_id: "t1", seq, ts: 1, role: "assistant" as const, text, orig_len: text.length, raw_pos: seq })),
        source_health: { state: "ok" },
      }, 1);
    send([[0, "a"], [1, "b"], [2, "c"]]);
    send([[0, "x"], [1, "c"], [0, "a"], [1, "b"]]);
    expect(h.db.query("SELECT text FROM events ORDER BY seq").all()).toEqual([{ text: "x" }, { text: "c" }]);
  });

  test("a folder that can't be listed is reported by the walk", () => {
    const errors: string[] = [];
    expect(walkFiles("/nowhere/at/all", () => true, 8, undefined, (dir) => errors.push(dir))).toEqual([]);
    expect(errors).toEqual(["/nowhere/at/all"]);
  });

  test("while a folder can't be read, its notes stay and new ones elsewhere still go in", async () => {
    const h = setup();
    h.write("a.md", "alpha\n");
    h.write("t/b.md", "beta\n");
    await h.tick();
    h.embed();
    const before = h.chunks();
    const { markdownAdapter } = await import("../src/agent/sources/markdown.ts");
    const discover = markdownAdapter.discover;
    // chmod doesn't stop root, which CI and containers often run as.
    markdownAdapter.discover = async (home, ctx?: { dataDir: string; report?: DiscoverReport }) => {
      const units = await discover(home, ctx);
      ctx?.report?.unreadable.push(join(home, "t"));
      return units.filter((u) => !u.id.includes("/t/"));
    };
    try {
      h.write("c.md", "gamma\n");
      await h.tick();
    } finally {
      markdownAdapter.discover = discover;
    }
    expect(h.indexed()).toEqual(["a.md", "c.md", "t/b.md"]);
    expect(h.chunks()).toEqual(before);
    expect(h.lastError()).toContain("could not be read");
    expect(readFileSync(h.cursorsPath, "utf8")).toContain("b.md");
  });

  test("editing one section keeps the others' embeddings, also when they move", async () => {
    const h = setup();
    h.write("a.md", "## One\nfirst\n## Two\nsecond\n## Three\nthird\n");
    await h.tick();
    h.embed();
    const before = h.chunks();
    h.write("a.md", "## New\nzero\n## Three\nthird\n## One\nfirst\n## Two\nsecond, edited\n");
    await h.tick();
    const texts = (h.db.query("SELECT text FROM events ORDER BY seq").all() as { text: string }[]).map((e) => e.text);
    expect(texts.slice(1)).toEqual(["New\nzero", "Three\nthird", "One\nfirst", "Two\nsecond, edited"]);
    expect(h.chunks().length).toBe(3); // facts, One, Three
    expect(before).toEqual(expect.arrayContaining(h.chunks()));
    expect(h.find("second")).toEqual(["a.md"]);
    const { n } = h.db.query("SELECT events_count AS n FROM sources WHERE harness = 'markdown'").get() as { n: number };
    expect(n).toBe(5);
    h.db.exec("INSERT INTO events_fts(events_fts, rank) VALUES('integrity-check', 1)");
  });
});
