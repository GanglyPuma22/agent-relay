/**
 * Shared append-only-JSONL cursor logic for the claude and codex adapters.
 *
 * Cursor identity: `fileId` is `${dev}:${ino}` on POSIX (stable across
 * renames, changes if the file is replaced) and `${birthtimeMs}:${sha256
 * of the first line}` on Windows, where `ino` isn't reliable. If the file
 * shrank or its identity changed, we restart at offset 0 (the server's
 * `UNIQUE(session_id, seq)` dedupe absorbs any re-sent lines).
 *
 * Only complete lines (terminated by "\n") are ever returned; a partial
 * trailing line is left for the next read. CRLF is tolerated by stripping
 * a trailing "\r" from each line. A single complete line longer than the
 * read window is skipped (and reported) rather than blocking the cursor.
 */
import { closeSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { platform } from "node:os";

export interface JsonlCursor {
  path: string;
  fileId: string;
  offset: number;
}

export interface RawLine {
  text: string;
  /** Absolute byte offset of this line's first byte in the file. */
  byteOffset: number;
}

export interface ReadNewLinesResult {
  lines: RawLine[];
  fileId: string;
  restarted: boolean;
  /** The offset actually read from (0 if restarted). */
  readOffset: number;
  /** Bytes consumed from `readOffset` that make up the returned complete lines. */
  rawBytesRead: number;
  fileSize: number;
  /** Set when one over-window line was skipped; its bytes are included in rawBytesRead. */
  skippedLongLineBytes?: number;
}

/** Caps how much of a very large backlog file we pull into memory per read. */
const MAX_READ_WINDOW_BYTES = 16 * 1024 * 1024;

function firstLineSha256(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const chunk = buf.subarray(0, n).toString("utf8");
    const nl = chunk.indexOf("\n");
    const firstLine = nl === -1 ? chunk : chunk.slice(0, nl);
    return createHash("sha256").update(firstLine).digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function computeFileId(path: string, st: Stats = statSync(path)): string {
  if (platform() === "win32") {
    return `${Math.round(st.birthtimeMs)}:${firstLineSha256(path)}`;
  }
  return `${st.dev}:${st.ino}`;
}

/** Offset just past the next "\n" at or after `from`, or -1 if the file has none yet. */
function findNextNewline(path: string, from: number, size: number): number {
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(1024 * 1024);
  try {
    for (let pos = from; pos < size; pos += buf.length) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      const i = buf.subarray(0, n).indexOf(0x0a);
      if (i !== -1) return pos + i + 1;
    }
    return -1;
  } finally {
    closeSync(fd);
  }
}

export function readNewLines(
  path: string,
  cursor: JsonlCursor | undefined,
  maxWindowBytes: number = MAX_READ_WINDOW_BYTES,
): ReadNewLinesResult {
  const st = statSync(path);
  // Caught up is the common case on every 5s tick; skip the Windows fileId
  // (which reads + hashes the first line) when nothing was appended.
  if (cursor?.path === path && st.size === cursor.offset && platform() === "win32") {
    return { lines: [], fileId: cursor.fileId, restarted: false, readOffset: cursor.offset, rawBytesRead: 0, fileSize: st.size };
  }
  const fileId = computeFileId(path, st);
  const sameFile = cursor !== undefined && cursor.path === path && cursor.fileId === fileId;

  let restarted = false;
  let readOffset = 0;
  if (sameFile) {
    readOffset = cursor.offset;
    if (st.size < readOffset) {
      readOffset = 0;
      restarted = true;
    }
  } else if (cursor !== undefined) {
    restarted = true; // different fileId: rotated/replaced
  }

  if (readOffset >= st.size) {
    return { lines: [], fileId, restarted, readOffset, rawBytesRead: 0, fileSize: st.size };
  }

  const windowBytes = Math.min(st.size - readOffset, maxWindowBytes);
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(windowBytes);
  try {
    readSync(fd, buf, 0, windowBytes, readOffset);
  } finally {
    closeSync(fd);
  }

  let lastNl = -1;
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i] === 0x0a) {
      lastNl = i;
      break;
    }
  }
  if (lastNl === -1) {
    if (windowBytes === maxWindowBytes) {
      // One line fills the whole window. If it is complete, skip it; waiting
      // would re-read the same window every tick forever.
      const end = findNextNewline(path, readOffset + windowBytes, st.size);
      if (end !== -1) {
        const skipped = end - readOffset;
        return { lines: [], fileId, restarted, readOffset, rawBytesRead: skipped, fileSize: st.size, skippedLongLineBytes: skipped };
      }
    }
    // An incomplete trailing line; wait for the writer to finish it.
    return { lines: [], fileId, restarted, readOffset, rawBytesRead: 0, fileSize: st.size };
  }

  const lines: RawLine[] = [];
  let start = 0;
  for (let i = 0; i <= lastNl; i++) {
    if (buf[i] === 0x0a) {
      let end = i;
      if (end > start && buf[end - 1] === 0x0d) end--; // tolerate CRLF
      lines.push({ text: buf.subarray(start, end).toString("utf8"), byteOffset: readOffset + start });
      start = i + 1;
    }
  }
  return { lines, fileId, restarted, readOffset, rawBytesRead: lastNl + 1, fileSize: st.size };
}
