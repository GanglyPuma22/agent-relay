/**
 * Splits an event's text into overlapping windows for embedding, and decides
 * which events are worth embedding at all.
 *
 * Chunking uses fixed-size sliding windows (default ~800 chars, 200 char
 * overlap, see shared/limits.ts) but nudges each boundary to the nearest
 * whitespace within the last/first 100 chars of the window so words aren't
 * split mid-token. `start`/`end` are UTF-16 char offsets into the event's
 * `text` column (JS string indices), matching the `chunks` table.
 */
import { EMBED_CHUNK_CHARS, EMBED_CHUNK_OVERLAP, EMBED_MIN_CHARS } from "../../shared/limits.ts";

export interface ChunkRange {
  start: number;
  end: number;
}

/** How far back/forward from a raw boundary we'll look for a whitespace char to snap to. */
const NUDGE_WINDOW = 100;

/**
 * Finds the last whitespace char within the final NUDGE_WINDOW chars of
 * [start, end) and returns the index just after it (so the boundary lands
 * right after a word, not mid-word). Falls back to `end` unchanged if no
 * whitespace is found in that window (e.g. one long token).
 */
function nudgeEnd(text: string, start: number, end: number): number {
  const searchFrom = Math.max(start + 1, end - NUDGE_WINDOW);
  for (let i = end - 1; i >= searchFrom; i--) {
    if (/\s/.test(text[i]!)) return i + 1;
  }
  return end;
}

/**
 * Finds the first whitespace char within [pos, pos + NUDGE_WINDOW) and
 * returns the index just after it, so the next chunk starts at the
 * beginning of a word rather than mid-word. Falls back to `pos` unchanged
 * if no whitespace is found.
 */
function nudgeStart(text: string, pos: number): number {
  const searchTo = Math.min(text.length, pos + NUDGE_WINDOW);
  for (let i = pos; i < searchTo; i++) {
    if (/\s/.test(text[i]!)) return i + 1;
  }
  return pos;
}

/**
 * Splits `text` into chunk ranges. Text shorter (trimmed) than `minChars`
 * yields no chunks; text no longer than `size` yields exactly one chunk.
 * Otherwise slides a `size`-wide window forward by `size - overlap`,
 * nudging boundaries to whitespace where possible.
 *
 * Two invariants hold regardless of input (including pathological params
 * or whitespace-free text): every chunk is at most `size` chars, and the
 * chunks jointly cover the whole text with no gaps, because each next
 * start is clamped to (a) never exceed the previous chunk's end (no gap)
 * and (b) always exceed the previous start (forward progress -> no
 * infinite loop, even on a huge string with zero whitespace).
 */
export function chunkText(
  text: string,
  size: number = EMBED_CHUNK_CHARS,
  overlap: number = EMBED_CHUNK_OVERLAP,
  minChars: number = EMBED_MIN_CHARS,
): ChunkRange[] {
  if (text.trim().length < minChars) return [];
  if (text.length <= size) return [{ start: 0, end: text.length }];

  const chunks: ChunkRange[] = [];
  let start = 0;
  for (;;) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) end = nudgeEnd(text, start, end);
    chunks.push({ start, end });
    if (end >= text.length) break;

    let nextStart = nudgeStart(text, end - overlap);
    nextStart = Math.min(nextStart, end); // never skip past this chunk's end (no gap)
    if (nextStart <= start) nextStart = start + 1; // always make forward progress
    start = nextStart;
  }
  return chunks;
}

/**
 * Whether an event is worth embedding at all: only user/assistant text
 * (tool_call/tool_result are noisy and cheap to re-derive from search),
 * long enough to carry meaning, and — for user events — not one of
 * Claude's injected `<system-reminder>`/`<command-name>` blocks, which are
 * synthetic context rather than something a user typed or said.
 */
export function isEmbeddable(role: string, text: string): boolean {
  if (role !== "user" && role !== "assistant") return false;
  const trimmed = text.trim();
  if (trimmed.length < EMBED_MIN_CHARS) return false;
  if (role === "user" && trimmed.startsWith("<")) return false;
  return true;
}
