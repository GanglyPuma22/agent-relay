// Undelivered inbox payloads live as files under <data dir>/file-inbox/<id>; SQLite keeps only metadata.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { FILE_INBOX_ID, FileBodyTooLarge } from "../shared/file-inbox.ts";
import { migrate } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

const TEMP_PREFIX = ".tmp-";
/** Temp files older than this are abandoned uploads; the periodic sweep removes them. */
export const STALE_TEMP_MS = 60 * 60_000;

export function payloadPath(dir: string, id: string): string {
  if (!FILE_INBOX_ID.test(id)) throw new Error("invalid file inbox id");
  return join(dir, id);
}

export function ensurePayloadDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode only applies when it creates the folder; tighten an existing one too.
  if (process.platform !== "win32") chmodSync(dir, 0o700);
}

/**
 * Best effort: a file that cannot be deleted now (on Windows, one a download still has open) is left
 * for the periodic sweep, since its row is already received or gone. On POSIX an open download keeps
 * reading the unlinked file.
 */
export function removePayload(dir: string | undefined, id: string): boolean {
  if (!dir) return true;
  try {
    unlinkSync(payloadPath(dir, id));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function syncDir(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeAll(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
}

export interface SpooledPayload {
  temp: string;
  size: number;
  sha256: string;
}

/**
 * Streams a body into a private temp file while hashing, reading at most `limit` bytes.
 * The temp file is fsynced; it is removed on any failure.
 */
export async function spoolBody(
  dir: string, body: ReadableStream<Uint8Array> | null, limit: number,
  /** Called after each chunk is written with the running total; throwing aborts the upload. */
  onWritten?: (written: number) => void,
): Promise<SpooledPayload> {
  ensurePayloadDir(dir);
  const temp = join(dir, `${TEMP_PREFIX}${crypto.randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  const hash = createHash("sha256");
  let size = 0;
  let ok = false;
  const reader = body?.getReader();
  try {
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.byteLength > limit) {
          void reader.cancel().catch(() => {});
          throw new FileBodyTooLarge();
        }
        writeAll(fd, value);
        hash.update(value);
        size += value.byteLength;
        if (onWritten) {
          try {
            onWritten(size);
          } catch (error) {
            void reader.cancel().catch(() => {});
            throw error;
          }
        }
      }
    }
    fsyncSync(fd);
    ok = true;
    return { temp, size, sha256: hash.digest("hex") };
  } finally {
    reader?.releaseLock();
    closeSync(fd);
    if (!ok) discardTemp(temp);
  }
}

export function discardTemp(temp: string): void {
  try { unlinkSync(temp); } catch { /* already gone */ }
}

/** Moves a spooled temp file to its payload name and makes the rename durable. */
export function publishPayload(dir: string, temp: string, id: string): void {
  renameSync(temp, payloadPath(dir, id));
  syncDir(dir);
}

/**
 * Removes payload files without an undelivered row and leftover temp files. Tolerates either half of
 * an interrupted upload, receipt, cancel or migration 022 (files are written before the DB commits).
 * At startup every temp file goes (`tempMaxAgeMs` 0). The periodic sweep passes an age so uploads
 * still in flight keep their temp files; it also retries payloads whose delete failed earlier (on
 * Windows a file that a download still has open cannot be deleted). It never throws for one file.
 */
export function sweepPayloads(db: Database, dir: string, tempMaxAgeMs = 0, now = Date.now()): { removed: number } {
  const queued = db.query("SELECT id FROM file_inbox WHERE received_at IS NULL");
  return sweepFiles(dir, new Set((queued.all() as { id: string }[]).map((r) => r.id)), tempMaxAgeMs, now);
}

/** Removes the payload files in `dir` that aren't `live`, and temp files older than `tempMaxAgeMs`. */
export function sweepFiles(dir: string, live: Set<string>, tempMaxAgeMs: number, now: number): { removed: number } {
  ensurePayloadDir(dir);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const stale = name.startsWith(TEMP_PREFIX)
        ? tempMaxAgeMs === 0 || now - statSync(path).mtimeMs >= tempMaxAgeMs
        : FILE_INBOX_ID.test(name) && !live.has(name);
      if (!stale) continue;
      unlinkSync(path);
      removed++;
    } catch { /* retried on the next sweep */ }
  }
  return { removed };
}

function hasPayloadColumn(db: Database): boolean {
  const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'file_inbox'").get();
  if (!table) return false;
  return (db.query("PRAGMA table_info(file_inbox)").all() as { name: string }[]).some((c) => c.name === "payload");
}

/**
 * Before migration 022: writes each undelivered BLOB payload to its file (temp, fsync, rename, dir
 * fsync), then records the exported IDs in one transaction. 022 refuses to drop the column while any
 * undelivered BLOB is unrecorded, so a crash at any point leaves either the blobs or the files.
 */
export function exportBlobPayloads(db: Database, dir: string): number {
  if (!hasPayloadColumn(db)) return 0;
  ensurePayloadDir(dir);
  db.exec("CREATE TABLE IF NOT EXISTS file_inbox_exported (id TEXT PRIMARY KEY)");
  const ids = (db.query(`SELECT id FROM file_inbox WHERE received_at IS NULL AND payload IS NOT NULL
    AND id NOT IN (SELECT id FROM file_inbox_exported)`).all() as { id: string }[]).map((r) => r.id);
  const read = db.query("SELECT payload FROM file_inbox WHERE id = ?");
  for (const id of ids) {
    const { payload } = read.get(id) as { payload: Uint8Array };
    const temp = join(dir, `${TEMP_PREFIX}${crypto.randomUUID()}`);
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeAll(fd, payload);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      discardTemp(temp);
      throw error;
    }
    closeSync(fd);
    renameSync(temp, payloadPath(dir, id));
  }
  if (ids.length) syncDir(dir);
  const mark = db.query("INSERT OR IGNORE INTO file_inbox_exported (id) VALUES (?)");
  db.transaction(() => { for (const id of ids) mark.run(id); })();
  return ids.length;
}

/** The server's migrate: export inbox BLOBs to files first (see migration 022), then apply migrations. */
export function migrateServerDb(db: Database, payloadDir: string): void {
  exportBlobPayloads(db, payloadDir);
  migrate(db, MIGRATIONS);
}
