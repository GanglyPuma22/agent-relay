import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareStored, defaultQueriesPath, evaluate, formatCompare, parseKs, run, type CompareReport } from "../src/cli/embed.ts";
import { evalQuery, parseQuerySet, rankSessions, scoreStats, summarize, type EvalQuery } from "../src/server/embed/eval.ts";
import { normalize, quantize } from "../src/server/embed/quantize.ts";

const q = (id: string, expected: string[], reviewed = true): EvalQuery => ({ id, q: id, expected, reviewed });

describe("eval metrics", () => {
  test("sessions take their best chunk's score", () => {
    const sess: Record<number, string> = { 1: "a", 2: "b", 3: "a", 4: "c" };
    const ranked = rankSessions(
      [
        { chunkId: 1, score: 0.5 },
        { chunkId: 2, score: 0.7 },
        { chunkId: 3, score: 0.9 },
        { chunkId: 4, score: 0.6 },
        { chunkId: 99, score: 1 },
      ],
      (id) => sess[id],
    );
    expect(ranked).toEqual([
      { session: "a", score: 0.9 },
      { session: "b", score: 0.7 },
      { session: "c", score: 0.6 },
    ]);
  });

  test("recall@k, reciprocal rank and scores for one query", () => {
    const ranked = [
      { session: "x", score: 0.9 },
      { session: "a", score: 0.8 },
      { session: "y", score: 0.7 },
      { session: "z", score: 0.6 },
      { session: "w", score: 0.55 },
      { session: "b", score: 0.5 },
    ];
    const r = evalQuery(q("q1", ["a", "b", "missing"]), ranked, [1, 5, 10]);
    expect(r.first_rank).toBe(2);
    expect(r.reciprocal_rank).toBe(0.5);
    expect(r.recall).toEqual({ "@1": 0, "@5": 1 / 3, "@10": 2 / 3 });
    expect(r.top1_score).toBe(0.9);
    expect(r.expected_scores).toEqual([0.8, 0.5, null]);
    expect(r.best_other_score).toBe(0.9);
  });

  test("a query with no expected session ranked scores zero", () => {
    const r = evalQuery(q("q", ["a"]), [{ session: "x", score: 0.4 }], [1]);
    expect(r).toMatchObject({ first_rank: null, reciprocal_rank: 0, recall: { "@1": 0 } });
  });

  test("summary: means, MRR, quantiles, share above min_score", () => {
    const queries = [q("q1", ["a"]), q("q2", ["b"], false)];
    const results = [
      evalQuery(queries[0]!, [{ session: "a", score: 0.8 }], [1, 5]),
      evalQuery(queries[1]!, [{ session: "x", score: 0.7 }, { session: "y", score: 0.65 }, { session: "b", score: 0.5 }], [1, 5]),
    ];
    const s = summarize("m", queries, results, [1, 5], 0.62);
    expect(s.recall).toEqual({ "@1": 0.5, "@5": 1 });
    expect(s.mrr).toBeCloseTo((1 + 1 / 3) / 2);
    expect(s.unreviewed).toBe(1);
    expect(s.expected_above_min_score).toBe(0.5);
    expect(s.scores.top1).toMatchObject({ n: 2, min: 0.7, max: 0.8 });
  });

  test("score stats use nearest-rank quantiles", () => {
    expect(scoreStats([5, 1, 4, 2, 3, 6, 7, 8, 9, 10])).toEqual({ n: 10, min: 1, p10: 1, p50: 5, p90: 9, max: 10 });
    expect(scoreStats([])).toEqual({ n: 0, min: null, p10: null, p50: null, p90: null, max: null });
  });

  test("query set parsing", () => {
    expect(parseQuerySet({ queries: [{ id: "a", q: "x", expected: ["s"], reviewed: true }] })).toEqual([{ id: "a", q: "x", expected: ["s"], reviewed: true }]);
    expect(() => parseQuerySet({ queries: [] })).toThrow();
    expect(() => parseQuerySet({ queries: [{ id: "a", q: "", expected: [] }] })).toThrow();
    expect(() => parseQuerySet({ queries: [{ id: "a", q: "x", expected: ["s"] }, { id: "a", q: "y", expected: ["s"] }] })).toThrow(/twice/);
    expect(parseKs("10,1,5,5")).toEqual([1, 5, 10]);
    expect(parseKs("0")).toBeUndefined();
  });

  test("queries with no expected session are rejected", () => {
    expect(() => parseQuerySet({ queries: [{ id: "a", q: "x", expected: [] }] })).toThrow(/non-empty/);
    expect(() => parseQuerySet({ queries: [{ id: "a", q: "x", expected: [""] }] })).toThrow(/non-empty/);
  });

  test("the committed example parses and holds no real ids", async () => {
    const { parse } = await import("yaml");
    const text = await Bun.file(new URL("../experiments/embed-eval/queries.example.yaml", import.meta.url)).text();
    const set = parseQuerySet(parse(text));
    expect(set.length).toBeGreaterThan(0);
    for (const q of set) for (const e of q.expected) expect(e).toMatch(/:0{8}-0{4}-0{4}-0{4}-0{11}[0-9]$/);
  });

  test("the real query set defaults to the data dir, not the repo", () => {
    const prev = process.env.HUB_DATA_DIR;
    process.env.HUB_DATA_DIR = "/tmp/hub-data-x";
    try {
      expect(defaultQueriesPath()).toBe("/tmp/hub-data-x/embed-eval/queries.yaml");
    } finally {
      if (prev === undefined) delete process.env.HUB_DATA_DIR;
      else process.env.HUB_DATA_DIR = prev;
    }
  });
});

describe("evaluate against a database", () => {
  function db(path = ":memory:"): Database {
    const d = new Database(path);
    d.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, kind TEXT)");
    d.run("CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, orig_len INTEGER)");
    d.run("CREATE TABLE chunks (id INTEGER PRIMARY KEY, event_id INTEGER, session_id TEXT, status TEXT, model TEXT, vec BLOB, scale REAL)");
    const add = (id: number, session: string, v: number[], model = "m1") => {
      const { q, scale } = quantize(normalize(new Float32Array(v)));
      d.query("INSERT INTO chunks VALUES (?, 0, ?, 'done', ?, ?, ?)").run(id, session, model, new Uint8Array(q.buffer), scale);
    };
    add(1, "s-red", [1, 0, 0]);
    add(2, "s-green", [0, 1, 0]);
    add(3, "s-blue", [0, 0, 1]);
    add(4, "s-red", [0.9, 0.1, 0], "m2");
    return d;
  }
  const doc = { queries: [{ id: "red", q: "red", expected: ["s-red"] }, { id: "blue", q: "blue", expected: ["s-blue"] }] };
  const embed = async (_m: string, texts: string[]) => texts.map((t) => normalize(new Float32Array(t === "red" ? [1, 0.2, 0] : [0, 0.3, 1])));

  test("scores the model's stored vectors and reports coverage", async () => {
    const out = await evaluate(db(), { model: "m1", dims: 3, queriesDoc: doc, ks: [1], minScore: 0.5 }, embed);
    expect(out.coverage).toEqual({ done: 3, total: 4 });
    expect(out.summary!.recall["@1"]).toBe(1);
    expect(out.summary!.mrr).toBe(1);
  });

  test("a model with no stored vectors stops with a reason and embeds nothing", async () => {
    let calls = 0;
    const out = await evaluate(db(), { model: "candidate", dims: 3, queriesDoc: doc, ks: [1], minScore: 0.5 }, async (m, t) => {
      calls++;
      return embed(m, t);
    });
    expect(out.error).toContain("no stored");
    expect(calls).toBe(0);
  });

  test("hub embed eval counts with the configured min_score, else gemini's 0.62 or no cutoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-embed-eval-"));
    const [path, yaml, queries] = [join(dir, "hub.sqlite"), join(dir, "hub.yaml"), join(dir, "queries.yaml")];
    db(path).close();
    writeFileSync(queries, JSON.stringify(doc));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const gemini = { provider: "gemini", model: "m1", dims: 3 };
      const other = { provider: "openai-compatible", base_url: "https://gateway.example/v1", model: "m1", dims: 3, key_env: "K" };
      for (const [embedConfig, min] of [[gemini, 0.62], [{ ...gemini, min_score: 0.3 }, 0.3], [other, 0], [{ ...other, min_score: 0.4 }, 0.4]] as const) {
        writeFileSync(yaml, JSON.stringify({
          version: 1,
          services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
          auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
          nodes: {},
          embed: embedConfig,
        }));
        expect(await run(["eval", "--json", "--db", path, "--config", yaml, "--queries", queries], { embed })).toBe(0);
        expect(JSON.parse(log.mock.lastCall![0]).min_score).toBe(min);
      }
    } finally {
      log.mockRestore();
    }
  });
});

describe("compare stored vectors with a new id", () => {
  const DIMS = 16;
  /** A made-up embedding that depends on the text alone; `drift` bends it, as another model would. */
  function vectorOf(text: string, drift = 0): Float32Array {
    const v = new Float32Array(DIMS);
    for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) * 31 + i * 7) % DIMS]! += 1 - ((text.charCodeAt(i) + i) % 3);
    for (let d = 0; d < DIMS; d++) v[d]! += drift * (d % 2 ? 5 : -5);
    return normalize(v);
  }
  function db(texts: string[], model = "gemini-embedding-2-preview", path = ":memory:"): Database {
    const d = new Database(path);
    d.run("CREATE TABLE events (id INTEGER PRIMARY KEY, text TEXT)");
    d.run("CREATE TABLE chunks (id INTEGER PRIMARY KEY, event_id INTEGER, start_pos INTEGER, end_pos INTEGER, status TEXT, model TEXT, vec BLOB, scale REAL, embedded_at INTEGER)");
    texts.forEach((t, i) => {
      const at = "🚀 skip this: ";
      const { q, scale } = quantize(vectorOf(t));
      d.query("INSERT INTO events VALUES (?, ?)").run(i + 1, at + t);
      d.query("INSERT INTO chunks VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?)").run((i + 1) * 3, i + 1, at.length, at.length + t.length, model, new Uint8Array(q.buffer), scale, Date.UTC(2026, i < texts.length / 2 ? 9 : 11, 5));
    });
    return d;
  }
  const texts = Array.from({ length: 40 }, (_, i) => `note ${i}: ${"abcdefghij".slice(i % 7)} ${i * i * 977}`);
  const opts = { current: "gemini-embedding-2-preview", model: "gemini-embedding-2", dims: DIMS, sample: 10 };

  test("the same vectors match, spread over the whole index, on the exact stored text", async () => {
    const asked: string[] = [];
    const r = (await compareStored(db(texts), opts, async (model, ts) => {
      expect(model).toBe("gemini-embedding-2");
      asked.push(...ts);
      return ts.map((t) => vectorOf(t));
    })) as CompareReport;
    expect(r).toMatchObject({ match: true, sampled: 10, low: [] });
    expect(r.lowest).toBeGreaterThan(0.99);
    expect(asked[0]).toBe(texts[0]!);
    expect(asked.at(-1)).toBe(texts.at(-1)!);
    expect(r.months.map((m) => [m.month, m.texts])).toEqual([["2026-10", 5], ["2026-12", 5]]);
    expect(r.different_texts_median!).toBeLessThan(0.9);
    expect(formatCompare(r).at(-1)).toStartWith("MATCH");
  });

  test("another model's vectors, or one text that moved, is no match and names the chunks", async () => {
    const other = (await compareStored(db(texts), opts, async (_m, ts) => ts.map((t) => vectorOf(t, 1)))) as CompareReport;
    expect(other.match).toBe(false);
    const one = (await compareStored(db(texts), opts, async (_m, ts) => ts.map((t) => vectorOf(t, t === texts[0] ? 1 : 0)))) as CompareReport;
    expect(one).toMatchObject({ match: false, low: [{ chunk: 3 }] });
    expect(formatCompare(one).at(-1)).toContain("don't switch. Lowest chunks: 3 (");
  });

  test("close is not enough, and after the switch the old vectors are still the ones checked", async () => {
    // Well above two different texts, but not the same vector.
    const near = (await compareStored(db(texts), opts, async (_m, ts) => ts.map((t) => vectorOf(t, 0.08)))) as CompareReport;
    expect(near.median).toBeGreaterThan(0.9);
    expect(near.match).toBe(false);
    // The id in use is the new one now, and nothing is stored under it yet.
    const after = (await compareStored(db(texts), { ...opts, current: "gemini-embedding-2" }, async (_m, ts) => ts.map((t) => vectorOf(t)))) as CompareReport;
    expect(after).toMatchObject({ match: true, sampled: 10 });
  });

  test("nothing stored for the current model is an error, before anything is embedded", async () => {
    const none = await compareStored(db(texts, "something-else"), opts, async () => { throw new Error("embedded"); });
    expect(none).toEqual({ error: "no stored 16-d vectors for gemini-embedding-2-preview" });
  });

  test("hub embed compare: exit codes, and it never writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-embed-compare-"));
    const path = join(dir, "hub.sqlite");
    db(texts, undefined, path).close();
    const yaml = join(dir, "hub.yaml");
    writeFileSync(
      yaml,
      `version: 1
services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } }
auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }
nodes: {}
embed: { provider: gemini, model: gemini-embedding-2-preview, dims: ${DIMS}, key_env: GEMINI_API_KEY }
`,
    );
    const bytes = readFileSync(path);
    const args = ["compare", "--db", path, "--config", yaml, "--model", "gemini-embedding-2"];
    const quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
    try {
      const tasks: string[] = [];
      expect(await run(args, { embed: async (_m, ts, task) => (tasks.push(task), ts.map((t) => vectorOf(t))) })).toBe(0);
      expect(tasks).toEqual(["RETRIEVAL_DOCUMENT"]);
      expect(await run(args, { embed: async (_m, ts) => ts.map((t) => vectorOf(t, 1)) })).toBe(1);
      expect(await run([...args, "--sample", "0"])).toBe(2);
      expect(await run(args.slice(0, -2))).toBe(2);
    } finally {
      for (const s of quiet) s.mockRestore();
    }
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });
});
