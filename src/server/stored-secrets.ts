/**
 * Finds, and on request replaces, secrets that an older build stored before it knew their form.
 * Everything here reports counts by kind, machine and date. A value is never returned, logged or
 * put in an error: the redactor hands over the kind only.
 *
 * `scanStoredSecrets` opens the database read-only and reads it in short pages, so it can run beside
 * the server. `cleanStoredSecrets` rewrites rows and needs the server stopped.
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { redactText } from "../agent/redact.ts";
import { TERMINAL_RUN_STATES } from "../shared/api.ts";
import { chunkText, isEmbeddable } from "./embed/chunk.ts";
import { MIGRATIONS } from "./migrations.ts";

interface Place {
  /** What the report calls it. */
  where: string;
  table: string;
  /** SQL for the machine and the time (epoch ms) of a row `t`. */
  node: string;
  ts: string;
  text?: string[];
  json?: string[];
  /** Rows read at once: small where one row can be megabytes. */
  page: number;
  /** SQL true for rows a clean may rewrite. Default: all; "0": none. */
  cleanable?: string;
}

const FINISHED = `t.state IN (${TERMINAL_RUN_STATES.map((s) => `'${s}'`).join(", ")})`;

/** SQL for a column of the job a row belongs to. */
const ofRun = (column: string, otherwise: string) => `coalesce((SELECT r.${column} FROM runs r WHERE r.id = t.run_id), ${otherwise})`;

const PLACES: Place[] = [
  {
    where: "sessions",
    table: "events",
    node: "coalesce((SELECT s.node FROM sessions s WHERE s.id = t.session_id), 'unknown')",
    ts: "t.ts",
    text: ["text"],
    page: 1000,
  },
  { where: "session titles", table: "sessions", node: "t.node", ts: "coalesce(t.last_event_at, t.started_at)", text: ["title"], page: 5000 },
  {
    // A waiting or running job needs its prompt as it was written, and an open question is closed by a
    // later job with the same prompt (resolveQuestions).
    where: "jobs",
    table: "runs",
    node: "t.target_node",
    ts: "t.created_at",
    text: ["title", "prompt", "final_text", "error", "question", "activity", "route_note", "model_note", "notify_error"],
    json: ["approval_json", "approvals_json", "denials_json", "preflight_json", "work_json"],
    page: 200,
    cleanable: `${FINISHED} AND NOT (t.state IN ('needs_input', 'blocked') AND t.resolved_at IS NULL)`,
  },
  // Replies in the same thread copy these.
  { where: "job permissions", table: "runs", node: "t.target_node", ts: "t.created_at", json: ["access_json", "asked_json"], page: 1000, cleanable: "0" },
  { where: "jobs", table: "run_joins", node: ofRun("target_node", "'unknown'"), ts: ofRun("created_at", "NULL"), text: ["note"], page: 5000 },
  { where: "jobs", table: "dropped_runs", node: ofRun("target_node", "'unknown'"), ts: "t.dropped_at", text: ["reason"], page: 5000 },
  { where: "unfinished work", table: "work_folders", node: ofRun("target_node", "'unknown'"), ts: "t.checked_at", text: ["error"], page: 5000 },
  { where: "unfinished work", table: "pull_requests", node: "'server'", ts: "t.created_at", text: ["title"], page: 5000 },
  { where: "unfinished work", table: "pull_request_checks", node: "'server'", ts: "t.tried_at", text: ["error"], page: 5000 },
  { where: "raw transcript copies", table: "raw_fetches", node: "t.node", ts: "t.created_at", text: ["content", "error"], page: 1 },
  {
    where: "service requests",
    table: "service_requests",
    node: "t.requester_node",
    ts: "t.created_at",
    text: ["prompt", "response"],
    page: 100,
    cleanable: "t.state IN ('delivered', 'expired')",
  },
  { where: "routing log", table: "route_decisions", node: "t.requester", ts: "t.created_at", text: ["task", "error"], json: ["decision_json"], page: 500 },
  { where: "routing log", table: "model_decisions", node: "t.requester", ts: "t.created_at", text: ["task", "error"], json: ["decision_json"], page: 500 },
  { where: "notes", table: "notes", node: "t.node", ts: "t.created_at", text: ["text"], page: 1000 },
  { where: "search log", table: "usage_log", node: "t.node", ts: "t.ts", text: ["query"], page: 5000 },
  { where: "source errors", table: "sources", node: "t.node", ts: "t.last_ingest_at", text: ["last_error"], page: 1000 },
  { where: "health checks", table: "health_targets", node: "t.node", ts: "t.checked_at", text: ["reason", "notice_error"], json: ["detail_json"], page: 1000 },
  { where: "health checks", table: "health_checks", node: "t.node", ts: "t.checked_at", text: ["reason"], page: 5000 },
  // Skill files, compared byte for byte when a request is retried.
  { where: "skill changes", table: "skill_operations", node: "t.node", ts: "t.created_at", json: ["input_json", "response_json"], page: 1, cleanable: "0" },
  { where: "waiting files (names)", table: "file_inbox", node: "t.sender", ts: "t.queued_at", text: ["filename"], page: 1000, cleanable: "0" },
  { where: "files between people (names and reasons)", table: "team_files", node: "COALESCE(t.asked_node, t.owner_node, t.started_by)", ts: "t.created_at", text: ["asked_what", "asked_why", "offer_why", "filename"], page: 1000, cleanable: "0" },
  // Files people chose to share, stored with a checksum: reported, never rewritten.
  { where: "file library", table: "file_library", node: "t.owner", ts: "t.created_at", text: ["filename", "payload"], page: 1, cleanable: "0" },
];

export interface SecretCount {
  kind: string;
  machine: string;
  /** "2026-12", or "2026-12-21" by day. */
  date: string;
  where: string;
  matches: number;
}

export interface SecretScan {
  counts: SecretCount[];
  matches: number;
  /** Records (messages, jobs, …) with at least one match, and how many were read. */
  records: number;
  scanned: number;
  /** Messages with a match that have a vector now, so their text went to the embedding provider. */
  embedded: number;
  /** Matches a clean leaves alone: see `cleanable` in PLACES. */
  notCleanable: number;
}

export interface ScanOptions {
  extraPatterns?: string[];
  by?: "month" | "day";
  onProgress?: (scanned: number, where: string) => void;
}

interface Row {
  id: number;
  node: string;
  ts: number | null;
  cleanable: number;
  [column: string]: unknown;
}

function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactJson(v, redact));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (typeof child !== "string") return [key, redactJson(child, redact)];
      // {"password": "…"}: the name is what gives the value away.
      const next = redact(child);
      const pair = JSON.stringify({ [key]: child });
      return [key, next === child && redact(pair) !== pair ? "[REDACTED:credential]" : next];
    }),
  );
}

/** Reads every stored text and calls `onRow` for each row the redactor would change. */
function walk(
  db: Database,
  options: ScanOptions,
  onRow?: (place: Place, row: Row, changed: Record<string, string>) => void,
): SecretScan {
  const counts = new Map<string, SecretCount>();
  const result: SecretScan = { counts: [], matches: 0, records: 0, scanned: 0, embedded: 0, notCleanable: 0 };
  const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
  const isEmbedded = tables.has("chunks") ? db.query("SELECT 1 FROM chunks WHERE event_id = ? AND status = 'done' LIMIT 1") : null;

  for (const place of PLACES) {
    if (!tables.has(place.table)) continue;
    const have = new Set((db.query(`PRAGMA table_info(${place.table})`).all() as { name: string }[]).map((c) => c.name));
    if (place.table === "runs" && !have.has("resolved_at")) continue; // a database from before migration 024
    const text = (place.text ?? []).filter((c) => have.has(c));
    const json = (place.json ?? []).filter((c) => have.has(c));
    // Each page is a read of its own, so the server's checkpoints are never held up for the whole scan.
    const read = db.query(
      `SELECT t.rowid AS id, ${place.node} AS node, ${place.ts} AS ts, (${place.cleanable ?? "1"}) AS cleanable,
         ${[...text, ...json].map((c) => `t.${c} AS ${c}`).join(", ")}
       FROM ${place.table} t WHERE t.rowid > ? ORDER BY t.rowid LIMIT ${place.page}`,
    );
    for (let after = -1; ; ) {
      const rows = read.all(after) as Row[];
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.id;
      for (const row of rows) {
        const kinds: string[] = [];
        const redact = (value: string) => redactText(value, options.extraPatterns, (kind) => kinds.push(kind));
        const changed: Record<string, string> = {};
        for (const column of [...text, ...json]) {
          const value = asText(row[column]);
          if (value === undefined) continue;
          let next: string;
          if (json.includes(column)) {
            try {
              next = JSON.stringify(redactJson(JSON.parse(value), redact));
              if (kinds.length === 0) next = value; // only the spacing differs
            } catch {
              next = redact(value);
            }
          } else next = redact(value);
          if (next !== value) changed[column] = next;
        }
        if (Object.keys(changed).length === 0) continue;
        result.records++;
        result.matches += kinds.length;
        if (!row.cleanable) result.notCleanable += kinds.length;
        if (place.table === "events" && isEmbedded?.get(row.id)) result.embedded++;
        const date = dateOf(row.ts, options.by);
        for (const kind of kinds) {
          const key = JSON.stringify([kind, row.node, date, place.where]);
          const count = counts.get(key);
          if (count) count.matches++;
          else counts.set(key, { kind, machine: row.node, date, where: place.where, matches: 1 });
        }
        onRow?.(place, row, changed);
      }
      result.scanned += rows.length;
      options.onProgress?.(result.scanned, place.where);
    }
  }
  result.counts = [...counts.values()].sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) || a.machine.localeCompare(b.machine) || a.date.localeCompare(b.date) || a.where.localeCompare(b.where),
  );
  return result;
}

/** The column a scan reads or not, for the test that every text column of the schema was thought about. */
export const SCANNED_COLUMNS = new Set(PLACES.flatMap((p) => [...(p.text ?? []), ...(p.json ?? [])].map((c) => `${p.table}.${c}`)));

function dateOf(ts: number | null, by: ScanOptions["by"]): string {
  const date = new Date(ts ?? NaN);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString().slice(0, by === "day" ? -14 : -17);
}

/** A column's text; undefined for nothing to read, a binary file included. */
function asText(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (!(value instanceof Uint8Array) || value.length === 0 || value.subarray(0, 8192).includes(0)) return undefined;
  return new TextDecoder().decode(value);
}

/** Counts what is stored unhidden. Opens the database read-only: it can't change a row. */
export function scanStoredSecrets(dbPath: string, options: ScanOptions = {}): SecretScan {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
    return walk(db, options);
  } finally {
    db.close();
  }
}

/** Nothing was changed. */
export class CleanRefused extends Error {}
/** Rows may be replaced already, but old text can still be in the file's free pages. */
export class CleanUnfinished extends Error {}

/**
 * Left beside the database while a clean runs. If it is still there, the clean was cut off: the rows look
 * clean, so a scan finds nothing, while the file may still hold the old text.
 */
const unfinishedMark = (dbPath: string) => `${realpathSync(dbPath)}.clean-unfinished`;
export const cleanWasCutOff = (dbPath: string): boolean => existsSync(unfinishedMark(dbPath));

/** Where SQLite puts VACUUM's scratch file. */
function scratchFolder(): string {
  const candidates = [process.env.SQLITE_TMPDIR, process.env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"];
  return candidates.find((p) => p && existsSync(p)) ?? tmpdir();
}

/** Refuses when a disk can't hold what a clean writes to it. */
function checkRoom(needs: [folder: string, bytes: number][]): void {
  const disks = new Map<number, { free: number; need: number }>();
  for (const [folder, bytes] of needs) {
    const { bavail, bsize } = statfsSync(folder);
    const disk = disks.get(statSync(folder).dev) ?? { free: bavail * bsize, need: 0 };
    disk.need += bytes;
    disks.set(statSync(folder).dev, disk);
  }
  if ([...disks.values()].some((d) => d.need > d.free)) {
    throw new CleanRefused("not enough free disk space for the copy and the rewrite (up to four times the database's size, some of it in the temp folder)");
  }
}

export interface CleanResult extends SecretScan {
  /** Matches still there afterwards that a clean could have replaced; 0 when it worked. */
  left: number;
}

/**
 * Replaces what the scan counts, after copying the database to `backupPath` (a new file, which then
 * holds the secrets this removes). Old text is also cleared from the search index and from freed pages.
 * Changed messages lose their vectors and are embedded again, from the new text, once the server runs.
 */
export function cleanStoredSecrets(databasePath: string, backupPath: string, options: ScanOptions = {}): CleanResult {
  const dbPath = realpathSync(databasePath);
  const here = dirname(dbPath);
  if (!existsSync(dirname(backupPath))) throw new CleanRefused("the backup file's folder doesn't exist");
  const there = realpathSync(dirname(backupPath));
  // SQLite treats these names as its own and would delete the backup.
  if (["-wal", "-shm", "-journal", ".clean-unfinished"].some((end) => join(there, basename(backupPath)) === dbPath + end)) {
    throw new CleanRefused("that name is taken by the database itself: give the backup another one");
  }
  const wal = `${dbPath}-wal`;
  const size = statSync(dbPath).size + (existsSync(wal) ? statSync(wal).size : 0);
  checkRoom([
    [there, size * 1.1],
    [here, size * 1.2],
    [scratchFolder(), size * 1.2],
  ]);

  const db = new Database(dbPath, { readwrite: true, create: false });
  const mark = unfinishedMark(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 2000; PRAGMA locking_mode = EXCLUSIVE; PRAGMA foreign_keys = ON;");
    try {
      // Leaving WAL needs every other connection closed, so this fails while a server is running,
      // and the exclusive lock then keeps one from starting until this is done.
      const { journal_mode } = db.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string };
      if (journal_mode !== "delete") throw new Error("in use");
      db.exec("BEGIN EXCLUSIVE; COMMIT;");
    } catch {
      throw new CleanRefused("the database is in use: stop the hub server first");
    }
    const known = db.query("SELECT name FROM sqlite_master WHERE name = 'schema_migrations'").get()
      ? new Set((db.query("SELECT id FROM schema_migrations").all() as { id: string }[]).map((m) => m.id))
      : new Set<string>();
    if (MIGRATIONS.some((m) => !known.has(m.id))) throw new CleanRefused("the database is from an older version: start this version's server once, then stop it");

    backUp(db, backupPath);
    writeFileSync(mark, "");
    try {
      const scan = replaceAll(db, options);
      db.exec("INSERT INTO events_fts(events_fts) VALUES ('optimize')");
      db.exec("VACUUM");
      db.exec("INSERT INTO events_fts(events_fts, rank) VALUES ('integrity-check', 1)");
      const after = walk(db, options);
      db.exec("PRAGMA journal_mode = WAL");
      rmSync(mark);
      return { ...scan, left: after.matches - after.notCleanable };
    } catch (err) {
      throw new CleanUnfinished((err as Error).message);
    }
  } finally {
    db.close();
  }
}

/** Copies the database to a new file and checks the copy. */
function backUp(db: Database, backupPath: string): void {
  let fd: number;
  try {
    fd = openSync(backupPath, "wx", 0o600);
  } catch {
    throw new CleanRefused("could not create the backup file; it must not exist yet");
  }
  closeSync(fd);
  db.query("VACUUM INTO ?").run(backupPath);
  const count = (d: Database) => (d.query("SELECT count(*) AS n FROM events").get() as { n: number }).n;
  const copy = new Database(backupPath, { readonly: true });
  try {
    const { quick_check } = copy.query("PRAGMA quick_check").get() as { quick_check: string };
    if (quick_check !== "ok" || count(copy) !== count(db)) throw new CleanRefused("the backup copy did not check out; nothing was changed");
  } finally {
    copy.close();
  }
}

/** Replaces every value in one transaction, and queues new vectors for the messages that changed. */
function replaceAll(db: Database, options: ScanOptions): SecretScan {
  db.exec("PRAGMA secure_delete = ON;");
  const dropChunks = db.query("DELETE FROM chunks WHERE event_id = ?");
  const addChunk = db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status) VALUES (?, ?, ?, ?, 'pending')");
  const eventOf = db.query("SELECT session_id, role FROM events WHERE id = ?");
  const embedded = (db.query("SELECT value FROM embed_state WHERE key = 'last_event_id'").get() as { value: number } | null)?.value ?? 0;
  return db.transaction(() =>
    walk(db, options, (place, row, changed) => {
      if (!row.cleanable) return;
      const columns = Object.keys(changed);
      db.query(`UPDATE ${place.table} SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`).run(
        ...columns.map((c) => changed[c]!),
        row.id,
      );
      if (place.table !== "events" || row.id > embedded) return; // later ones are chunked when the server gets to them
      // Without vectors before (a copy, a tool's output), none now.
      if (dropChunks.run(row.id).changes === 0) return;
      const event = eventOf.get(row.id) as { session_id: string; role: string };
      if (!isEmbeddable(event.role, changed.text!)) return;
      for (const range of chunkText(changed.text!)) addChunk.run(row.id, event.session_id, range.start, range.end);
    }),
  )();
}
