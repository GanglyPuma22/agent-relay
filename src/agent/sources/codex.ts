/**
 * codex-rollout adapter: "<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl".
 * Titles come from "<CODEX_HOME>/session_index.jsonl" ({id, thread_name,
 * updated_at}). The SQLite databases next to CODEX_HOME (thread_history,
 * logs, state, memories, goals, queue) are never read.
 *
 * Seen in real rollout files:
 *  - `thread_source` on session_meta.payload is the clean kind signal
 *    ("user"/"subagent"/"guardian_review"/absent), not just an object vs.
 *    string `source` field. `source.subagent.thread_spawn.parent_thread_id`
 *    gives the sub-agent's parent thread id; guardian_review threads carry
 *    `source.subagent.other: "guardian"` with no parent link.
 *  - response_item payloads include BOTH `function_call`/`function_call_output`
 *    (name, arguments, output as strings — e.g. exec_command, write_stdin)
 *    AND `custom_tool_call`/`custom_tool_call_output` (name, input, output —
 *    e.g. exec, apply_patch). Both are treated identically here (role tool_call/tool_result).
 *  - `message` payloads can have role "developer" (skipped, like a system
 *    prompt) in addition to user/assistant. A separate `agent_message`
 *    payload type (author/recipient, no `role`) also carries model-authored
 *    text; it's mapped to role assistant.
 *  - event_msg/turn_context/world_state are skipped: their user-visible
 *    content (e.g. event_msg.task_complete.last_agent_message) duplicates
 *    the response_item stream and would double-count final answers.
 *    turn_context.payload.model is still harvested for session.model since
 *    no response_item carries it.
 *  - Some real rollout files exceed 16MB, so a
 *    single unit legitimately needs several read() calls, each seeing only
 *    a slice of lines. session_meta (which establishes native_id) is only
 *    the very first line, so large files used to degrade with "line seen before
 *    any session_meta established a native_id" on their post-first-chunk
 *    calls. Fixed by having discover() peek and pass the id via
 *    SourceUnit.nativeId, so read() no longer depends on re-seeing that
 *    one line every time.
 *  - Some forked sub-agent threads copy the parent's history into their
 *    own file: line 1 is the PARENT's session_meta, lines 1..n-1 its
 *    history, and the thread's own lines start at line index n =
 *    `subagent_history_start_ordinal`, always an event_msg
 *    `thread_settings_applied`. Switching native_id on that second session_meta filed the
 *    sub-agent's messages under the parent and indexed the parent's history
 *    twice. The file's first session_meta now owns every line, and the
 *    copied range is skipped. The ordinal alone is NOT a marker: other
 *    forked files carry one (often equal to the file's line count) with no
 *    copied history at all, so the range exists only when line 1 is
 *    another thread's session_meta.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  TEXT_MAX_CHARS,
  TOOL_CALL_INPUT_HEAD_CHARS,
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  truncateHead,
  truncateHeadTail,
} from "../../shared/limits.ts";
import { readNewLines, type JsonlCursor } from "./jsonl-reader.ts";
import { walkFiles } from "./walk.ts";
import type {
  DegradedInfo,
  NormalizedEvent,
  NormalizedSession,
  ReadLimits,
  ReadResult,
  SessionKind,
  SourceAdapter,
  SourceUnit,
} from "./types.ts";
import { sawCwd } from "./types.ts";
import type { QuotaObservationWire, QuotaWindowWire } from "../../shared/api.ts";

/**
 * Collaboration/sub-agent function_call names, as seen in real files. Their arguments
 * and function_call_output are indexed in full, like Claude's Agent/Task.
 */
export const CODEX_DELEGATION_FUNCTION_NAMES = [
  "spawn_agent",
  "send_message",
  "wait_agent",
  "wait",
  "list_agents",
  "followup_task",
  "interrupt_agent",
];

// Desktop builds bundle prerelease CLIs (e.g. "0.155.0-alpha.9.2").
const KNOWN_VERSION = /^0\.1[3-9]\d\.\d+(-[\w.]+)?$/;

function isKnownVersion(version: string): boolean {
  return KNOWN_VERSION.test(version);
}

interface Accumulator {
  sessions: Map<string, NormalizedSession>;
  events: NormalizedEvent[];
  unknownTypeCounts: Record<string, number>;
}

/** session_meta carries base_instructions; the largest seen was ~44KB. */
const FIRST_LINE_PEEK_BYTES = 256 * 1024;

/** The file's first two COMPLETE lines, parsed (an unparseable line is undefined). */
function readFirstLines(path: string): (Record<string, unknown> | undefined)[] {
  const fd = openSync(path, "r");
  try {
    const size = Math.min(statSync(path).size, FIRST_LINE_PEEK_BYTES);
    const buf = Buffer.alloc(size);
    const n = readSync(fd, buf, 0, size, 0);
    const parts = buf.subarray(0, n).toString("utf8").split("\n");
    return parts.slice(0, Math.min(2, parts.length - 1)).map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    });
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/** True if `line` is another thread's session_meta, i.e. the start of a fork's copied parent history. */
function isOtherThreadMeta(line: Record<string, unknown> | undefined, ownId: string): boolean {
  if (line?.type !== "session_meta") return false;
  const id = (line.payload as Record<string, unknown> | undefined)?.id;
  return typeof id === "string" && id !== ownId;
}

/**
 * discover() runs every ingest tick (5s) over every rollout file, so the
 * first-line peek is cached per path: session_meta never changes once
 * written. Only successful peeks are cached (a brand-new file may not have
 * its first line flushed yet). Titles are reloaded only when
 * session_index.jsonl changes.
 */
const peekCache = new Map<string, { nativeId: string; kind: SessionKind; ownHistoryStart?: number }>();
let titleCache: { key: string; titles: Map<string, string> } | undefined;

/** Test hook: forget cached peeks and titles. */
export function resetCodexDiscoverCache(): void {
  peekCache.clear();
  titleCache = undefined;
}

function loadTitleIndex(home: string): Map<string, string> {
  const path = join(home, "session_index.jsonl");
  let key: string;
  try {
    const st = statSync(path);
    key = `${path}:${st.mtimeMs}:${st.size}`;
  } catch {
    return new Map();
  }
  if (titleCache?.key === key) return titleCache.titles;
  const titles = new Map<string, string>();
  titleCache = { key, titles };
  try {
    const text = readFileSync(path, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as { id?: string; thread_name?: string };
        if (obj.id && obj.thread_name) titles.set(obj.id, obj.thread_name);
      } catch {
        // one bad line in session_index.jsonl shouldn't block title lookup
      }
    }
  } catch {
    // no titles available; sessions.title stays null
  }
  return titles;
}

/** Byte offset of line index `lineIndex` (0-based), or undefined if the file doesn't have that many lines yet. */
function offsetOfLine(path: string, lineIndex: number): number | undefined {
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let seen = 0;
    for (let pos = 0; ; pos += buf.length) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) return undefined;
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0x0a && ++seen === lineIndex) return pos + i + 1;
      }
    }
  } finally {
    closeSync(fd);
  }
}

/** For a forked thread, where its own lines start (see the header note); undefined = not forked. */
function forkedHistoryOrdinal(meta: Record<string, unknown> | undefined): number | undefined {
  const n = meta?.subagent_history_start_ordinal;
  return typeof n === "number" && Number.isInteger(n) && n > 1 ? n : undefined;
}

function classifyKind(meta: Record<string, unknown> | undefined): SessionKind {
  if (!meta) return "main";
  if (meta.thread_source === "guardian_review") return "guardian";
  if (meta.thread_source === "subagent") return "subagent";
  const source = meta.source;
  if (source && typeof source === "object" && "subagent" in (source as object)) return "subagent";
  return "main";
}

/** An unsettled peek is worth another look only while the file is still being written. */
const UNSETTLED_RECHECK_MS = 10 * 60_000;

function recentlyWritten(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs < UNSETTLED_RECHECK_MS;
  } catch {
    return false;
  }
}

function isRolloutName(name: string): boolean {
  return name.startsWith("rollout-") && name.endsWith(".jsonl");
}

async function discover(home: string): Promise<SourceUnit[]> {
  const sessionsDir = join(home, "sessions");
  const units: SourceUnit[] = [];
  if (!existsSync(sessionsDir)) return units;
  const titles = loadTitleIndex(home);

  for (const path of walkFiles(sessionsDir, isRolloutName)) {
    let peek = peekCache.get(path);
    if (!peek) {
      const [first, second] = readFirstLines(path);
      const meta = first?.type === "session_meta" ? (first.payload as Record<string, unknown>) : undefined;
      if (typeof meta?.id === "string") {
        const ordinal = forkedHistoryOrdinal(meta);
        let ownHistoryStart: number | undefined;
        // Cache only once the answer can't change: a fork's second line (and,
        // if it copies history, the line at the ordinal) must be written.
        let settled = true;
        if (ordinal !== undefined) {
          if (second === undefined) settled = false;
          else if (isOtherThreadMeta(second, meta.id)) {
            ownHistoryStart = offsetOfLine(path, ordinal);
            if (ownHistoryStart === undefined) settled = false;
          }
        }
        peek = { nativeId: meta.id, kind: classifyKind(meta), ownHistoryStart };
        if (settled) peekCache.set(path, peek);
      }
    }
    units.push({
      id: path,
      kind: peek?.kind ?? "main",
      path,
      title: peek ? titles.get(peek.nativeId) : undefined,
      nativeId: peek?.nativeId,
      ownHistoryStart: peek?.ownHistoryStart,
      ...(!peekCache.has(path) && recentlyWritten(path) ? { provisional: true } : {}),
    });
  }
  return units;
}

function touchSession(acc: Accumulator, nativeId: string): NormalizedSession {
  let s = acc.sessions.get(nativeId);
  if (!s) {
    s = { native_id: nativeId, kind: "main" };
    acc.sessions.set(nativeId, s);
  }
  return s;
}

function textFromContentBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    const block = raw as { type?: string; text?: string };
    if (block && (block.type === "input_text" || block.type === "output_text") && typeof block.text === "string") {
      parts.push(block.text);
    }
    // encrypted_content blocks embedded in a message are skipped, like `reasoning`.
  }
  return parts.join("\n");
}

function stringifyMaybe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "";
  }
}

/** "<n>d" when window_minutes is a whole number of days, "<n>h" when a whole number of hours, else "<n>m". */
function quotaWindowName(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** One of rate_limits.primary/secondary, validated; undefined when window_minutes or used_percent is unusable. */
function quotaWindowFromRateLimit(raw: unknown): QuotaWindowWire | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const w = raw as Record<string, unknown>;
  const minutes = w.window_minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes <= 0) return undefined;
  const usedRaw = w.used_percent;
  // No usable reading is not the same as 0% used.
  if (typeof usedRaw !== "number" || !Number.isFinite(usedRaw)) return undefined;
  const used_pct = Math.min(100, Math.max(0, usedRaw));
  const resetsRaw = w.resets_at;
  const resets_at =
    typeof resetsRaw === "number" && Number.isFinite(resetsRaw) && resetsRaw > 0 ? resetsRaw * 1000 : null;
  return { window: quotaWindowName(minutes), used_pct, resets_at };
}

/**
 * Extracts a usage-limit reading from an event_msg `token_count` payload, if
 * it carries one. `rate_limits` (and its `primary`/`secondary`) can be
 * missing or null on older Codex versions or turns with no reading; only
 * `limit_id` "codex" (or absent/null — the account-wide limit) is taken,
 * never a per-model side limit. Dropped when neither window validates.
 */
export function quotaFromTokenCount(
  payload: Record<string, unknown> | undefined,
  observedAt: number,
): QuotaObservationWire | undefined {
  const rateLimits = payload?.rate_limits;
  if (!rateLimits || typeof rateLimits !== "object") return undefined;
  const rl = rateLimits as Record<string, unknown>;
  const limitId = rl.limit_id;
  if (limitId !== undefined && limitId !== null && limitId !== "codex") return undefined;

  const windows: QuotaWindowWire[] = [];
  const primary = quotaWindowFromRateLimit(rl.primary);
  if (primary) windows.push(primary);
  const secondary = quotaWindowFromRateLimit(rl.secondary);
  if (secondary) windows.push(secondary);
  if (windows.length === 0) return undefined;

  const observation: QuotaObservationWire = { observed_at: observedAt, windows };
  const reachedType = rl.rate_limit_reached_type;
  if (reachedType !== undefined && reachedType !== null) observation.reached = true;
  return observation;
}

async function read(unit: SourceUnit, cursor: unknown, limits: ReadLimits): Promise<ReadResult> {
  const path = unit.path!;
  const prevCursor = cursor as JsonlCursor | undefined;
  const { lines, fileId, restarted, readOffset, rawBytesRead, skippedLongLineBytes } = readNewLines(
    path,
    prevCursor,
  );
  const warnings: string[] = [];
  if (restarted) warnings.push(`restarted: file identity changed or shrank`);
  if (skippedLongLineBytes) warnings.push(`skipped one ${skippedLongLineBytes}-byte line (over the read window)`);

  const isLight = unit.kind === "subagent" || unit.kind === "guardian";
  const acc: Accumulator = { sessions: new Map(), events: [], unknownTypeCounts: {} };
  const delegationCallIds = new Set<string>();
  let charBudget = 0;
  let processed = 0;
  let degraded: DegradedInfo | undefined;
  // Newest (largest observed_at) token_count reading seen this read() call.
  let newestQuota: QuotaObservationWire | undefined;
  // Seeded from discover()'s peek at the file's first line, not left
  // undefined: a file over ~16MB (jsonl-reader's read window) or a session
  // whose backlog spans multiple ~2MB ingest batches needs several read()
  // calls, and session_meta — which establishes native_id — only appears
  // once, in the very first one. Without this seed, every later call would
  // have no native_id to attach events to.
  let nativeId: string | undefined = unit.nativeId;
  let sawMeta = false;
  const ownHistoryStart = unit.ownHistoryStart;
  let copying = false;
  if (nativeId) {
    // Stamp what's already known from the unit itself (kind/title/raw_ref
    // never change within a file) so a batch that doesn't include the
    // session_meta line still reports them correctly — in particular,
    // `kind` is written unconditionally (not COALESCEd) by the server's
    // session upsert, so getting it wrong here would silently reclassify
    // an already-known subagent/guardian session back to "main".
    const session = touchSession(acc, nativeId);
    session.kind = unit.kind as SessionKind;
    session.title = unit.title;
    session.raw_ref = path;
  }

  const countSkip = (key: string) => {
    acc.unknownTypeCounts[key] = (acc.unknownTypeCounts[key] ?? 0) + 1;
  };

  const pushEvent = (
    session: NormalizedSession,
    seq: number,
    ts: number,
    role: NormalizedEvent["role"],
    text: string,
    origLen: number,
    toolName?: string,
    correlationId?: string,
    callInfo: Pick<NormalizedEvent, "full_input" | "delegates"> = {},
  ) => {
    acc.events.push({
      session_native_id: session.native_id,
      seq,
      ts,
      role,
      tool_name: toolName,
      text,
      orig_len: origLen,
      raw_pos: seq,
      correlation_id: correlationId,
      ...callInfo,
    });
    charBudget += text.length;
  };

  for (const line of lines) {
    if (charBudget >= limits.maxChars) break;
    const trimmed = line.text.trim();
    if (!trimmed) {
      processed++;
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      processed++;
      continue;
    }
    const type = typeof obj.type === "string" ? obj.type : "(missing)";
    const inCopiedRange =
      ownHistoryStart !== undefined ? line.byteOffset > 0 && line.byteOffset < ownHistoryStart : copying;
    if (inCopiedRange) {
      const p = obj.payload as Record<string, unknown> | undefined;
      if (copying && type === "event_msg" && p?.type === "thread_settings_applied") {
        copying = false; // the fork's own lines start here (fallback when discover() couldn't place the range)
      } else {
        countSkip("copied_parent_history");
        processed++;
        continue;
      }
    }
    const parsedTs = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
    const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
    const payload = (obj.payload && typeof obj.payload === "object" ? obj.payload : {}) as Record<
      string,
      unknown
    >;

    if (type === "session_meta") {
      if (nativeId !== undefined && payload.id !== nativeId) {
        // Another thread's meta: a fork's copied parent history starts here
        // (discover() couldn't place the range). Never re-attribute; skip
        // until the fork's own lines begin.
        copying = ownHistoryStart === undefined;
        countSkip("copied_parent_history");
        processed++;
        continue;
      }
      nativeId = typeof payload.id === "string" ? payload.id : nativeId;
      if (nativeId) {
        sawMeta = true;
        const session = touchSession(acc, nativeId);
        session.kind = unit.kind as SessionKind;
        session.title = unit.title;
        if (typeof payload.cwd === "string") {
          session.cwd = payload.cwd;
          sawCwd(session, payload.cwd);
        }
        if (typeof payload.cli_version === "string") session.harness_version = payload.cli_version;
        session.raw_ref = path;
        if (session.started_at === undefined || ts < session.started_at) session.started_at = ts;
        if (session.last_event_at === undefined || ts > session.last_event_at) session.last_event_at = ts;
        const source = payload.source;
        if (source && typeof source === "object") {
          const subagent = (source as Record<string, unknown>).subagent;
          if (subagent && typeof subagent === "object") {
            const threadSpawn = (subagent as Record<string, unknown>).thread_spawn;
            if (threadSpawn && typeof threadSpawn === "object") {
              const parent = (threadSpawn as Record<string, unknown>).parent_thread_id;
              if (typeof parent === "string") session.parent_id = parent;
            }
          }
        }
      }
      processed++;
      continue;
    }

    if (!nativeId) {
      // Neither discover()'s first-line peek nor this batch's own lines
      // established a native_id — i.e. the file doesn't open with a
      // recognizable session_meta at all. Treat as degraded rather than
      // silently dropping events.
      degraded = {
        reason: `line seen before any session_meta established a native_id`,
        sample: { type, keys: Object.keys(obj).sort() },
      };
      break;
    }
    const session = touchSession(acc, nativeId);
    if (session.started_at === undefined || ts < session.started_at) session.started_at = ts;
    if (session.last_event_at === undefined || ts > session.last_event_at) session.last_event_at = ts;

    if (type === "turn_context") {
      if (typeof payload.model === "string") session.model = payload.model;
      if (typeof payload.cwd === "string" && payload.cwd) sawCwd(session, payload.cwd);
      countSkip("turn_context");
      processed++;
      continue;
    }
    if (type === "event_msg" && payload.type === "token_count") {
      const obs = quotaFromTokenCount(payload, ts);
      if (obs && (!newestQuota || obs.observed_at > newestQuota.observed_at)) newestQuota = obs;
    }
    if (type === "event_msg" || type === "world_state") {
      countSkip(type);
      processed++;
      continue;
    }
    if (type !== "response_item") {
      countSkip(type);
      processed++;
      continue;
    }

    const ptype = typeof payload.type === "string" ? payload.type : "(missing)";

    if (ptype === "message" || ptype === "agent_message") {
      if (ptype === "message" && typeof payload.role !== "string") {
        degraded = {
          reason: `response_item message missing required field "role"`,
          sample: { type, ptype, keys: Object.keys(payload).sort() },
        };
        break;
      }
      const role = ptype === "agent_message" ? "assistant" : (payload.role as string);
      if (role === "developer") {
        countSkip("response_item:message.developer");
        processed++;
        continue;
      }
      if (role !== "user" && role !== "assistant") {
        countSkip(`response_item:message.role=${role}`);
        processed++;
        continue;
      }
      if (payload.content === undefined) {
        degraded = {
          reason: `response_item message missing required field "content"`,
          sample: { type, ptype, keys: Object.keys(payload).sort() },
        };
        break;
      }
      const text = textFromContentBlocks(payload.content);
      const t = truncateHead(text, TEXT_MAX_CHARS);
      pushEvent(session, line.byteOffset, ts, role as "user" | "assistant", t.text, t.origLen);
      processed++;
      continue;
    }

    if (isLight) {
      // sub-agent/guardian light mode: text only (handled above), no
      // tool_call/tool_result/reasoning/etc. reaching this point.
      countSkip(`response_item:${ptype}`);
      processed++;
      continue;
    }

    if (ptype === "function_call" || ptype === "custom_tool_call") {
      const name = typeof payload.name === "string" ? payload.name : undefined;
      const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
      const raw = ptype === "function_call" ? payload.arguments : payload.input;
      const isDelegation = name !== undefined && CODEX_DELEGATION_FUNCTION_NAMES.includes(name);
      const rawText = stringifyMaybe(raw);
      const t = isDelegation
        ? truncateHead(rawText, TEXT_MAX_CHARS)
        : truncateHead(rawText, TOOL_CALL_INPUT_HEAD_CHARS);
      if (isDelegation && callId) delegationCallIds.add(callId);
      pushEvent(session, line.byteOffset, ts, "tool_call", t.text, t.origLen, name, callId,
        isDelegation ? { delegates: true } : t.origLen > t.text.length ? { full_input: rawText } : {});
      processed++;
      continue;
    }
    if (ptype === "function_call_output" || ptype === "custom_tool_call_output") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
      const rawText = stringifyMaybe(payload.output);
      const isDelegationResult = callId !== undefined && delegationCallIds.has(callId);
      const t = isDelegationResult
        ? truncateHead(rawText, TEXT_MAX_CHARS)
        : truncateHeadTail(rawText, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS);
      pushEvent(
        session,
        line.byteOffset,
        ts,
        "tool_result",
        t.text,
        t.origLen,
        typeof payload.name === "string" ? payload.name : undefined,
        callId,
      );
      processed++;
      continue;
    }

    // reasoning, compaction, tool_search_call/output, web_search_call, and
    // any future response_item payload type: skipped and counted.
    countSkip(`response_item:${ptype}`);
    processed++;
  }

  const nextOffset =
    processed < lines.length ? lines[processed]!.byteOffset : readOffset + rawBytesRead;

  for (const session of acc.sessions.values()) {
    if (session.harness_version && !isKnownVersion(session.harness_version)) {
      warnings.push(`unrecognized codex version "${session.harness_version}" (known-good: 0.15x)`);
    }
  }

  // The seeded stub exists on every call; ship it only when this read has
  // something to say. Otherwise every rollout file would be re-POSTed on
  // every 5s tick for as long as it exists.
  const sessions = acc.events.length > 0 || sawMeta ? [...acc.sessions.values()] : [];

  return {
    sessions,
    events: acc.events,
    nextCursor: { path, fileId, offset: nextOffset } satisfies JsonlCursor,
    warnings,
    unknownTypeCounts: acc.unknownTypeCounts,
    degraded,
    rawBytesRead: nextOffset - readOffset,
    isLight,
    ...(newestQuota ? { quota: [newestQuota] } : {}),
  };
}

export const codexAdapter: SourceAdapter = {
  harness: "codex",
  isKnownVersion,
  discover,
  read,
};
