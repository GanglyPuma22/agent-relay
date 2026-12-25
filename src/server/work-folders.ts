/**
 * Which run folders still hold edits nobody committed. A run's node says so when the run ends; after that
 * someone may commit them or delete the folder without hub hearing of it, so each node's agent looks again
 * a few times a day (src/agent/folders.ts) at the folders `foldersToCheck` names. Only looked at, never touched.
 *
 * One row per folder, named by its thread's first run (the folder's own name). Runs that edited someone's own
 * checkout (--in-place) aren't in here: what isn't committed there may be anyone's.
 */
import type { Database } from "bun:sqlite";
import type { RunChanges, WorkFoldersResponse } from "../shared/api.ts";
import { RunError } from "./runs.ts";

/** Folders one pass of an agent looks at; the ones never looked at, then the longest ago, come first. */
export const FOLDERS_PER_PASS = 200;

const ACTIVE = "('queued', 'claimed', 'running')";
const preflight = (path: string) => `(CASE WHEN json_valid(r.preflight_json) THEN json_extract(r.preflight_json, '${path}') END)`;
/** The repository of run `r`, as its node reported it before starting the model. */
export const COMMON_DIR = preflight("$.git.common_dir");
/** Runs (as `r`) that start a thread with a git worktree of its own that is still there. */
export const HAS_WORKTREE = `r.workdir_id IS NULL AND r.profile = 'edit' AND r.harness != 'openclaw' AND r.started_at IS NOT NULL
  AND r.workdir_removed_at IS NULL AND ${COMMON_DIR} IS NOT NULL
  AND (r.repo IS NOT NULL OR ${preflight("$.strategy")} = 'worktree')
  AND NOT EXISTS (SELECT 1 FROM runs a WHERE (a.id = r.id OR a.workdir_id = r.id) AND a.state IN ${ACTIVE})`;

/** A run in this folder ended: what its node found there. Null: it didn't say, so the next look has to; edits known from before stay listed until then. */
export function folderLeft(db: Database, folder: string, changes: RunChanges | null, now: number): void {
  if (changes?.in_place) return;
  if (!changes) db.query("DELETE FROM work_folders WHERE run_id = ? AND (uncommitted IS NULL OR uncommitted = 0)").run(folder);
  else recordFolder(db, folder, changes.uncommitted, changes.uncommitted === null ? "git status failed when the run ended" : null, now);
}

function recordFolder(db: Database, folder: string, uncommitted: number | null, error: string | null, now: number): void {
  db.query(
    `INSERT INTO work_folders (run_id, uncommitted, error, checked_at, found_at) VALUES (?1, ?2, ?3, ?4, CASE WHEN ?2 > 0 THEN ?4 END)
     ON CONFLICT (run_id) DO UPDATE SET uncommitted = ?2, error = ?3, checked_at = ?4,
       found_at = CASE WHEN ?2 = 0 THEN NULL ELSE COALESCE(found_at, excluded.found_at) END`,
  ).run(folder, uncommitted, error, now);
}

/** The folders on `node` worth a look: never looked at, unreadable last time, or with edits the last time. A clean one stays clean until its next run. */
export function foldersToCheck(db: Database, node: string): WorkFoldersResponse["folders"] {
  return db
    .query(
      `SELECT r.id, ${COMMON_DIR} AS common_dir FROM runs r LEFT JOIN work_folders f ON f.run_id = r.id
       WHERE r.target_node = ? AND ${HAS_WORKTREE} AND (f.run_id IS NULL OR f.uncommitted IS NULL OR f.uncommitted > 0)
       ORDER BY f.checked_at IS NOT NULL, f.checked_at, r.created_at DESC, r.id LIMIT ?`,
    )
    .all(node, FOLDERS_PER_PASS) as WorkFoldersResponse["folders"];
}

/** What `node`'s agent found. Folders that aren't its own, or that a run has started in since, are left as they are. Returns how many were taken. */
export function reportFolders(db: Database, node: string, body: unknown, now: number): number {
  const folders = (body as { folders?: unknown } | undefined)?.folders;
  if (!Array.isArray(folders) || folders.length > FOLDERS_PER_PASS) throw new RunError(400, "invalid_request", `folders must be a list of at most ${FOLDERS_PER_PASS}`);
  const mine = db.query(`SELECT 1 FROM runs r WHERE r.id = ? AND r.target_node = ? AND ${HAS_WORKTREE}`);
  return db.transaction(() => {
    let taken = 0;
    for (const f of folders as Record<string, unknown>[]) {
      if (typeof f?.id !== "string" || !mine.get(f.id, node)) continue;
      const n = typeof f.uncommitted === "number" && Number.isSafeInteger(f.uncommitted) && f.uncommitted >= 0 ? f.uncommitted : null;
      const error = n === null ? (typeof f.error === "string" ? f.error.replace(/\s+/g, " ").slice(0, 200) : "not said") : null;
      recordFolder(db, f.id, n, error, now);
      taken++;
    }
    return taken;
  })();
}
