import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { isHubProcess } from "./exec/procs.ts";

/**
 * Whether the pid in a lock file is a running hub agent. A lock left behind
 * by a killed agent (Stop-Process, schtasks /End) holds a pid the OS may
 * already have given to another program, so it must be a hub process too.
 */
const isLockHolder = isHubProcess;

export interface LockSnapshot {
  ino: number;
  mtimeMs: number;
  text: string;
}

export function lockSnapshot(path: string): LockSnapshot | null {
  try {
    const st = statSync(path);
    return { ino: st.ino, mtimeMs: st.mtimeMs, text: readFileSync(path, "utf8") };
  } catch {
    return null;
  }
}

/**
 * Removes a lock judged stale without racing another process doing the
 * same: only under `<path>.takeover` (created exclusively), and only if it
 * is still the file that was judged (same inode, mtime and content), not a
 * fresh lock someone created since. A guard left by a crash expires.
 */
export function removeStaleLock(path: string, seen: LockSnapshot): void {
  const guard = `${path}.takeover`;
  try {
    closeSync(openSync(guard, "wx"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    try {
      if (Date.now() - statSync(guard).mtimeMs > 10_000) rmSync(guard, { force: true });
    } catch {
      // gone meanwhile
    }
    return;
  }
  try {
    const now = lockSnapshot(path);
    if (now && now.ino === seen.ino && now.mtimeMs === seen.mtimeMs && now.text === seen.text) rmSync(path, { force: true });
  } finally {
    rmSync(guard, { force: true });
  }
}

/**
 * True if the lock was acquired (no live holder); false if another instance
 * holds it. The file is created exclusively, so two processes starting
 * together can't both get it; a lock whose pid is gone is removed first.
 */
export function acquireLock(lockPath: string): boolean {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const seen = lockSnapshot(lockPath);
    if (!seen) continue; // removed meanwhile
    const pid = Number(seen.text.trim());
    if (Number.isInteger(pid) && pid > 0) {
      if (isLockHolder(pid)) return false;
    } else if (Date.now() - seen.mtimeMs < 5_000) {
      return false; // just created, its pid not written yet
    }
    removeStaleLock(lockPath, seen);
  }
  return false;
}

export function releaseLock(lockPath: string): void {
  try {
    rmSync(lockPath);
  } catch {
    // already gone; nothing to do
  }
}
