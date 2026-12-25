import { coldReader } from "./cold.ts";
/**
 * openclaw-sqlite adapter: a single unit wrapping the whole
 * `openclaw-agent.sqlite` database (opened read-only, `PRAGMA query_only=1`,
 * short read transactions). `PRAGMA user_version` must be a verified
 * schema (19, 24, 27 or 48) or the whole unit is reported degraded —
 * there is no `schema_version` table in this database, despite the name.
 *
 * Cursor: the table's rowid, paged `WHERE rowid > ? ORDER BY rowid LIMIT
 * 2000`, plus a fixed `since` backfill floor on created_at. Measured on
 * a real database: created_at is NOT insert-ordered (imported
 * and forked history),
 * so a created_at watermark silently skips rows; and with no index on
 * created_at every such query was a ~130ms full scan, vs ~4ms by rowid.
 * SQLite has one writer, so live inserts always land above the cursor.
 * Two ways rowids can move under us: deleting the newest rows lets the
 * next insert reuse their rowids, and a full VACUUM renumbers them. Both
 * are caught by remembering the (session_id, seq) at the cursor; if that
 * row is gone or different, rewind to the first row created in the last
 * five minutes before it (server dedupe absorbs the re-send).
 *
 * Idle ticks: once caught up, the cursor carries the db and -wal
 * metadata and change counter. Only skip SQLite when no nonempty WAL is present.
 *
 * Seen in real databases:
 *  - `transcript_events.session_id` (the event-grouping key) is NOT the
 *    same namespace as `session_nodes.session_key` (a human-readable
 *    label like "telegram:12345"); it matches `session_nodes.
 *    current_session_id` instead, and only for the node's CURRENT
 *    session_id, so historical (rotated/forked)
 *    session_ids have no title/kind metadata available. That's treated
 *    as an acceptable gap (session still ingested, just
 *    without a title and kind "main").
 *  - `session_nodes.parent_session_key` is in the `session_key`
 *    namespace, so deriving `sessions.parent_id` (which must be another
 *    session's native_id, i.e. a session_id) requires a second lookup:
 *    session_key -> current_session_id.
 *  - Event shape: `transcript_events.event_json` is `{type, id, parentId,
 *    timestamp, message?, data?, ...}`. `type: "message"` events carry
 *    `message.role` in {"user","assistant","toolResult"} (not the
 *    Anthropic-style content-block-only encoding): user content is
 *    always a plain string; assistant content is an array that can
 *    contain {type:"text"}, {type:"toolCall", id, name, input|arguments},
 *    or {type:"thinking"} blocks; toolResult messages carry
 *    `toolCallId`/`toolName` directly at the message's top level (not
 *    just nested), verified to correlate 1:1 with the assistant's
 *    toolCall block ids in a 5000-row sample. Other types ("custom",
 *    "session", "model_change", "thinking_level_change") carry no
 *    indexable conversational text and are skipped/counted; "session"
 *    still yields `cwd` and "model_change" yields `model` bookkeeping.
 *
 * Scope decision: `session.kind` is set to "subagent" when
 * `session_nodes.parent_session_key` resolves to another node (used for
 * filtering/weighting in search), but — unlike the claude/codex adapters,
 * which get this for free from separate sub-agent files — sub-agent
 * sessions here are still indexed at FULL fidelity (tool calls included),
 * not light mode. A single read() batch interleaves rows from many
 * sessions of different kinds, so light-mode truncation would need
 * per-row (not per-unit) gating; deferred rather than guessed at.
 */
import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import {
  OPENCLAW_COMPRESSED_EVENT_MAX_BYTES,
  OPENCLAW_CURSOR_OVERLAP_MS,
  OPENCLAW_PAGE_LIMIT,
  OPENCLAW_SCHEMA_VERSIONS,
  SEQ_SUBINDEX_MULTIPLIER,
  TEXT_MAX_CHARS,
  TOOL_CALL_INPUT_HEAD_CHARS,
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  truncateHead,
  truncateHeadTail,
} from "../../shared/limits.ts";
import type {
  DegradedInfo,
  NormalizedEvent,
  NormalizedSession,
  ReadLimits,
  ReadResult,
  SourceAdapter,
  SourceUnit,
} from "./types.ts";
import { sawCwd } from "./types.ts";

export interface OpenclawCursor {
  /** Backfill floor: rows created before this are never shipped. */
  since: number;
  /** rowid of the last processed row (0 = none yet). */
  rowid: number;
  /** (session_id, seq) of that row, to notice deletion/reuse/renumbering. */
  key?: [string, number];
  /** created_at of that row, for the rewind window. */
  createdAt?: number;
  /** db + wal mtime/size when the last read was caught up. */
  idleStat?: string;
}

/** The cursor a fresh openclaw unit starts from (see ingest.ts initialCursor). */
export function openclawInitialCursor(since: number): OpenclawCursor {
  return { since, rowid: 0 };
}

function toCursor(raw: unknown): OpenclawCursor {
  const c = (raw ?? {}) as Partial<OpenclawCursor> & { watermark?: number };
  if (typeof c.rowid === "number" && typeof c.since === "number") return c as OpenclawCursor;
  // Legacy {watermark} (pre-rowid builds): treat it as the floor and rescan by rowid.
  return { since: typeof c.watermark === "number" ? c.watermark : 0, rowid: 0 };
}

function statKey(dbPath: string): string | undefined {
  try {
    const db = statSync(dbPath);
    // Same-size transactions can share a filesystem timestamp. Include the
    // SQLite change counter. An active WAL can reuse frames without touching
    // the database header, so let SQLite inspect it in that case.
    try {
      if (statSync(dbPath + "-wal").size !== 0) return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    const fd = openSync(dbPath, "r");
    try {
      const counter = Buffer.alloc(4);
      if (readSync(fd, counter, 0, 4, 24) !== 4) return undefined;
      return `${db.mtimeMs}:${db.size}:${counter.toString("hex")}`;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

interface EventRow {
  rid: number;
  session_id: string;
  seq: number;
  event_json: string | null;
  event_zstd: Uint8Array | null;
  event_utf8_bytes: number | null;
  created_at: number;
}

interface NodeRow {
  session_key: string;
  current_session_id: string | null;
  parent_session_key: string | null;
  label: string | null;
  display_name: string | null;
}

function isKnownVersion(version: string): boolean {
  return OPENCLAW_SCHEMA_VERSIONS.some((v) => String(v) === version);
}

async function discover(dbPath: string): Promise<SourceUnit[]> {
  return [{ id: dbPath, kind: "db", path: dbPath }];
}

function touchSession(sessions: Map<string, NormalizedSession>, nativeId: string, schemaVersion: number): NormalizedSession {
  let s = sessions.get(nativeId);
  if (!s) {
    s = { native_id: nativeId, kind: "main", harness_version: String(schemaVersion) };
    sessions.set(nativeId, s);
  }
  return s;
}

interface Block {
  type?: string;
  [k: string]: unknown;
}

/** Decode schema-24/27 storage without modifying its SQLite rows or navigation projections. */
export function openclawEventJson(row: { event_json: string | null; event_zstd: Uint8Array | null; event_utf8_bytes: number | null }): string {
  if (typeof row.event_json === "string") return row.event_json;
  const bytes = row.event_zstd;
  const rawBytes = row.event_utf8_bytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > OPENCLAW_COMPRESSED_EVENT_MAX_BYTES ||
      typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes < 1 || rawBytes > OPENCLAW_COMPRESSED_EVENT_MAX_BYTES) {
    throw new Error("invalid compressed transcript payload bounds");
  }
  const decoded = zstdDecompressSync(bytes, { maxOutputLength: rawBytes });
  if (decoded.byteLength !== rawBytes) throw new Error("compressed transcript UTF-8 length mismatch");
  return new TextDecoder("utf-8", { fatal: true }).decode(decoded);
}

function textOfToolResultMessage(content: unknown): { text: string; correlationId?: string } {
  if (!Array.isArray(content) || content.length === 0) return { text: "" };
  const block = (content[0] ?? {}) as Block;
  const text =
    typeof block.content === "string"
      ? block.content
      : typeof block.text === "string"
        ? block.text
        : JSON.stringify(block.content ?? block.text ?? "");
  const correlationId =
    (typeof block.toolCallId === "string" && block.toolCallId) ||
    (typeof block.toolUseId === "string" && block.toolUseId) ||
    (typeof block.tool_use_id === "string" && block.tool_use_id) ||
    undefined;
  return { text, correlationId };
}

async function read(unit: SourceUnit, cursor: unknown, limits: ReadLimits): Promise<ReadResult> {
  const dbPath = unit.path!;
  const prev = toCursor(cursor);
  const warnings: string[] = [];
  const stat = statKey(dbPath);
  if (prev.idleStat !== undefined && prev.idleStat === stat) {
    return {
      sessions: [],
      events: [],
      nextCursor: prev,
      warnings,
      unknownTypeCounts: {},
      rawBytesRead: 0,
      isLight: false,
    };
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA query_only = 1;");
    const versionRow = db.query("PRAGMA user_version").get() as { user_version: number };
    if (!isKnownVersion(String(versionRow.user_version))) {
      return {
        sessions: [],
        events: [],
        nextCursor: prev,
        warnings,
        unknownTypeCounts: {},
        degraded: {
          reason: `unsupported openclaw schema_version ${versionRow.user_version} (supported ${OPENCLAW_SCHEMA_VERSIONS.join(", ")})`,
          sample: { user_version: versionRow.user_version },
        },
        rawBytesRead: 0,
        isLight: false,
      };
    }

    let startRowid = prev.rowid;
    if (prev.key && prev.rowid > 0) {
      const atCursor = db.query("SELECT session_id, seq FROM transcript_events WHERE rowid = ?").get(prev.rowid) as
        | { session_id: string; seq: number }
        | null;
      if (!atCursor || atCursor.session_id !== prev.key[0] || atCursor.seq !== prev.key[1]) {
        const windowStart = (prev.createdAt ?? 0) - OPENCLAW_CURSOR_OVERLAP_MS;
        const first = db.query("SELECT min(rowid) AS r FROM transcript_events WHERE created_at >= ?").get(windowStart) as {
          r: number | null;
        };
        const max = db.query("SELECT max(rowid) AS r FROM transcript_events").get() as { r: number | null };
        startRowid = first.r !== null ? first.r - 1 : (max.r ?? 0);
        warnings.push(`cursor row changed (deleted, reused, or vacuumed); rewound ${prev.rowid - startRowid} rowids`);
      }
    }

    // Verified schemas 24, 27 and 48 share canonical JSON/zstd payload storage.
    // The version gate above still rejects unverified intermediate/future schemas.
    const storageColumns = versionRow.user_version !== 19
      ? "event_zstd, event_utf8_bytes"
      : "NULL AS event_zstd, NULL AS event_utf8_bytes";
    const cold = coldReader(db, dbPath);
    const pageQuery = db.query(
      `SELECT rowid AS rid, session_id, seq, event_json, ${storageColumns}, created_at FROM transcript_events
       WHERE rowid > ? AND created_at >= ? ORDER BY rowid LIMIT ?`,
    );

    const nodeRows = db
      .query(
        `SELECT session_key, current_session_id, parent_session_key, label, display_name FROM session_nodes`,
      )
      .all() as NodeRow[];
    const byCurrentId = new Map(
      nodeRows.filter((r) => r.current_session_id).map((r) => [r.current_session_id as string, r]),
    );
    const keyToCurrentId = new Map(
      nodeRows.filter((r) => r.current_session_id).map((r) => [r.session_key, r.current_session_id as string]),
    );

    const sessions = new Map<string, NormalizedSession>();
    const events: NormalizedEvent[] = [];
    const unknownTypeCounts: Record<string, number> = {};
    const countSkip = (key: string) => {
      unknownTypeCounts[key] = (unknownTypeCounts[key] ?? 0) + 1;
    };

    let charBudget = 0;
    let processedRows = 0;
    let degraded: DegradedInfo | undefined;
    let last: EventRow | undefined;
    let caughtUp = false;

    // A row counts as processed (and moves the cursor) unless the loop
    // breaks on it: budget, or a degraded row that must be retried.
    const done = (row: EventRow) => {
      last = row;
      processedRows++;
    };

    pages: for (let after = startRowid; ; ) {
      const rows = pageQuery.all(after, prev.since, OPENCLAW_PAGE_LIMIT) as EventRow[];
      for (const row of rows) {
        if (charBudget >= limits.maxChars) break pages;

        // An assistant row's content array can hold several blocks (text +
        // toolCall in the same turn), each becoming its own event; `seq` must
        // stay unique per session, so every event pushed for this row gets
        // `row.seq * SEQ_SUBINDEX_MULTIPLIER + blockSeq++` (raw_pos keeps the
        // plain row seq).
        let blockSeq = 0;
        const nextSeq = () => row.seq * SEQ_SUBINDEX_MULTIPLIER + blockSeq++;

        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(versionRow.user_version === 48 && row.event_json === null && row.event_zstd === null
            ? cold(row.session_id, row.seq, row.event_utf8_bytes) : openclawEventJson(row)) as Record<string, unknown>;
          if (!evt || typeof evt !== "object" || Array.isArray(evt)) throw new Error("invalid event object");
        } catch {
          if (row.event_json === null) {
            degraded = { reason: "invalid compressed transcript payload", sample: { seq: row.seq, storage: "zstd" } };
            break pages;
          }
          done(row);
          continue;
        }

        const session = touchSession(sessions, row.session_id, versionRow.user_version);
        const node = byCurrentId.get(row.session_id);
        if (node) {
          session.title = node.display_name ?? node.label ?? session.title;
          session.raw_ref = `${dbPath}#${node.session_key}`;
          if (node.parent_session_key) {
            const parentCurrent = keyToCurrentId.get(node.parent_session_key);
            if (parentCurrent) {
              session.kind = "subagent";
              session.parent_id = parentCurrent;
            }
          }
        } else {
          session.raw_ref = `${dbPath}#${row.session_id}`;
        }
        if (session.started_at === undefined || row.created_at < session.started_at) {
          session.started_at = row.created_at;
        }
        if (session.last_event_at === undefined || row.created_at > session.last_event_at) {
          session.last_event_at = row.created_at;
        }

        const type = typeof evt.type === "string" ? evt.type : "(missing)";

        if (type === "session") {
          if (typeof evt.cwd === "string") {
            session.cwd = evt.cwd;
            sawCwd(session, evt.cwd);
          }
          countSkip("session");
          done(row);
          continue;
        }
        if (type === "model_change") {
          if (typeof evt.modelId === "string") session.model = evt.modelId;
          countSkip("model_change");
          done(row);
          continue;
        }
        if (type !== "message") {
          countSkip(type);
          done(row);
          continue;
        }

        const message = evt.message as { role?: string; content?: unknown } | undefined;
        if (!message || typeof message !== "object" || typeof message.role !== "string") {
          degraded = {
            reason: `message event missing required field "message.role"`,
            sample: { type, keys: Object.keys(evt).sort() },
          };
          break pages;
        }
        if (message.content === undefined) {
          degraded = {
            reason: `message event missing required field "message.content"`,
            sample: { type, role: message.role, keys: Object.keys(evt).sort() },
          };
          break pages;
        }

        const role = message.role;
        if (role === "user") {
          const text = typeof message.content === "string" ? message.content
            : Array.isArray(message.content) ? message.content.flatMap((b) =>
              b?.type === "text" && typeof b.text === "string" ? [b.text] : []).join("\n")
            : JSON.stringify(message.content);
          const t = truncateHead(text, TEXT_MAX_CHARS);
          events.push({
            session_native_id: session.native_id,
            seq: nextSeq(),
            ts: row.created_at,
            role: "user",
            text: t.text,
            orig_len: t.origLen,
            raw_pos: row.seq,
          });
          charBudget += t.text.length;
        } else if (role === "assistant") {
          const content = message.content;
          const blocks = Array.isArray(content)
            ? content
            : typeof content === "string"
              ? [{ type: "text", text: content }]
              : [];
          for (const raw of blocks) {
            const block = raw as Block;
            if (block.type === "text" && typeof block.text === "string") {
              const t = truncateHead(block.text, TEXT_MAX_CHARS);
              events.push({
                session_native_id: session.native_id,
                seq: nextSeq(),
                ts: row.created_at,
                role: "assistant",
                text: t.text,
                orig_len: t.origLen,
                raw_pos: row.seq,
              });
              charBudget += t.text.length;
            } else if (block.type === "toolCall") {
              const name = typeof block.name === "string" ? block.name : undefined;
              const rawInput = block.input ?? block.arguments ?? {};
              const inputText = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
              const t = truncateHead(inputText, TOOL_CALL_INPUT_HEAD_CHARS);
              events.push({
                session_native_id: session.native_id,
                seq: nextSeq(),
                ts: row.created_at,
                role: "tool_call",
                tool_name: name,
                text: t.text,
                orig_len: t.origLen,
                raw_pos: row.seq,
                correlation_id: typeof block.id === "string" ? block.id : undefined,
                ...(t.origLen > t.text.length ? { full_input: inputText } : {}),
              });
              charBudget += t.text.length;
            }
            // "thinking"/"image" blocks: skipped, not counted per-block (the
            // envelope is already counted as a processed "message" event).
          }
        } else if (role === "toolResult") {
          const { text: resultText, correlationId } = textOfToolResultMessage(message.content);
          const fromTopLevel = typeof (message as { toolCallId?: unknown }).toolCallId === "string";
          const corrId = fromTopLevel
            ? ((message as { toolCallId?: string }).toolCallId as string)
            : correlationId;
          const t = truncateHeadTail(resultText, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS);
          events.push({
            session_native_id: session.native_id,
            seq: nextSeq(),
            ts: row.created_at,
            role: "tool_result",
            tool_name: typeof (message as { toolName?: unknown }).toolName === "string"
              ? ((message as { toolName?: string }).toolName as string)
              : undefined,
            text: t.text,
            orig_len: t.origLen,
            raw_pos: row.seq,
            correlation_id: corrId,
          });
          charBudget += t.text.length;
        } else {
          countSkip(`message.role=${role}`);
        }

        done(row);
      }
      if (rows.length < OPENCLAW_PAGE_LIMIT) {
        caughtUp = true;
        break;
      }
      after = rows[rows.length - 1]!.rid;
    }

    const lastRow = last as EventRow | undefined;
    let nextCursor: OpenclawCursor;
    if (lastRow) {
      nextCursor = {
        since: prev.since,
        rowid: lastRow.rid,
        key: [lastRow.session_id, lastRow.seq],
        createdAt: lastRow.created_at,
      };
    } else if (startRowid !== prev.rowid) {
      nextCursor = { since: prev.since, rowid: startRowid };
    } else {
      nextCursor = { since: prev.since, rowid: prev.rowid, key: prev.key, createdAt: prev.createdAt };
    }
    if (caughtUp && !degraded && stat !== undefined) nextCursor.idleStat = stat;

    return {
      sessions: [...sessions.values()],
      events,
      nextCursor,
      warnings,
      unknownTypeCounts,
      degraded,
      rawBytesRead: processedRows, // rows processed; byte accounting isn't meaningful for sqlite
      isLight: false,
    };
  } finally {
    db.close();
  }
}

export const openclawAdapter: SourceAdapter = {
  harness: "openclaw",
  isKnownVersion,
  discover,
  read,
};
