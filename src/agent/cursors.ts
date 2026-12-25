/**
 * Persists per-unit ingestion cursors at `<dataDir>/cursors.json`. Written
 * atomically (temp file + rename) and ONLY after the server has
 * acknowledged the batch that cursor reflects — see src/agent/ingest.ts.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface CursorEntry {
  /** Opaque, adapter-specific cursor (JSONL {path,fileId,offset} or openclaw {watermark}). */
  cursor: unknown;
}

export type CursorFile = Record<string, CursorEntry>;

export function loadCursors(path: string): CursorFile {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CursorFile;
  } catch {
    return {}; // a corrupt cursors.json shouldn't block ingestion; units just re-backfill
  }
}

export function saveCursors(path: string, cursors: CursorFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(cursors, null, 2));
    renameSync(tmp, path);
  } catch (err) {
    // A full disk fails every save; without this each one left an empty temp file behind.
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the save's own error is the one worth reporting
    }
    throw err;
  }
}

/** Removes temp files left by saves that were cut short (a kill, or a full disk before the cleanup above existed). */
export function removeStaleCursorTemps(path: string): void {
  const prefix = `${basename(path)}.tmp-`;
  let names: string[];
  try {
    names = readdirSync(dirname(path));
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try {
      rmSync(join(dirname(path), name), { force: true });
    } catch {
      // still held or not ours to remove; it's only clutter
    }
  }
}

/** Changes whenever the file is replaced; "" when it doesn't exist. */
export function cursorsStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}
