import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";
import { EMBED_MAX_ATTEMPTS, EMBED_MAX_BACKOFF_MS } from "../src/shared/limits.ts";
import { EmbedQueue, embedStats, enqueueNewEvents } from "../src/server/embed/queue.ts";
import { EmbedError } from "../src/server/embed/gemini.ts";
import type { TaskType } from "../src/server/embed/gemini.ts";
import { VectorIndex } from "../src/server/embed/vector.ts";

const DIMS = 8;
const MODEL = "test-model";

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "hub-embed-queue-test-"));
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  return db;
}

let seqCounter = 0;
function evt(
  sessionNativeId: string,
  role: "user" | "assistant" | "tool_call" | "tool_result",
  text: string,
  ts = 1000,
): IngestBatchRequest["events"][number] {
  const seq = ++seqCounter;
  return { session_native_id: sessionNativeId, seq, ts, role, text, orig_len: text.length, raw_pos: seq };
}

/** Seeds one node's worth of sessions/events via the real ingest path, same as production writes. */
function seed(db: ReturnType<typeof openDb>, events: IngestBatchRequest["events"], now = Date.now()): void {
  const batch: IngestBatchRequest = {
    harness: "claude",
    sessions: [{ native_id: "s1", kind: "main", started_at: now, last_event_at: now }],
    events,
    source_health: { state: "ok" },
  };
  ingestBatch(db, "node1", batch, now);
}

/** A fake embedder: `impl` decides what each call returns/throws; defaults to one unit vector per text. */
function fakeEmbedder(
  impl?: (texts: string[]) => Float32Array[],
): { embed(texts: string[], taskType: TaskType): Promise<Float32Array[]>; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async embed(texts: string[], _taskType: TaskType): Promise<Float32Array[]> {
      calls.push(texts);
      if (impl) return impl(texts);
      return texts.map(() => {
        const v = new Float32Array(DIMS);
        v[0] = 1;
        return v;
      });
    },
  };
}

describe("enqueueNewEvents", () => {
  test("chunks only embeddable events and advances the watermark past everything else", () => {
    const db = freshDb();
    seed(db, [
      evt("s1", "user", "<system-reminder>injected context block for a test</system-reminder>"),
      evt("s1", "user", "please refactor the widget loader retry logic"),
      evt("s1", "assistant", "on it — investigating the flaky widget loader test now"),
      evt("s1", "tool_call", "some tool call payload details right here for testing"),
      evt("s1", "tool_result", "some tool result payload details right here for testing"),
    ]);

    const created = enqueueNewEvents(db);
    expect(created).toBe(2); // only the plain user + assistant rows

    const rows = db.query("SELECT session_id FROM chunks ORDER BY id").all() as { session_id: string }[];
    expect(rows.every((r) => r.session_id.endsWith(":s1"))).toBe(true);

    // A second call with no new events creates nothing (watermark advanced).
    expect(enqueueNewEvents(db)).toBe(0);
  });
});

describe("EmbedQueue.tick: happy path", () => {
  test("embeds user/assistant chunks, grows the index, and a second tick has nothing left to do", async () => {
    const db = freshDb();
    seed(db, [
      evt("s1", "user", "<system-reminder>injected context block for a test</system-reminder>"),
      evt("s1", "user", "please refactor the widget loader retry logic"),
      evt("s1", "assistant", "on it — investigating the flaky widget loader test now"),
      evt("s1", "tool_call", "some tool call payload details right here for testing"),
      evt("s1", "tool_result", "some tool result payload details right here for testing"),
    ]);

    const index = new VectorIndex(DIMS);
    const embedder = fakeEmbedder();
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    const first = await queue.tick();
    expect(first.enqueued).toBe(2);
    expect(first.embedded).toBe(2);
    expect(first.failed).toBe(0);
    expect(first.pending).toBe(0);
    expect(first.backoffMs).toBe(0);
    expect(index.size).toBe(2);
    expect(embedStats(db)).toEqual({ pending: 0, done: 2, failed: 0 });

    // Confirm only the two embeddable texts were ever sent to the embedder.
    expect(embedder.calls.length).toBe(1);
    expect(embedder.calls[0]!.length).toBe(2);
    expect(embedder.calls[0]!.some((t) => t.startsWith("<system-reminder>"))).toBe(false);

    const second = await queue.tick();
    expect(second.enqueued).toBe(0);
    expect(second.embedded).toBe(0);
    expect(second.failed).toBe(0);
    expect(second.pending).toBe(0);
    expect(second.backoffMs).toBe(0);
    expect(embedder.calls.length).toBe(1); // no additional embed call needed
  });
});

describe("EmbedQueue.tick: retryable failures", () => {
  test("leaves chunks pending, reports backoff, and doubles it on a repeat failure", async () => {
    const db = freshDb();
    seed(db, [
      evt("s1", "user", "please refactor the widget loader retry logic"),
      evt("s1", "assistant", "on it — investigating the flaky widget loader test now"),
    ]);

    const index = new VectorIndex(DIMS);
    const embedder = fakeEmbedder(() => {
      throw new EmbedError("rate limited", { retryable: true, status: 429 });
    });
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    const first = await queue.tick();
    expect(first.embedded).toBe(0);
    expect(first.failed).toBe(0);
    expect(first.backoffMs).toBe(2000); // 2000 * 2^(1-1)
    expect(embedStats(db)).toEqual({ pending: 2, done: 0, failed: 0 });

    const second = await queue.tick();
    expect(second.enqueued).toBe(0); // watermark already advanced
    expect(second.embedded).toBe(0);
    expect(second.backoffMs).toBe(4000); // doubles: 2000 * 2^(2-1)
    expect(embedStats(db)).toEqual({ pending: 2, done: 0, failed: 0 });
    expect(index.size).toBe(0);
  });

  test("an explicit Retry-After (retryAfterMs) always wins over the exponential fallback", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);

    const index = new VectorIndex(DIMS);
    const embedder = fakeEmbedder(() => {
      throw new EmbedError("rate limited", { retryable: true, status: 429, retryAfterMs: 12_345 });
    });
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    const result = await queue.tick();
    expect(result.backoffMs).toBe(12_345);
  });
});

describe("EmbedQueue.tick: non-retryable failures", () => {
  test("marks a chunk 'failed' only after EMBED_MAX_ATTEMPTS non-retryable failures", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);

    const index = new VectorIndex(DIMS);
    const embedder = fakeEmbedder(() => {
      throw new Error("boom: malformed request");
    });
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    expect(EMBED_MAX_ATTEMPTS).toBe(3);

    const r1 = await queue.tick();
    expect(r1.failed).toBe(0);
    expect(embedStats(db)).toEqual({ pending: 1, done: 0, failed: 0 });

    const r2 = await queue.tick();
    expect(r2.failed).toBe(0);
    expect(embedStats(db)).toEqual({ pending: 1, done: 0, failed: 0 });

    const r3 = await queue.tick();
    expect(r3.failed).toBe(1);
    expect(embedStats(db)).toEqual({ pending: 0, done: 0, failed: 1 });

    const row = db.query("SELECT attempts, status FROM chunks").get() as { attempts: number; status: string };
    expect(row.attempts).toBe(3);
    expect(row.status).toBe("failed");
  });

  test("a shape mismatch from the embedder (wrong vector count) is treated as non-retryable", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);

    const index = new VectorIndex(DIMS);
    const embedder = fakeEmbedder(() => []); // wrong count: 0 vectors for 1 text
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    const result = await queue.tick();
    expect(result.embedded).toBe(0);
    expect(result.failed).toBe(0); // first attempt: 1 < EMBED_MAX_ATTEMPTS
    const row = db.query("SELECT attempts FROM chunks").get() as { attempts: number };
    expect(row.attempts).toBe(1);
  });
});

describe("EmbedQueue.tick: failures that aren't a chunk's fault", () => {
  test("a config error pauses with the longest backoff, logs once, and costs no attempts", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);
    const logs: string[] = [];
    let broken = true;
    const embedder = fakeEmbedder((texts) => {
      if (broken) throw new EmbedError("gemini embed failed: status 400: API key not valid", { status: 400, retryable: false, config: true });
      return texts.map(() => Float32Array.from({ length: DIMS }, (_, i) => (i === 0 ? 1 : 0)));
    });
    const queue = new EmbedQueue(db, embedder, new VectorIndex(DIMS), {
      model: MODEL,
      dims: DIMS,
      log: (_l, m) => logs.push(m),
    });

    for (let i = 0; i < EMBED_MAX_ATTEMPTS + 2; i++) {
      const r = await queue.tick();
      expect(r.backoffMs).toBe(EMBED_MAX_BACKOFF_MS);
    }
    expect((db.query("SELECT attempts FROM chunks").get() as { attempts: number }).attempts).toBe(0);
    expect(embedStats(db)).toEqual({ pending: 1, done: 0, failed: 0 });
    expect(logs.length).toBe(1);

    broken = false;
    expect((await queue.tick()).embedded).toBe(1);
    expect(logs.some((m) => m.includes("resumed"))).toBe(true);
  });

  test("one bad chunk in a batch fails alone; its neighbors still get embedded", async () => {
    const db = freshDb();
    seed(db, [
      evt("s1", "user", "please refactor the widget loader retry logic"),
      evt("s1", "assistant", "POISON this text makes the embedder reject the request"),
      evt("s1", "user", "and then rerun the flaky widget loader test suite"),
    ]);
    const embedder = fakeEmbedder((texts) => {
      if (texts.some((t) => t.includes("POISON"))) throw new EmbedError("status 400: invalid argument", { status: 400, retryable: false });
      return texts.map(() => Float32Array.from({ length: DIMS }, (_, i) => (i === 0 ? 1 : 0)));
    });
    const index = new VectorIndex(DIMS);
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    const first = await queue.tick();
    expect(first.failed).toBe(0);
    expect((db.query("SELECT MAX(attempts) AS n FROM chunks").get() as { n: number }).n).toBe(0);
    for (let i = 0; i < 10 && embedStats(db).pending > 0; i++) await queue.tick();

    expect(embedStats(db)).toEqual({ pending: 0, done: 2, failed: 1 });
    expect(index.size).toBe(2);
    expect(embedder.calls.slice(1).every((c) => c.length === 1)).toBe(true);
    const failed = db.query("SELECT e.text, c.attempts FROM chunks c JOIN events e ON e.id = c.event_id WHERE c.status = 'failed'").get() as {
      text: string;
      attempts: number;
    };
    expect(failed.text).toContain("POISON");
    expect(failed.attempts).toBe(EMBED_MAX_ATTEMPTS);
  });
});

describe("events_ad_chunks trigger", () => {
  test("deleting an event removes its chunks", () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);
    enqueueNewEvents(db);

    const eventRow = db.query("SELECT id FROM events LIMIT 1").get() as { id: number };
    const before = db.query("SELECT COUNT(*) as n FROM chunks WHERE event_id = ?").get(eventRow.id) as { n: number };
    expect(before.n).toBe(1);

    db.query("DELETE FROM events WHERE id = ?").run(eventRow.id);

    const after = db.query("SELECT COUNT(*) as n FROM chunks WHERE event_id = ?").get(eventRow.id) as { n: number };
    expect(after.n).toBe(0);
  });
});

describe("EmbedQueue.run", () => {
  test("stops promptly when the signal aborts, and never throws", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);

    const index = new VectorIndex(DIMS);
    const embedder = fakeEmbedder();
    const logs: string[] = [];
    const queue = new EmbedQueue(db, embedder, index, {
      model: MODEL,
      dims: DIMS,
      log: (level, msg) => logs.push(`${level}: ${msg}`),
    });

    const controller = new AbortController();
    const runPromise = queue.run(controller.signal);
    // Let one or two ticks happen, then stop the loop.
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await runPromise; // must resolve (not hang, not throw)

    expect(index.size).toBeGreaterThan(0);
  });

  test("an embedder that always throws unexpectedly never escapes run()", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "please refactor the widget loader retry logic")]);

    const index = new VectorIndex(DIMS);
    const embedder = {
      async embed(): Promise<Float32Array[]> {
        throw new TypeError("totally unexpected");
      },
    };
    const queue = new EmbedQueue(db, embedder, index, { model: MODEL, dims: DIMS });

    const controller = new AbortController();
    const runPromise = queue.run(controller.signal);
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    await expect(runPromise).resolves.toBeUndefined();
  });
});

describe("moving from the preview to its release", () => {
  const [OLD, NEW] = ["gemini-embedding-2-preview", "gemini-embedding-2"];
  const stored = (db: ReturnType<typeof freshDb>) => db.query("SELECT id, model, vec, scale, embedded_at FROM chunks ORDER BY id").all();
  async function embedAll(db: ReturnType<typeof freshDb>, model: string) {
    const index = VectorIndex.load(db, model, DIMS);
    await new EmbedQueue(db, fakeEmbedder(), index, { model, dims: DIMS }).tick();
    return index;
  }

  test("every stored vector stays searchable, none is rewritten or embedded again, and going back works", async () => {
    const db = freshDb();
    seed(db, [evt("s1", "user", "the first thing we talked about"), evt("s1", "user", "the second thing we talked about")]);
    expect((await embedAll(db, OLD)).size).toBe(2);
    const before = stored(db);

    // The new id alone: same rows, same count, nothing to embed.
    const embedder = fakeEmbedder();
    const index = VectorIndex.load(db, NEW, DIMS);
    expect(index.size).toBe(2);
    await new EmbedQueue(db, embedder, index, { model: NEW, dims: DIMS }).tick();
    expect(embedder.calls).toEqual([]);
    expect(stored(db)).toEqual(before);

    // New work is stored under the new id, next to the old rows.
    seed(db, [evt("s1", "user", "a third thing, after the switch")]);
    expect((await embedAll(db, NEW)).size).toBe(3);
    expect(stored(db).slice(0, 2)).toEqual(before);
    expect(db.query("SELECT model, COUNT(*) AS n FROM chunks GROUP BY model ORDER BY model").all()).toEqual([
      { model: NEW, n: 1 },
      { model: OLD, n: 2 },
    ]);
    // Either id finds all three, so the old id is a full way back; another model finds none.
    expect(VectorIndex.load(db, NEW, DIMS).size).toBe(3);
    expect(VectorIndex.load(db, OLD, DIMS).size).toBe(3);
    expect(VectorIndex.load(db, "gemini-embedding-3", DIMS).size).toBe(0);
  });
});
