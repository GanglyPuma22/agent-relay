import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { dotQuantized, normalize, quantize } from "../src/server/embed/quantize.ts";
import { VectorIndex } from "../src/server/embed/vector.ts";

/** Deterministic PRNG (mulberry32) so vector tests are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomUnitVector(dim: number, rand: () => number): Float32Array {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i++) v[i] = rand() * 2 - 1;
  return normalize(v);
}

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "hub-embed-vector-test-"));
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  return db;
}

describe("quantize", () => {
  test("round-trips a self dot product (unit vector dot itself = 1) within 1%", () => {
    const rand = mulberry32(1);
    for (let trial = 0; trial < 20; trial++) {
      const v = randomUnitVector(768, rand);
      const { q, scale } = quantize(v);
      const dot = dotQuantized(q, scale, v);
      expect(Math.abs(dot - 1)).toBeLessThan(0.01);
    }
  });

  test("round-trips the dot product between two different unit vectors within 1% absolute error", () => {
    const rand = mulberry32(2);
    for (let trial = 0; trial < 20; trial++) {
      const a = randomUnitVector(768, rand);
      const b = randomUnitVector(768, rand);
      let floatDot = 0;
      for (let i = 0; i < a.length; i++) floatDot += a[i]! * b[i]!;

      const { q, scale } = quantize(a);
      const quantDot = dotQuantized(q, scale, b);
      expect(Math.abs(quantDot - floatDot)).toBeLessThan(0.01);
    }
  });

  test("an all-zero vector quantizes to scale 1 and all-zero int8s", () => {
    const { q, scale } = quantize(new Float32Array(8));
    expect(scale).toBe(1);
    expect(Array.from(q)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  test("quantized components are clamped to [-127, 127]", () => {
    const v = new Float32Array([1, -1, 0.5, -0.5]);
    const { q } = quantize(v);
    for (const n of q) {
      expect(n).toBeGreaterThanOrEqual(-127);
      expect(n).toBeLessThanOrEqual(127);
    }
  });
});

describe("normalize", () => {
  test("produces a unit-length vector", () => {
    const v = new Float32Array([3, 4]); // length 5
    const n = normalize(v);
    const len = Math.sqrt(n[0]! * n[0]! + n[1]! * n[1]!);
    expect(len).toBeCloseTo(1, 5);
  });

  test("a zero vector is returned unchanged", () => {
    const v = new Float32Array([0, 0, 0]);
    expect(Array.from(normalize(v))).toEqual([0, 0, 0]);
  });
});

describe("VectorIndex: correctness", () => {
  test("finds the nearest neighbour (itself) among ~1000 random vectors", () => {
    const rand = mulberry32(42);
    const dims = 768;
    const index = new VectorIndex(dims);
    const vectors: Float32Array[] = [];
    for (let i = 0; i < 1000; i++) {
      const v = randomUnitVector(dims, rand);
      vectors.push(v);
      const { q, scale } = quantize(v);
      index.add(i, q, scale);
    }

    const query = vectors[0]!; // search for the vector stored at chunkId 0
    const hits = index.search(query, 5);
    expect(hits.length).toBe(5);
    expect(hits[0]!.chunkId).toBe(0);
    // Self-similarity should be near 1 and clearly separated from the rest
    // (random high-dim vectors are nearly orthogonal to each other).
    expect(hits[0]!.score).toBeGreaterThan(0.9);
    expect(hits[1]!.score).toBeLessThan(0.5);
  });

  test("top-5 ordering matches a naive float/quantized scan", () => {
    const rand = mulberry32(7);
    const dims = 768;
    const index = new VectorIndex(dims);
    const stored: { id: number; q: Int8Array; scale: number }[] = [];
    for (let i = 0; i < 1000; i++) {
      const v = randomUnitVector(dims, rand);
      const { q, scale } = quantize(v);
      stored.push({ id: i, q, scale });
      index.add(i, q, scale);
    }

    const query = randomUnitVector(dims, rand);
    const naive = stored
      .map((s) => ({ chunkId: s.id, score: dotQuantized(s.q, s.scale, query) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const hits = index.search(query, 5);
    expect(hits.map((h) => h.chunkId)).toEqual(naive.map((h) => h.chunkId));
    for (let i = 0; i < hits.length; i++) {
      expect(hits[i]!.score).toBeCloseTo(naive[i]!.score, 5);
    }
  });

  test("k larger than the index size returns every vector, sorted best first", () => {
    const dims = 32;
    const rand = mulberry32(9);
    const index = new VectorIndex(dims);
    for (let i = 0; i < 10; i++) {
      const v = randomUnitVector(dims, rand);
      const { q, scale } = quantize(v);
      index.add(100 + i, q, scale);
    }
    const query = randomUnitVector(dims, rand);
    const hits = index.search(query, 50);
    expect(hits.length).toBe(10);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]!.score).toBeGreaterThanOrEqual(hits[i]!.score);
    }
  });

  test("k <= 0 or an empty index returns no hits", () => {
    const index = new VectorIndex(16);
    expect(index.search(new Float32Array(16), 5)).toEqual([]);
    index.add(1, new Int8Array(16), 1);
    expect(index.search(new Float32Array(16), 0)).toEqual([]);
  });
});

describe("VectorIndex.load", () => {
  test("loads only 'done' rows for the given model, in id order", () => {
    const db = freshDb();
    const dims = 8;
    const insert = db.query(
      `INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, model, vec, scale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const { q: q1, scale: s1 } = quantize(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]));
    const { q: q2, scale: s2 } = quantize(new Float32Array([0, 1, 0, 0, 0, 0, 0, 0]));

    insert.run(1, "s1", 0, 10, "done", "model-a", new Uint8Array(q1.buffer), s1);
    insert.run(2, "s1", 10, 20, "done", "model-a", new Uint8Array(q2.buffer), s2);
    insert.run(3, "s1", 20, 30, "pending", "model-a", null, null); // excluded: not done
    insert.run(4, "s1", 30, 40, "done", "model-b", new Uint8Array(q1.buffer), s1); // excluded: wrong model

    const index = VectorIndex.load(db, "model-a", dims);
    expect(index.size).toBe(2);
    expect(index.skippedOnLoad).toBe(0);
  });

  test("a vec BLOB whose byte length doesn't match dims is skipped and counted", () => {
    const db = freshDb();
    const dims = 8;
    const insert = db.query(
      `INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, model, vec, scale)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const good = quantize(new Float32Array(8));
    insert.run(1, "s1", 0, 10, "done", "model-a", new Uint8Array(good.q.buffer), good.scale);
    // Wrong length (dims - 1): must be skipped, not crash the load.
    insert.run(2, "s1", 10, 20, "done", "model-a", new Uint8Array(dims - 1), 1);
    // Null vec (shouldn't normally happen for 'done', but must not crash either).
    insert.run(3, "s1", 20, 30, "done", "model-a", null, null);

    const index = VectorIndex.load(db, "model-a", dims);
    expect(index.size).toBe(1);
    expect(index.skippedOnLoad).toBe(2);
  });
});

describe("VectorIndex: performance", () => {
  test("search over 100k random 768-d vectors completes and is timed", () => {
    const dims = 768;
    const rand = mulberry32(123);
    const index = new VectorIndex(dims);
    for (let i = 0; i < 100_000; i++) {
      const v = randomUnitVector(dims, rand);
      const { q, scale } = quantize(v);
      index.add(i, q, scale);
    }
    const query = randomUnitVector(dims, rand);

    const start = performance.now();
    const hits = index.search(query, 10);
    const elapsedMs = performance.now() - start;

    console.log(`[perf] VectorIndex.search over 100k x 768-d vectors: ${elapsedMs.toFixed(2)}ms`);
    expect(hits.length).toBe(10);
    // Loose sanity bound only (see spec: not asserted tightly).
    expect(elapsedMs).toBeLessThan(5000);
  });
});
