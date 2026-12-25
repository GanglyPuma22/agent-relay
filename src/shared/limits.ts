/**
 * Size/shape constants shared by the agent (ingestion, redaction) and the
 * server (validation). Kept in one place so a future tuning pass only
 * touches one file. "Characters" here means JS string length (UTF-16 code
 * units), not bytes — good enough for size budgeting on mostly-ASCII
 * developer text, and simpler to reason about than exact UTF-8 byte math.
 */

/** Cap for a single user/assistant text event, and for fully-indexed delegation text. */
export const TEXT_MAX_CHARS = 32 * 1024;

/** First N characters of a tool_use/function_call's JSON-ish input we keep. */
export const TOOL_CALL_INPUT_HEAD_CHARS = 512;

/** Head/tail kept for a truncated tool_result. */
export const TOOL_RESULT_HEAD_CHARS = 2 * 1024;
export const TOOL_RESULT_TAIL_CHARS = 512;

/** Default backfill window (days) for a harness seen for the first time. */
export const DEFAULT_BACKFILL_DAYS = 90;

/** Agent ingest loop: how often it looks for new lines, and how much it reads per POST. */
export const INGEST_POLL_INTERVAL_MS = 5_000;
export const INGEST_STORAGE_RETRY_SECONDS = 60;
// New session files are looked for this often; in between, a tick only stats the files it already knows.
export const INGEST_DISCOVER_INTERVAL_MS = 15_000;
export const INGEST_BATCH_MAX_BYTES = 2 * 1024 * 1024; // ~2 MB of normalized payload
export const INGEST_MAX_BATCHES_PER_TICK = 10; // throttle backfill

/** Server: reject an /v1/ingest body whose decompressed size exceeds this. */
export const SERVER_INGEST_MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;

/** openclaw-sqlite: verified PRAGMA user_version formats, cursor page size, and overlap window. */
export const OPENCLAW_SCHEMA_VERSION = 19;
export const OPENCLAW_SCHEMA_VERSIONS: readonly number[] = [OPENCLAW_SCHEMA_VERSION, 24, 27, 48];
/** Matches OpenClaw's persisted compressed-transcript payload bound. */
export const OPENCLAW_COMPRESSED_EVENT_MAX_BYTES = 4 * 1024 * 1024;
export const OPENCLAW_PAGE_LIMIT = 2000;
export const OPENCLAW_CURSOR_OVERLAP_MS = 5 * 60 * 1000;

/** Search: default sessions returned, hits per session, and role/kind weights. */
export const SEARCH_DEFAULT_SESSION_LIMIT = 8;
export const SEARCH_HITS_PER_SESSION = 3;
/** Length of the first-prompt preview shown for untitled sessions. */
export const SEARCH_PREVIEW_CHARS = 120;
export const SEARCH_MAX_SESSION_LIMIT = 50;

/** `GET /v1/sessions/:id`: events kept on each side of `around` (or from the start) by default. */
export const SHOW_DEFAULT_CONTEXT = 5;
export const SHOW_MAX_CONTEXT = 200;

/**
 * Some sources emit several normalized events from a single native position
 * (a byte offset in a JSONL line, or a `seq` row in openclaw's sqlite) — for
 * example one assistant turn with both a text block and a tool_use block.
 * `seq` in the DB must be unique per session, so adapters that can produce
 * more than one event per native position multiply that position by this
 * constant and add a small per-event sub-index. 10,000 leaves generous
 * headroom (real messages don't have anywhere near that many content
 * blocks) while staying far below Number.MAX_SAFE_INTEGER even for large
 * byte offsets. `raw_pos` keeps the original, un-multiplied position.
 */
export const SEQ_SUBINDEX_MULTIPLIER = 10_000;

export const ROLE_WEIGHT: Record<string, number> = {
  user: 1.0,
  assistant: 1.0,
  tool_call: 0.6,
  tool_result: 0.4,
};

export const KIND_WEIGHT: Record<string, number> = {
  main: 1.0,
  hub_run: 1.0,
  subagent: 0.5,
  guardian: 0.3,
};

/**
 * Truncates `text` to at most `maxChars`. Returns the (possibly unchanged)
 * text plus the true original length; `orig_len > text.length` is how a
 * reader tells the stored value is partial.
 */
export function truncateHead(text: string, maxChars: number): { text: string; origLen: number } {
  const origLen = text.length;
  if (origLen <= maxChars) return { text, origLen };
  return { text: text.slice(0, maxChars), origLen };
}

/**
 * Head + tail truncation for tool results: keeps the first `head` and last
 * `tail` characters, with a "…[trimmed N chars]…" marker in between when
 * the text doesn't fit whole.
 */
export function truncateHeadTail(
  text: string,
  head: number,
  tail: number,
): { text: string; origLen: number } {
  const origLen = text.length;
  if (origLen <= head + tail) return { text, origLen };
  const trimmed = origLen - head - tail;
  const marker = `…[trimmed ${trimmed} chars]…`;
  return { text: text.slice(0, head) + marker + text.slice(origLen - tail), origLen };
}

/** Semantic index: chunk size/overlap in chars. */
export const EMBED_CHUNK_CHARS = 800;
export const EMBED_CHUNK_OVERLAP = 200;
/** Texts shorter than this (trimmed) aren't worth a vector. */
export const EMBED_MIN_CHARS = 20;
/** Gemini batchEmbedContents accepts at most 100 requests per call. */
export const EMBED_BATCH_SIZE = 100;
/** Events chunked per queue tick (bounded so one tick never stalls the server). */
export const EMBED_ENQUEUE_EVENTS_PER_TICK = 5000;
export const EMBED_MAX_ATTEMPTS = 3;
export const EMBED_MAX_BACKOFF_MS = 5 * 60 * 1000;

/**
 * `hub ask` reply limits, in tokens. The model's hidden thinking counts toward them: asked again with
 * the earlier 1,500, 7 of 8 questions that had failed spent it all on thinking and came back empty or
 * cut off; with 8,000 all 8 were answered, using up to 7,573.
 */
export const ASK_PLAN_MAX_TOKENS = 4000;
export const ASK_ANSWER_MAX_TOKENS = 8000;
/** `hub ask` stops starting or waiting for model calls after this long; the CLI and the connection wait a bit longer. */
export const ASK_BUDGET_MS = 225_000;
export const ASK_CLIENT_TIMEOUT_S = 240;

/** Files between people in team mode: the largest one, and the longest "what" or "why" that goes with it. */
export const TEAM_FILE_MAX_BYTES = 1024 ** 3;
export const TEAM_FILE_TEXT_MAX = 300;

/** A run tag (`hub d --tag`): a short lowercase word; a run takes up to MAX_TAGS. */
export const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_TAGS = 5;
