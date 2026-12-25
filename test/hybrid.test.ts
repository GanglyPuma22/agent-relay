import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/server/db.ts";
import { normalize, quantize } from "../src/server/embed/quantize.ts";
import { bestPart, cachedEmbedder, createHybridRetrieve, labelShares, VECTOR_MIN_SCORE, type VectorSearcher } from "../src/server/hybrid.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";

type Db = ReturnType<typeof openDb>;
const NOW = Date.parse("2026-09-25T12:00:00Z");
const DAY = 86_400_000;

function seeded(): Db {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-hybrid-test-")), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const long = `${"setup chatter ".repeat(100)}the socket must go offline when the app backgrounds ${"more chatter ".repeat(100)}`;
  const claude: IngestBatchRequest = {
    harness: "claude",
    sessions: [
      { native_id: "note", kind: "main", title: "Notes mobile fixes", started_at: NOW, last_event_at: NOW },
      { native_id: "backup", kind: "main", started_at: NOW, last_event_at: NOW },
    ],
    events: [
      { session_native_id: "note", seq: 1, ts: NOW, role: "user", text: "frames replay after resume", orig_len: 26, raw_pos: 1 },
      { session_native_id: "note", seq: 2, ts: NOW, role: "assistant", text: long, orig_len: long.length, raw_pos: 2 },
      { session_native_id: "backup", seq: 1, ts: NOW - 40 * DAY, role: "user", text: "restic notify on each failed attempt", orig_len: 36, raw_pos: 1 },
    ],
    source_health: { state: "ok" },
  };
  ingestBatch(db, "atticpc", claude, NOW);
  const codex: IngestBatchRequest = {
    harness: "codex",
    sessions: [{ native_id: "lap", kind: "main", title: "Laptop GPU run", started_at: NOW, last_event_at: NOW }],
    events: [{ session_native_id: "lap", seq: 1, ts: NOW, role: "assistant", text: "the socket went offline in the background too", orig_len: 44, raw_pos: 1 }],
    source_health: { state: "ok" },
  };
  ingestBatch(db, "laptop", codex, NOW);
  return db;
}

/** Adds one embedded chunk for an event and returns its id (the vector itself lives in the fake index). */
function chunk(db: Db, sessionId: string, seq: number, start = 0, end?: number): number {
  const e = db.query("SELECT id, length(text) AS len FROM events WHERE session_id = ? AND seq = ?").get(sessionId, seq) as {
    id: number;
    len: number;
  };
  const row = db
    .query(
      `INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, model, embedded_at)
       VALUES (?, ?, ?, ?, 'done', 'm', ?) RETURNING id`,
    )
    .get(e.id, sessionId, start, end ?? e.len, NOW) as { id: number };
  return row.id;
}

function fakeIndex(hits: { chunkId: number; score: number }[]): VectorSearcher & { ks: number[] } {
  const ks: number[] = [];
  return {
    ks,
    size: hits.length,
    search: (_q, k) => {
      ks.push(k);
      return hits.slice(0, k);
    },
  };
}

const unit = async () => new Float32Array([1, 0, 0]);

describe("hybrid retrieval", () => {
  test("finds by meaning what keywords miss, with the chunk as the snippet", async () => {
    const db = seeded();
    const c = chunk(db, "atticpc:claude:note", 2, 1400, 1460);
    const retrieve = createHybridRetrieve({ db, index: fakeIndex([{ chunkId: c, score: 0.8 }]), embedQuery: unit, now: () => NOW });
    const res = await retrieve({ q: "disconnect realtime database while suspended" });
    expect(res.mode).toBe("hybrid");
    expect(res.results.map((r) => r.session_id)).toEqual(["atticpc:claude:note"]);
    const hit = res.results[0]!.hits[0]!;
    expect(hit.seq).toBe(2);
    expect(hit.snippet).not.toContain("«");
    expect(hit.snippet.length).toBeLessThanOrEqual(402);
  });

  test("an event both rankings found beats one only keywords found, and keeps the marked snippet", async () => {
    const db = seeded();
    const note = chunk(db, "atticpc:claude:note", 2, 1400, 1460);
    // keyword "socket offline" matches lap@1 (short, so bm25 ranks it first) and note@2;
    // only note@2 is also a semantic hit
    const keywordOnly = await createHybridRetrieve({ db, index: fakeIndex([]), embedQuery: unit, now: () => NOW })({ q: "socket offline" });
    expect(keywordOnly.results.map((r) => r.session_id)).toEqual(["laptop:codex:lap", "atticpc:claude:note"]);
    const retrieve = createHybridRetrieve({ db, index: fakeIndex([{ chunkId: note, score: 0.9 }]), embedQuery: unit, now: () => NOW });
    const res = await retrieve({ q: "socket offline" });
    expect(res.results.map((r) => r.session_id)).toEqual(["atticpc:claude:note", "laptop:codex:lap"]);
    expect(res.results[0]!.hits[0]!.snippet).toContain("«");
  });

  test("filters bind vector hits too, and a filtered query searches deeper", async () => {
    const db = seeded();
    const lap = chunk(db, "laptop:codex:lap", 1);
    const old = chunk(db, "atticpc:claude:backup", 1);
    const index = fakeIndex([
      { chunkId: lap, score: 0.9 },
      { chunkId: old, score: 0.85 },
    ]);
    const retrieve = createHybridRetrieve({ db, index, embedQuery: unit, now: () => NOW });

    expect((await retrieve({ q: "zzqq", machine: "atticpc" })).results.map((r) => r.session_id)).toEqual(["atticpc:claude:backup"]);
    expect((await retrieve({ q: "zzqq", harness: "codex" })).results.map((r) => r.session_id)).toEqual(["laptop:codex:lap"]);
    expect((await retrieve({ q: "zzqq", since: "7d" })).results.map((r) => r.session_id)).toEqual(["laptop:codex:lap"]);
    await retrieve({ q: "zzqq" });
    expect(index.ks[0]).toBeGreaterThan(index.ks.at(-1)!);
  });

  test("looks inside a found conversation: every passage ranked by meaning, however weak, and only comparable vectors", async () => {
    const db = seeded();
    const store = (id: number, v: number[], model = "m") => {
      const { q, scale } = quantize(normalize(new Float32Array(v)));
      db.query("UPDATE chunks SET vec = ?, scale = ?, model = ? WHERE id = ?").run(new Uint8Array(q.buffer), scale, model, id);
    };
    const [ask, far, near] = [chunk(db, "atticpc:claude:note", 1), chunk(db, "atticpc:claude:note", 2, 0, 600), chunk(db, "atticpc:claude:note", 2, 1400, 1460)];
    store(ask, [0.2, 1]);
    store(far, [0, 1]);
    store(near, [0.5, 1]);
    store(chunk(db, "atticpc:claude:backup", 1), [1, 0], "another");
    store(chunk(db, "laptop:codex:lap", 1), [1, 0]);
    const retrieve = createHybridRetrieve({ db, index: fakeIndex([{ chunkId: ask, score: 0.1 }]), model: "m", embedQuery: async () => new Float32Array([1, 0]), now: () => NOW });
    const res = await retrieve({ q: "zzqq", inside: ["atticpc:claude:note", "atticpc:claude:backup"], hits: 5 });
    // note@2 by its nearer chunk; not the conversation outside, nor the one embedded by another model
    expect(res.results.map((r) => [r.session_id, r.hits.map((h) => h.seq)])).toEqual([["atticpc:claude:note", [2, 1]]]);
    expect(res.results[0]!.hits[0]!.snippet).toContain("the socket must go offline");
    expect((await retrieve({ q: "zzqq", inside: ["atticpc:claude:note"], hits: 1 })).results[0]!.hits.length).toBe(1);
  });

  test("a conversation ranks by several good messages and by its title, not only by its best message", async () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-hybrid-test-")), "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const put = (id: string, title: string | undefined, texts: string[]) =>
      ingestBatch(db, "box", {
        harness: "claude",
        sessions: [{ native_id: id, kind: "main", title, started_at: NOW, last_event_at: NOW }],
        events: texts.map((text, i) => ({ session_native_id: id, seq: i + 1, ts: NOW, role: i === 0 ? ("user" as const) : ("assistant" as const), text, orig_len: text.length, raw_pos: i })),
        source_health: { state: "ok" },
      }, NOW);
    put("passing", "Quarterly numbers", ["valve timing"]);
    put("about", "Garden work", ["valve timing first", "valve timing second round", "valve timing in the third and last round"]);
    put("titled", "Valve timing", ["the timing of a valve comes up here too, in a longer message than the others have"]);
    put("untitled", undefined, ["please fix the valve timing", "a valve and its timing, in a much longer message than any of the others in this test have, so it ranks last"]);
    const order = async (q: string) => (await createHybridRetrieve({ db, index: fakeIndex([]), embedQuery: unit, now: () => NOW })({ q })).results.map((r) => r.session_id.split(":")[2]);
    const got = await order("valve timing");
    expect(got.at(-1)).toBe("passing"); // though its one message is the best single match
    expect(got.slice(0, 2)).toContain("titled");
    // A name is wanted itself: titles and several messages about its other words don't outrank it.
    put("named", undefined, ["ran it", "valve_timing_v2.ts is where the timing of the valve is set, after a rather long introduction to it all"]);
    expect((await order("valve_timing_v2.ts timing"))[0]).toBe("named");
    // The same first request over and over pays once.
    for (let i = 0; i < 12; i++) put(`run${i}`, undefined, [`nightly: check the pump pressure, run ${i}`]);
    const res = await createHybridRetrieve({ db, index: fakeIndex([]), embedQuery: unit, now: () => NOW })({ q: "check pump pressure", limit: 20 });
    expect(res.results.length).toBe(12);
    expect(res.results.filter((r) => r.score > 1.5 / 61).length).toBe(1);
    expect(labelShares(["valve", "timing"], ["Valve timings", "a timing belt", null])).toEqual([1, expect.any(Number), 0]);
  });

  test("the snippet of a passage found by meaning is the part that holds the words searched for", () => {
    const text = `${"setup chatter ".repeat(30)}the socket must go offline when the app backgrounds ${"more chatter ".repeat(20)}`.trim();
    expect(bestPart(text, ["socket", "backgrounds"])).toMatch(/^….*the socket must go offline when the app backgrounds.*…$/);
    expect(bestPart(text, ["nowhere"])).toBe(`${text.slice(0, 400)}…`);
    expect(bestPart("short", ["nowhere"])).toBe("short");
  });

  test("weak neighbors are not matches", async () => {
    const db = seeded();
    const c = chunk(db, "laptop:codex:lap", 1);
    const retrieve = createHybridRetrieve({
      db,
      index: fakeIndex([{ chunkId: c, score: VECTOR_MIN_SCORE - 0.01 }]),
      embedQuery: unit,
      now: () => NOW,
    });
    expect((await retrieve({ q: "zzqq nothing" })).results).toEqual([]);
  });

  test("the cutoff is the search's own, else the configured one, else the default, whatever kind of search it is", async () => {
    const db = seeded();
    db.query("INSERT INTO team_nodes (node, person) VALUES ('atticpc', 'ana'), ('laptop', 'ana')").run();
    db.query("UPDATE sessions SET owner = 'ana'").run();
    const viewer = { person: "ana", node: "laptop", people: '["ana"]', seen: new Set<string>() };
    const index = fakeIndex([
      { chunkId: chunk(db, "atticpc:claude:note", 1), score: VECTOR_MIN_SCORE },
      { chunkId: chunk(db, "atticpc:claude:note", 2), score: 0.4 },
      { chunkId: chunk(db, "atticpc:claude:backup", 1), score: 0 },
    ]);
    // A database with a team has to be told who asks, so the searches without one get a copy that has none.
    const alone = seeded();
    for (const [id, seq] of [["note", 1], ["note", 2], ["backup", 1]] as const) chunk(alone, `atticpc:claude:${id}`, seq);
    for (const [on, kind] of [[alone, {}], [alone, { machine: "atticpc" }], [db, { viewer }]] as const) {
      const found = async (minScore?: number, min_score?: number) => {
        const res = await createHybridRetrieve({ db: on, index, embedQuery: unit, minScore, now: () => NOW })({ q: "zzqq", min_score, ...kind });
        return res.results.reduce((n, r) => n + r.hits.length, 0);
      };
      expect([await found(), await found(0.4), await found(0)]).toEqual([1, 2, 3]);
      expect([await found(0.9, 0.4), await found(0.9, 0), await found(0, 0.63), await found(0.9)]).toEqual([2, 3, 0, 0]);
    }
  });

  test("the cutoff leaves search by words and inside given conversations alone", async () => {
    const db = seeded();
    const c = chunk(db, "atticpc:claude:note", 1);
    const { q, scale } = quantize(normalize(new Float32Array([-1, 0.1])));
    db.query("UPDATE chunks SET vec = ?, scale = ? WHERE id = ?").run(new Uint8Array(q.buffer), scale, c);
    const retrieve = createHybridRetrieve({ db, index: fakeIndex([{ chunkId: c, score: -0.9 }]), embedQuery: async () => new Float32Array([1, 0]), minScore: 1, now: () => NOW });
    expect((await retrieve({ q: "restic", min_score: 1 })).results.map((r) => r.session_id)).toEqual(["atticpc:claude:backup"]);
    expect((await retrieve({ q: "zzqq", min_score: 0 })).results).toEqual([]);
    expect((await retrieve({ q: "zzqq", min_score: 1, inside: ["atticpc:claude:note"] })).results.map((r) => r.session_id)).toEqual(["atticpc:claude:note"]);
  });

  test("a chunk whose event was deleted is skipped", async () => {
    const db = seeded();
    const c = chunk(db, "laptop:codex:lap", 1);
    db.run("DELETE FROM events WHERE session_id = 'laptop:codex:lap'");
    expect(db.query("SELECT COUNT(*) AS n FROM chunks").get()).toEqual({ n: 0 });
    const retrieve = createHybridRetrieve({ db, index: fakeIndex([{ chunkId: c, score: 0.9 }]), embedQuery: unit, now: () => NOW });
    expect((await retrieve({ q: "zzqq" })).results).toEqual([]);
  });

  test("a failing query embedding degrades to keyword-only and is logged once per outage", async () => {
    const db = seeded();
    const c = chunk(db, "laptop:codex:lap", 1);
    const logs: string[] = [];
    let fail = true;
    const retrieve = createHybridRetrieve({
      db,
      index: fakeIndex([{ chunkId: c, score: 0.9 }]),
      embedQuery: async () => {
        if (fail) throw new Error("gemini embed failed: status 429");
        return new Float32Array([1, 0, 0]);
      },
      now: () => NOW,
      log: (m) => logs.push(m),
    });
    const a = await retrieve({ q: "restic" });
    await retrieve({ q: "restic" });
    expect(a.mode).toBe("keyword");
    expect(a.results.map((r) => r.session_id)).toEqual(["atticpc:claude:backup"]);
    expect(logs.length).toBe(1);
    fail = false;
    expect((await retrieve({ q: "restic" })).mode).toBe("hybrid");
    expect(logs.length).toBe(2);
  });

  test("an empty index never embeds the query", async () => {
    const db = seeded();
    let calls = 0;
    const retrieve = createHybridRetrieve({
      db,
      index: fakeIndex([]),
      embedQuery: async () => {
        calls++;
        return new Float32Array([1]);
      },
      now: () => NOW,
    });
    expect((await retrieve({ q: "restic" })).mode).toBe("keyword");
    expect(calls).toBe(0);
  });
});

describe("cachedEmbedder", () => {
  test("reuses recent queries and evicts the least recently used", async () => {
    const seen: string[] = [];
    const embed = cachedEmbedder(async (q) => {
      seen.push(q);
      return new Float32Array([seen.length]);
    }, 2);
    await embed("a");
    await embed(" a ");
    await embed("b");
    await embed("a"); // refreshes a
    await embed("c"); // evicts b
    await embed("a");
    await embed("b");
    expect(seen).toEqual(["a", "b", "c", "b"]);
  });

  test("a failed embedding is not cached", async () => {
    let n = 0;
    const embed = cachedEmbedder(async () => {
      if (++n === 1) throw new Error("boom");
      return new Float32Array([1]);
    });
    await expect(embed("x")).rejects.toThrow("boom");
    expect(await embed("x")).toEqual(new Float32Array([1]));
  });
});
