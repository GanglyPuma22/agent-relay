import { join } from "node:path";
import type { HubConfig } from "../config/schema.ts";
import { BUILD } from "../version.ts";

export type QueryLogConfig = NonNullable<HubConfig["query_log"]>;
export type QueryLogCallers = NonNullable<QueryLogConfig["callers"]>;

export interface QueryRecordInput {
  node: string;
  kind: "search" | "ask";
  status: number;
  outcome: string;
  started_at: number;
  completed_at: number;
  ms: number;
  result_count: number | null;
  config_version: string;
  payload?: { request: unknown; response: string };
}

export interface QuerySummary extends Omit<QueryRecordInput, "payload"> {
  id: string;
  has_payload: boolean;
}
export interface QueryListing { records: QuerySummary[]; count: number }
export interface QueryDetail extends QuerySummary {
  schema_version: number;
  build: string;
  request?: unknown;
  response?: unknown;
}

export interface QueryHistory {
  enqueue(record: QueryRecordInput): void;
  list(node: string, limit: number, before?: string): Promise<QueryListing>;
  detail(node: string, id: string): Promise<QueryDetail | null>;
}

interface QueryLogOptions {
  path: string;
  callers: QueryLogCallers;
  extraPatterns?: string[];
  retentionMs?: number;
  maxStoredRecords?: number;
  maxStoredBytes?: number;
  maxPendingRecords?: number;
  maxPendingBytes?: number;
  maxRecordBytes?: number;
  warn?: (message: string) => void;
}

export const QUERY_LOG_FILENAME = "query-evaluation.sqlite";
export const QUERY_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_RECORD_BYTES = 1024 * 1024;

export function startQueryLog(dataPath: string, config?: QueryLogConfig, extraPatterns?: string[]): QueryLog | undefined {
  if (config?.enabled !== true || !Object.keys(config.callers ?? {}).length) return undefined;
  try {
    return new QueryLog({
      path: join(dataPath, QUERY_LOG_FILENAME), callers: config.callers!, extraPatterns,
      retentionMs: (config.retention_hours ?? 24 * 7) * 60 * 60 * 1000,
      maxStoredRecords: config.max_records_per_caller,
      maxStoredBytes: config.max_bytes_per_caller,
    });
  } catch {
    console.error("query evaluation: worker startup failed; queries remain available");
    return undefined;
  }
}

type WorkerReply = { type: "ready" | "failed" } | { type: "written"; stored: boolean } |
  { type: "read"; id: number; error?: boolean; value?: QueryListing | QueryDetail | null };

/** Best-effort queue. The worker owns redaction, SQLite and retention. */
export class QueryLog implements QueryHistory {
  private worker: Worker;
  private queue: { metadata: string; response?: string; bytes: number }[] = [];
  private active = false;
  private closing = false;
  private state: "starting" | "ready" | "disabled" | "closed" = "starting";
  private written = 0;
  private dropped = 0;
  private pendingBytes = 0;
  private requestId = 0;
  private reads = new Map<number, { resolve: (value: QueryListing | QueryDetail | null) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private waiters = new Set<() => void>();
  private lastWarning = -Infinity;

  constructor(private options: QueryLogOptions) {
    // Compiled entrypoints retain paths relative to the common src/ root.
    this.worker = new Worker(new URL(process.env.HUB_COMPILED === "1" ? "./server/query-log-worker.ts" : "./query-log-worker.ts", import.meta.url).href);
    this.worker.onmessage = (event) => this.receive(event.data);
    this.worker.onerror = () => this.fail("worker failed");
    this.worker.postMessage({
      type: "init", path: options.path, callers: options.callers, patterns: options.extraPatterns ?? [],
      retentionMs: options.retentionMs ?? 7 * 24 * 60 * 60 * 1000,
      maxStoredRecords: options.maxStoredRecords ?? 500,
      maxStoredBytes: options.maxStoredBytes ?? 8 * 1024 * 1024,
      maxRecordBytes: options.maxRecordBytes ?? MAX_RECORD_BYTES,
    });
  }

  /** Process diagnostics only. HTTP exposes caller-scoped retained counts. */
  stats() {
    return { state: this.state, written: this.written, dropped: this.dropped, pending: this.queue.length, pending_bytes: this.pendingBytes };
  }

  private warning(reason: string): void {
    if (Date.now() - this.lastWarning > 30_000) {
      this.lastWarning = Date.now();
      try { (this.options.warn ?? console.error)(`query evaluation: ${reason}; dropped=${this.dropped}`); }
      catch { /* Diagnostics must never interrupt queries. */ }
    }
  }

  enqueue(record: QueryRecordInput): void {
    if (!Object.hasOwn(this.options.callers, record.node)) return;
    if (this.closing || this.state === "disabled" || this.state === "closed") {
      this.dropped++;
      return;
    }
    if (this.queue.length >= (this.options.maxPendingRecords ?? 128)) {
      this.dropped++;
      this.warning("queue full");
      return;
    }
    const { payload, ...summary } = record;
    const includePayload = this.options.callers[record.node]?.capture_payload === true;
    try {
      const response = includePayload ? payload?.response : undefined;
      const recordLimit = this.options.maxRecordBytes ?? MAX_RECORD_BYTES;
      // Check string lengths before serialization/byte counting obvious oversize records.
      if ((response?.length ?? 0) > recordLimit) {
        this.dropped++;
        this.warning("record size limit exceeded");
        return;
      }
      const metadata = JSON.stringify({ ...summary, request: includePayload ? payload?.request : undefined, schema_version: 1, build: BUILD });
      // Bound both UTF-8 storage input and the pessimistic queued UTF-16 representation.
      const bytes = Math.max(2 * (metadata.length + (response?.length ?? 0)), Buffer.byteLength(metadata) + Buffer.byteLength(response ?? ""));
      if (bytes > recordLimit || this.pendingBytes + bytes > (this.options.maxPendingBytes ?? 16 * 1024 * 1024)) {
        this.dropped++;
        this.warning("queue byte limit or record size limit exceeded");
        return;
      }
      this.queue.push({ metadata, response, bytes });
      this.pendingBytes += bytes;
      this.pump();
    } catch {
      this.dropped++;
      this.warning("record serialization failed");
    }
  }

  private pump(): void {
    if (this.active || this.state !== "ready" || !this.queue.length) return;
    this.active = true;
    try { this.worker.postMessage({ type: "write", ...this.queue[0]! }); }
    catch { this.fail("worker communication failed"); }
  }

  private receive(message: WorkerReply): void {
    if (this.state === "disabled" || this.state === "closed") return;
    if (message.type === "ready") {
      this.state = "ready";
      this.pump();
    } else if (message.type === "failed") {
      this.fail("storage unavailable");
    } else if (message.type === "written") {
      const item = this.queue.shift();
      if (item) {
        this.pendingBytes -= item.bytes;
        if (message.stored) this.written++;
        else this.dropped++;
      }
      this.active = false;
      this.pump();
      if (!this.queue.length) for (const resolve of this.waiters) resolve();
    } else if (message.type === "read") {
      const waiter = this.reads.get(message.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.reads.delete(message.id);
        if (message.error) waiter.reject(new Error("query history unavailable"));
        else waiter.resolve(message.value ?? null);
      }
    }
  }

  private fail(reason: string): void {
    if (this.state === "closed" || this.state === "disabled") return;
    this.state = "disabled";
    this.dropped += this.queue.length;
    this.pendingBytes = 0;
    this.queue = [];
    this.warning(reason);
    this.worker.terminate();
    this.rejectReads();
    for (const resolve of this.waiters) resolve();
  }

  private rejectReads(): void {
    for (const waiter of this.reads.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("query history unavailable"));
    }
    this.reads.clear();
  }

  private read<T extends QueryListing | QueryDetail | null>(type: "list" | "detail", node: string, args: object): Promise<T> {
    if (!Object.hasOwn(this.options.callers, node) || this.state !== "ready" || this.reads.size >= 8) {
      return Promise.reject(new Error("query history unavailable"));
    }
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.reads.delete(id); reject(new Error("query history timed out")); }, 5000);
      this.reads.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try { this.worker.postMessage({ type, node, id, ...args }); }
      catch {
        clearTimeout(timer);
        this.reads.delete(id);
        reject(new Error("query history unavailable"));
      }
    });
  }

  list(node: string, limit: number, before?: string): Promise<QueryListing> {
    return this.read("list", node, { limit: Math.min(100, Math.max(1, limit)), before });
  }

  detail(node: string, recordId: string): Promise<QueryDetail | null> {
    return this.read("detail", node, { recordId });
  }

  /** Finite drain. Forced shutdown can lose pending records. */
  async close(timeoutMs = 5000): Promise<boolean> {
    this.closing = true;
    if (this.queue.length) {
      let done!: () => void;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        done = resolve;
        this.waiters.add(done);
        timer = setTimeout(resolve, timeoutMs);
      });
      clearTimeout(timer);
      this.waiters.delete(done);
    }
    const flushed = this.queue.length === 0 && this.state !== "disabled";
    if (this.queue.length) this.fail("shutdown drain timed out");
    this.worker.terminate();
    this.state = "closed";
    this.rejectReads();
    return flushed;
  }
}
