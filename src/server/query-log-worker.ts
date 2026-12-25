/** Worker for the private evaluation database. It never opens hub.sqlite. */
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { redactText } from "../agent/redact.ts";
import type { QueryLogCallers, QueryRecordInput, QuerySummary } from "./query-log.ts";

declare const self: Worker;

interface Policy {
  callers: QueryLogCallers;
  patterns: string[];
  retentionMs: number;
  maxStoredRecords: number;
  maxStoredBytes: number;
  maxRecordBytes: number;
}
type Request = ({ type: "init"; path: string } & Policy) |
  { type: "write"; metadata: string; response?: string } |
  { type: "list"; node: string; id: number; limit: number; before?: string } |
  { type: "detail"; node: string; id: number; recordId: string };

const APPLICATION_ID = 0x48514531;
let db: Database;
let policy: Policy;
let sweep: ReturnType<typeof setInterval> | undefined;

function closeWorker(): void {
  clearInterval(sweep);
  try { db?.close(); } catch { /* Keep failure messages free of SQLite details. */ }
  self.postMessage({ type: "failed" });
}

/** Refuse unrelated files before opening them with SQLite or changing modes. */
function isExistingHistory(path: string): boolean {
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("invalid query evaluation file");
  const header = Buffer.alloc(100);
  const file = openSync(path, "r");
  try {
    if (readSync(file, header, 0, 100, 0) !== 100 || header.subarray(0, 16).toString() !== "SQLite format 3\0" || header.readUInt32BE(68) !== APPLICATION_ID) {
      throw new Error("unrecognized query evaluation file");
    }
  } finally { closeSync(file); }
  const existing = new Database(path, { readonly: true });
  try {
    const tables = existing.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
    if (tables.length === 0) return true; // Initialization stopped after the ownership stamp.
    if (tables.length !== 1 || tables[0]!.name !== "query_results") throw new Error("invalid evaluation schema");
    const columns = existing.query("PRAGMA table_info(query_results)").all() as { name: string; type: string }[];
    const expected = ["id:TEXT", "node:TEXT", "completed_at:INTEGER", "has_payload:INTEGER", "summary:TEXT", "detail:TEXT", "bytes:INTEGER"];
    if (JSON.stringify(columns.map(({ name, type }) => `${name}:${type}`)) !== JSON.stringify(expected)) throw new Error("invalid evaluation schema");
    return true;
  } finally { existing.close(); }
}

function redact(value: unknown): unknown {
  if (typeof value === "string") return redactText(value, policy.patterns);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [redactText(key, policy.patterns), redact(child)]));
  return value;
}

function cutoff(): number { return Date.now() - policy.retentionMs; }

function trimCaller(node: string): void {
  db.query(`
    DELETE FROM query_results WHERE node = ? AND id IN (
      SELECT id FROM (
        SELECT id,
          ROW_NUMBER() OVER (ORDER BY completed_at DESC, id DESC) AS position,
          SUM(bytes) OVER (ORDER BY completed_at DESC, id DESC ROWS UNBOUNDED PRECEDING) AS running_bytes
        FROM query_results WHERE node = ?
      ) WHERE position > ? OR running_bytes > ?
    )
  `).run(node, node, policy.maxStoredRecords, policy.maxStoredBytes);
}

function purgeExpired(): void { db.query("DELETE FROM query_results WHERE completed_at <= ?").run(cutoff()); }

function initialize(message: Extract<Request, { type: "init" }>): void {
  policy = message;
  if (!isExistingHistory(message.path)) {
    mkdirSync(dirname(message.path), { recursive: true, mode: 0o700 });
    closeSync(openSync(message.path, "wx", 0o600));
  }
  chmodSync(message.path, 0o600);
  db = new Database(message.path, { strict: true });
  db.exec(`PRAGMA auto_vacuum=FULL; PRAGMA application_id=${APPLICATION_ID};
    PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS query_results (
      id TEXT PRIMARY KEY NOT NULL, node TEXT NOT NULL, completed_at INTEGER NOT NULL,
      has_payload INTEGER NOT NULL, summary TEXT NOT NULL, detail TEXT NOT NULL, bytes INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS query_results_caller_time ON query_results (node, completed_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS query_results_expiration ON query_results (completed_at);`);
  db.transaction(() => {
    purgeExpired();
    const nodes = db.query("SELECT DISTINCT node FROM query_results").all() as { node: string }[];
    for (const { node } of nodes) {
      if (!Object.hasOwn(policy.callers, node)) {
        db.query("DELETE FROM query_results WHERE node = ?").run(node);
        continue;
      }
      if (policy.callers[node]?.capture_payload !== true) db.query("DELETE FROM query_results WHERE node = ? AND has_payload = 1").run(node);
      trimCaller(node);
    }
  })();
  sweep = setInterval(() => {
    try { purgeExpired(); }
    catch { closeWorker(); }
  }, Math.min(policy.retentionMs, 60_000));
}

function write(message: Extract<Request, { type: "write" }>): boolean {
  const { request, build, schema_version, ...metadata } = JSON.parse(message.metadata) as Omit<QueryRecordInput, "payload"> & {
    request?: unknown; build: string; schema_version: number;
  };
  if (!Object.hasOwn(policy.callers, metadata.node) || metadata.completed_at <= cutoff()) return false;
  const hasPayload = policy.callers[metadata.node]?.capture_payload === true && message.response !== undefined;
  const id = crypto.randomUUID();
  const summary = JSON.stringify({ ...metadata, id, has_payload: hasPayload } satisfies QuerySummary);
  const detail = JSON.stringify({ build, schema_version, ...(hasPayload ? {
    request: redact(request), response: redact(JSON.parse(message.response!)),
  } : {}) });
  const bytes = Buffer.byteLength(summary) + Buffer.byteLength(detail);
  if (bytes > policy.maxStoredBytes || bytes > policy.maxRecordBytes) return false;
  db.transaction(() => {
    db.query("INSERT INTO query_results (id,node,completed_at,has_payload,summary,detail,bytes) VALUES (?,?,?,?,?,?,?)")
      .run(id, metadata.node, metadata.completed_at, Number(hasPayload), summary, detail, bytes);
    db.query("DELETE FROM query_results WHERE node = ? AND completed_at <= ?").run(metadata.node, cutoff());
    trimCaller(metadata.node);
  })();
  return true;
}

function read(message: Extract<Request, { type: "list" | "detail" }>): unknown {
  if (!Object.hasOwn(policy.callers, message.node)) throw new Error("unavailable caller");
  const hasPayload = Number(policy.callers[message.node]?.capture_payload === true);
  const active = "node = ? AND completed_at > ? AND has_payload <= ?";
  const activeBindings = [message.node, cutoff(), hasPayload] as const;
  if (message.type === "detail") {
    const row = db.query(`SELECT summary, detail FROM query_results WHERE ${active} AND id = ?`)
      .get(...activeBindings, message.recordId) as { summary: string; detail: string } | null;
    return row ? { ...JSON.parse(row.summary), ...JSON.parse(row.detail) } : null;
  }
  const count = (db.query(`SELECT COUNT(*) AS count FROM query_results WHERE ${active}`).get(...activeBindings) as { count: number }).count;
  const before = message.before;
  const cursor = before ? db.query(`SELECT completed_at FROM query_results WHERE ${active} AND id = ?`).get(...activeBindings, before) as { completed_at: number } | null : null;
  if (before && !cursor) return { records: [], count };
  const page = cursor ? "AND (completed_at, id) < (?, ?)" : "";
  const bindings = cursor ? [...activeBindings, cursor.completed_at, before!, message.limit] : [...activeBindings, message.limit];
  const rows = db.query(`SELECT summary FROM query_results WHERE ${active} ${page} ORDER BY completed_at DESC, id DESC LIMIT ?`)
    .all(...bindings) as { summary: string }[];
  return { records: rows.map(({ summary }) => JSON.parse(summary)), count };
}

self.onmessage = (event: MessageEvent<Request>) => {
  const message = event.data;
  try {
    if (message.type === "init") {
      initialize(message);
      self.postMessage({ type: "ready" });
    } else if (message.type === "write") {
      self.postMessage({ type: "written", stored: write(message) });
    } else {
      self.postMessage({ type: "read", id: message.id, value: read(message) });
    }
  } catch {
    if (message.type === "list" || message.type === "detail") self.postMessage({ type: "read", id: message.id, error: true });
    else closeWorker();
  }
};
