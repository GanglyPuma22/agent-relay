/**
 * Background pipeline that turns new events into embedded chunks: chunk
 * events not yet seen (`enqueueNewEvents`), embed a batch of pending chunks
 * per `tick`, and keep the in-memory VectorIndex in sync so search never
 * has to re-load it. Retry policy lives here (not in gemini.ts or openai.ts) so the
 * embedder stays a dumb, single-call HTTP client: a retryable failure
 * (rate limit, 5xx, network) leaves the batch untouched and backs off; a
 * configuration failure (bad key, API off, unknown model) does the same with
 * the longest backoff, since no chunk is at fault; any other non-retryable
 * failure first re-sends the batch one chunk at a time, so only the chunk that
 * actually fails counts attempts toward giving up on it for good.
 */
import type { Database } from "bun:sqlite";
import {
  EMBED_BATCH_SIZE,
  EMBED_ENQUEUE_EVENTS_PER_TICK,
  EMBED_MAX_ATTEMPTS,
  EMBED_MAX_BACKOFF_MS,
} from "../../shared/limits.ts";
import { redactText } from "../../agent/redact.ts";
import { NOT_A_COPY } from "../copies.ts";
import { chunkText, isEmbeddable } from "./chunk.ts";
import { quantize } from "./quantize.ts";
import { EmbedError, type Embedder } from "./types.ts";
import type { VectorIndex } from "./vector.ts";

export interface EmbedQueueOptions {
  model: string;
  dims: number;
  /** Pending chunks embedded per tick (one call to the provider); defaults to EMBED_BATCH_SIZE. */
  batchSize?: number;
  /** hub.yaml redact.extra_patterns, applied to what is sent to the embedder. */
  redactPatterns?: string[];
  now?: () => number;
  log?: (level: "info" | "error", msg: string) => void;
}

export interface EmbedTickResult {
  enqueued: number;
  embedded: number;
  failed: number;
  pending: number;
  backoffMs: number;
}

interface PendingChunk {
  id: number;
  start_pos: number;
  end_pos: number;
  event_id: number;
  text: string;
}

interface WatermarkRow {
  value: number;
}

/**
 * Advances the `last_event_id` watermark over events the queue hasn't seen
 * yet, creating a 'pending' chunk row per range `chunkText` produces for
 * each embeddable one. Everything happens in one transaction: a crash
 * mid-tick can't leave the watermark ahead of chunks that were never
 * inserted (or vice versa). The watermark still advances past
 * non-embeddable events (tool rows, injected `<...>` blocks, copies, too-short
 * text) so the queue doesn't re-scan them forever.
 */
export function enqueueNewEvents(
  db: Database,
  maxEvents: number = EMBED_ENQUEUE_EVENTS_PER_TICK,
): number {
  let created = 0;

  const run = db.transaction(() => {
    const watermarkRow = db
      .query("SELECT value FROM embed_state WHERE key = 'last_event_id'")
      .get() as WatermarkRow | null;
    const watermark = watermarkRow?.value ?? 0;

    const events = db
      .query(
        `SELECT e.id, e.session_id, e.role, e.text, NOT ${NOT_A_COPY} AS copy
         FROM events e LEFT JOIN sessions s ON s.id = e.session_id WHERE e.id > ? ORDER BY e.id LIMIT ?`,
      )
      .all(watermark, maxEvents) as { id: number; session_id: string; role: string; text: string; copy: number | null }[];

    if (events.length === 0) return;

    const insertChunk = db.query(
      `INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status)
       VALUES (?, ?, ?, ?, 'pending')`,
    );

    let maxId = watermark;
    for (const e of events) {
      if (e.id > maxId) maxId = e.id;
      if (e.copy || !isEmbeddable(e.role, e.text)) continue;
      for (const range of chunkText(e.text)) {
        insertChunk.run(e.id, e.session_id, range.start, range.end);
        created++;
      }
    }

    db.query(
      `INSERT INTO embed_state (key, value) VALUES ('last_event_id', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(maxId);
  });
  run();

  return created;
}

/** Counts of chunk rows by status, for reporting/monitoring. */
export function embedStats(db: Database): { pending: number; done: number; failed: number } {
  const rows = db.query("SELECT status, COUNT(*) as n FROM chunks GROUP BY status").all() as {
    status: string;
    n: number;
  }[];
  const stats = { pending: 0, done: 0, failed: 0 };
  for (const row of rows) {
    if (row.status === "pending") stats.pending = row.n;
    else if (row.status === "done") stats.done = row.n;
    else if (row.status === "failed") stats.failed = row.n;
  }
  return stats;
}

/** A Uint8Array view over an Int8Array's bytes, for binding as a sqlite BLOB (no copy). */
function int8ToBlob(q: Int8Array): Uint8Array {
  return new Uint8Array(q.buffer, q.byteOffset, q.byteLength);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
  });
}

export class EmbedQueue {
  private readonly db: Database;
  private readonly embedder: Embedder;
  private readonly index: VectorIndex;
  private readonly model: string;
  private readonly dims: number;
  private readonly batchSize: number;
  private readonly redactPatterns: string[];
  private readonly now: () => number;
  private readonly log: (level: "info" | "error", msg: string) => void;
  /** Consecutive retryable-failure count, used only for the exponential-backoff fallback (Retry-After wins when present). */
  private consecutiveFailures = 0;
  /** After a batch fails non-retryably, pending chunks up to this id are sent one at a time. */
  private isolateThrough: number | undefined;
  private configFailing = false;
  /** Chunks embedded since the last progress log line. */
  private sinceLog = 0;

  constructor(
    db: Database,
    embedder: Embedder,
    index: VectorIndex,
    opts: EmbedQueueOptions,
  ) {
    this.db = db;
    this.embedder = embedder;
    this.index = index;
    this.model = opts.model;
    this.dims = opts.dims;
    this.batchSize = opts.batchSize ?? EMBED_BATCH_SIZE;
    this.redactPatterns = opts.redactPatterns ?? [];
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  private markNonRetryableFailure(ids: number[]): number {
    if (ids.length === 0) return 0;
    const bump = this.db.query(
      `UPDATE chunks
         SET attempts = attempts + 1,
             status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE status END
       WHERE id = ?`,
    );
    const run = this.db.transaction(() => {
      for (const id of ids) bump.run(EMBED_MAX_ATTEMPTS, id);
    });
    run();

    const placeholders = ids.map(() => "?").join(", ");
    const row = this.db
      .query(`SELECT COUNT(*) as n FROM chunks WHERE status = 'failed' AND id IN (${placeholders})`)
      .get(...ids) as { n: number };
    return row.n;
  }

  /**
   * One unit of work: enqueue newly-seen events, embed up to `batchSize`
   * pending chunks, and report what happened so `run` can decide how long
   * to wait before the next tick. Never throws — a retryable embed failure
   * (rate limit / 5xx / network) leaves the batch entirely untouched;
   * anything else counts an attempt against those chunks.
   */
  async tick(): Promise<EmbedTickResult> {
    const enqueued = enqueueNewEvents(this.db);

    // INNER JOIN means a chunk whose event has since been deleted (the
    // events_ad_chunks trigger deletes it) can never be selected here.
    let rows = this.db
      .query(
        `SELECT c.id as id, c.start_pos as start_pos, c.end_pos as end_pos, c.event_id as event_id, e.text as text
         FROM chunks c JOIN events e ON e.id = c.event_id
         WHERE c.status = 'pending'
         ORDER BY c.id LIMIT ?`,
      )
      .all(this.batchSize) as PendingChunk[];
    if (this.isolateThrough !== undefined) {
      const suspect = rows[0];
      if (suspect && suspect.id <= this.isolateThrough) rows = [suspect];
      else this.isolateThrough = undefined;
    }

    if (rows.length === 0) {
      return { enqueued, embedded: 0, failed: 0, pending: embedStats(this.db).pending, backoffMs: 0 };
    }

    const texts = this.outgoing(rows);

    let vectors: Float32Array[];
    try {
      vectors = await this.embedder.embed(texts, "RETRIEVAL_DOCUMENT");
    } catch (err) {
      if (err instanceof EmbedError && err.config) {
        if (!this.configFailing) this.log("error", `embedding paused until the billing, config or key is fixed: ${err.message}`);
        this.configFailing = true;
        return { enqueued, embedded: 0, failed: 0, pending: embedStats(this.db).pending, backoffMs: EMBED_MAX_BACKOFF_MS };
      }
      if (err instanceof EmbedError && err.retryable) {
        this.consecutiveFailures++;
        const backoffMs =
          err.retryAfterMs ?? Math.min(2000 * 2 ** (this.consecutiveFailures - 1), EMBED_MAX_BACKOFF_MS);
        this.log(
          "error",
          `embed batch of ${rows.length} chunks failed (retryable, status=${err.status ?? "n/a"}: ${err.message}); backing off ${backoffMs}ms`,
        );
        return { enqueued, embedded: 0, failed: 0, pending: embedStats(this.db).pending, backoffMs };
      }

      const message = err instanceof Error ? err.message : String(err);
      return this.nonRetryable(rows, enqueued, message);
    }

    const shapeMismatch =
      vectors.length !== rows.length || vectors.some((v) => v.length !== this.dims);
    if (shapeMismatch) {
      // The embedders guarantee this can't happen for their own configured
      // dims, but a queue given some other embedder implementation (or one
      // misconfigured relative to this queue's `dims`) must not spin
      // forever on a chunk it can never resolve.
      return this.nonRetryable(
        rows,
        enqueued,
        `embedder returned ${vectors.length} vectors (expected ${rows.length} of dim ${this.dims})`,
      );
    }

    const quantized = vectors.map((v) => quantize(v));
    const embeddedAt = this.now();
    const markDone = this.db.query(
      `UPDATE chunks SET status = 'done', vec = ?, scale = ?, model = ?, embedded_at = ? WHERE id = ?`,
    );
    const run = this.db.transaction(() => {
      for (let i = 0; i < rows.length; i++) {
        const { q, scale } = quantized[i]!;
        markDone.run(int8ToBlob(q), scale, this.model, embeddedAt, rows[i]!.id);
      }
    });
    run();

    for (let i = 0; i < rows.length; i++) {
      const { q, scale } = quantized[i]!;
      this.index.add(rows[i]!.id, q, scale);
    }

    this.consecutiveFailures = 0;
    if (this.configFailing) this.log("info", "embedding resumed");
    this.configFailing = false;
    const pending = embedStats(this.db).pending;
    this.sinceLog += rows.length;
    if (pending === 0 || this.sinceLog >= 5000) {
      this.log("info", `embedded ${this.sinceLog} chunks, ${pending} pending`);
      this.sinceLog = 0;
    }
    return { enqueued, embedded: rows.length, failed: 0, pending, backoffMs: 0 };
  }

  /**
   * The text of each chunk as it is sent. Rows an older build stored are sent again when the model changes,
   * so the whole message is redacted once more: a chunk from the middle of a private key doesn't look like
   * one. If that changes the message, the chunk with the same number is cut from the redacted text.
   */
  private outgoing(rows: PendingChunk[]): string[] {
    const clean = new Map<number, string>();
    return rows.map((r) => {
      let text = clean.get(r.event_id);
      if (text === undefined) clean.set(r.event_id, (text = redactText(r.text, this.redactPatterns)));
      if (text === r.text) return text.slice(r.start_pos, r.end_pos);
      const ranges = chunkText(text);
      const range = ranges[chunkText(r.text).findIndex((c) => c.start === r.start_pos)] ?? ranges[ranges.length - 1];
      return range ? text.slice(range.start, range.end) : text;
    });
  }

  /**
   * A batch failed for a reason that isn't transient. With more than one
   * chunk in it, nothing is counted yet: the same chunks are retried one at a
   * time, so one bad chunk can't use up its 99 neighbors' attempts.
   */
  private nonRetryable(rows: { id: number }[], enqueued: number, message: string): EmbedTickResult {
    if (rows.length > 1) {
      this.isolateThrough = rows[rows.length - 1]!.id;
      this.log("error", `embed batch of ${rows.length} chunks failed (${message}); retrying them one at a time`);
      return { enqueued, embedded: 0, failed: 0, pending: embedStats(this.db).pending, backoffMs: 0 };
    }
    this.log("error", `embedding chunk ${rows[0]!.id} failed (non-retryable): ${message}`);
    const failed = this.markNonRetryableFailure(rows.map((r) => r.id));
    return { enqueued, embedded: 0, failed, pending: embedStats(this.db).pending, backoffMs: 0 };
  }

  /**
   * Runs `tick` forever until `signal` aborts, sleeping between ticks
   * (abortably) for whatever backoff the tick reported, or 1s/10s
   * depending on whether there's more pending work. Never throws: an
   * unexpected error from `tick` itself is logged and treated as a 10s
   * backoff rather than killing the loop.
   */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let backoffMs: number;
      try {
        const result = await this.tick();
        backoffMs = result.backoffMs || (result.pending > 0 ? 1000 : 10_000);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log("error", `embed queue tick threw unexpectedly: ${message}`);
        backoffMs = 10_000;
      }
      await sleep(backoffMs, signal);
    }
  }
}
