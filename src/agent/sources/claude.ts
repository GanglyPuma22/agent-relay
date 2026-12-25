/**
 * claude-jsonl adapter: "<home>/projects/<project>/<session-id>.jsonl"
 * (main sessions) and
 * "<home>/projects/<project>/<session-id>/subagents/agent-<id>.jsonl"
 * (sub-agent threads, isSidechain: true).
 *
 * Seen in real transcripts: many more top-level `type` values than these two
 * (custom-title, agent-name, mode, permission-mode, file-history-snapshot,
 * atis-latch, system, cost-state, bridge-session, file-history-delta,
 * pr-link, frame-link, artifact-comment-monitor, artifact-autoreact-ledger).
 * All of these are counted as unknown and skipped — only user/assistant
 * lines are indexed, plus the two title lines below.
 *
 * Titles: `{type:"custom-title", customTitle, sessionId}` (a user rename)
 * and `{type:"ai-title", aiTitle, sessionId}` (auto-generated). Both repeat
 * through a file. No file seen so far mixed the two, so a
 * custom title only beats an ai-title within one read; across reads the
 * server keeps the latest.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_TOKEN_SHAPE } from "../../shared/claude-token.ts";
import {
  SEQ_SUBINDEX_MULTIPLIER,
  TEXT_MAX_CHARS,
  TOOL_CALL_INPUT_HEAD_CHARS,
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  truncateHead,
  truncateHeadTail,
} from "../../shared/limits.ts";
import { readNewLines, type JsonlCursor } from "./jsonl-reader.ts";
import { listDirs, listFiles } from "./walk.ts";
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

/**
 * Tool names whose invocation launches a sub-agent. Seen in real
 * transcripts: "Agent". "Task" is kept as an alias — it's the name
 * used in some Claude Code skill docs/older builds — so a differently
 * named build still gets full-text delegation indexing; extend here if
 * another name shows up.
 */
export const CLAUDE_DELEGATION_TOOL_NAMES = ["Agent", "Task"];

const KNOWN_VERSION = /^2\.1\.\d+$/;

interface Accumulator {
  sessions: Map<string, NormalizedSession>;
  events: NormalizedEvent[];
  unknownTypeCounts: Record<string, number>;
  seenSkip: { thinking: number; image: number; other: number };
}

function isKnownVersion(version: string): boolean {
  return KNOWN_VERSION.test(version);
}

async function discover(home: string): Promise<SourceUnit[]> {
  const projectsDir = join(home, "projects");
  const units: SourceUnit[] = [];
  if (!existsSync(projectsDir)) return units;

  // <project>/<session>.jsonl, then <project>/<session>/subagents/agent-*.jsonl.
  const projects = listDirs(projectsDir);
  for (const project of projects) {
    for (const path of listFiles(project, (name) => name.endsWith(".jsonl"))) {
      units.push({ id: path, kind: "main", path });
    }
  }
  const isAgentFile = (name: string) => name.startsWith("agent-") && name.endsWith(".jsonl");
  for (const project of projects) {
    for (const session of listDirs(project)) {
      for (const path of listFiles(join(session, "subagents"), isAgentFile)) {
        units.push({ id: path, kind: "subagent", path });
      }
    }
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

function updateSessionMeta(
  session: NormalizedSession,
  obj: Record<string, unknown>,
  ts: number,
  rawRef: string,
): void {
  if (typeof obj.cwd === "string" && obj.cwd) {
    session.cwd = obj.cwd;
    sawCwd(session, obj.cwd);
  }
  if (typeof obj.gitBranch === "string" && obj.gitBranch) session.git_branch = obj.gitBranch;
  if (typeof obj.version === "string" && obj.version) session.harness_version = obj.version;
  session.raw_ref = rawRef;
  if (session.started_at === undefined || ts < session.started_at) session.started_at = ts;
  if (session.last_event_at === undefined || ts > session.last_event_at) session.last_event_at = ts;
}

function toTs(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return ms;
  }
  return Date.now();
}

interface Block {
  type?: string;
  [k: string]: unknown;
}

/** Processes one user/assistant line's message content into events, honoring delegation full-text rules. */
function processMessageLine(
  acc: Accumulator,
  session: NormalizedSession,
  isLight: boolean,
  delegationCallIds: Set<string>,
  message: { role?: string; content?: unknown },
  seq: number,
  ts: number,
): void {
  const role = message.role;
  const content = message.content;

  // A single JSONL line's content array can hold several blocks (e.g. a
  // text block and a tool_use block on the same assistant turn), each of
  // which becomes its own event. `seq` must be unique per session, so each
  // event pushed for this line gets `seq * SEQ_SUBINDEX_MULTIPLIER +
  // blockSeq++`; `raw_pos` keeps the plain byte offset for reference.
  let blockSeq = 0;
  const nextSeq = () => seq * SEQ_SUBINDEX_MULTIPLIER + blockSeq++;

  const pushText = (r: "user" | "assistant", text: string) => {
    const t = truncateHead(text, TEXT_MAX_CHARS);
    acc.events.push({
      session_native_id: session.native_id,
      seq: nextSeq(),
      ts,
      role: r,
      text: t.text,
      orig_len: t.origLen,
      raw_pos: seq,
    });
  };

  if (typeof content === "string") {
    if (role === "user" || role === "assistant") pushText(role, content);
    return;
  }
  if (!Array.isArray(content)) return;

  for (const raw of content) {
    const block = raw as Block;
    const btype = block.type;
    if (btype === "text" && (role === "user" || role === "assistant")) {
      pushText(role, typeof block.text === "string" ? block.text : "");
      continue;
    }
    if (btype === "thinking" || btype === "image") {
      acc.seenSkip[btype === "thinking" ? "thinking" : "image"]++;
      continue;
    }
    if (isLight) continue; // sub-agent light mode: text only, no tool_use/tool_result

    if (btype === "tool_use") {
      const name = typeof block.name === "string" ? block.name : undefined;
      const id = typeof block.id === "string" ? block.id : undefined;
      const inputJson = JSON.stringify(block.input ?? {});
      const isDelegation = name !== undefined && CLAUDE_DELEGATION_TOOL_NAMES.includes(name);
      let text: string;
      let origLen: number;
      if (isDelegation) {
        const input = (block.input ?? {}) as Record<string, unknown>;
        const description = typeof input.description === "string" ? input.description : "";
        const prompt = typeof input.prompt === "string" ? input.prompt : "";
        const full = description ? `${description}\n\n${prompt}` : prompt;
        const t = truncateHead(full, TEXT_MAX_CHARS);
        text = t.text;
        origLen = t.origLen;
        if (id) delegationCallIds.add(id);
      } else {
        const t = truncateHead(inputJson, TOOL_CALL_INPUT_HEAD_CHARS);
        text = t.text;
        origLen = t.origLen;
      }
      acc.events.push({
        session_native_id: session.native_id,
        seq: nextSeq(),
        ts,
        role: "tool_call",
        tool_name: name,
        text,
        orig_len: origLen,
        raw_pos: seq,
        correlation_id: id,
        ...(isDelegation ? { delegates: true } : origLen > text.length ? { full_input: inputJson } : {}),
      });
      continue;
    }
    if (btype === "tool_result") {
      const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
      const rawContent = block.content;
      // Before it is cut in the middle, which could leave the end of a token nobody recognizes.
      const resultText = (
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent
                .map((b) => (b && typeof b === "object" && "text" in b ? String((b as Block).text ?? "") : ""))
                .join("\n")
            : ""
      ).replace(new RegExp(CLAUDE_TOKEN_SHAPE, "g"), "[REDACTED:claude_token]");
      const isDelegationResult = toolUseId !== undefined && delegationCallIds.has(toolUseId);
      const t = isDelegationResult
        ? truncateHead(resultText, TEXT_MAX_CHARS)
        : truncateHeadTail(resultText, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS);
      acc.events.push({
        session_native_id: session.native_id,
        seq: nextSeq(),
        ts,
        role: "tool_result",
        text: t.text,
        orig_len: t.origLen,
        raw_pos: seq,
        correlation_id: toolUseId,
      });
      continue;
    }
    acc.seenSkip.other++;
  }
}

const REQUIRED_FIELDS = ["sessionId", "uuid", "timestamp", "message"] as const;

function findMissingField(obj: Record<string, unknown>): string | undefined {
  for (const f of REQUIRED_FIELDS) {
    if (obj[f] === undefined || obj[f] === null) return f;
  }
  const message = obj.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object") return "message";
  if (message.role === undefined) return "message.role";
  if (message.content === undefined) return "message.content";
  return undefined;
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

  const isLight = unit.kind === "subagent";
  const acc: Accumulator = {
    sessions: new Map(),
    events: [],
    unknownTypeCounts: {},
    seenSkip: { thinking: 0, image: 0, other: 0 },
  };
  // Correlates a delegation tool_use with its later tool_result within THIS
  // read() call only; it doesn't persist across cursor ticks. A tool_use
  // whose tool_result lands in the next batch (rare — the ~2MB/batch budget
  // usually keeps an assistant turn and its immediately-following tool
  // result together) falls back to normal head/tail truncation.
  const delegationCallIds = new Set<string>();
  let charBudget = 0;
  let processed = 0;
  let degraded: DegradedInfo | undefined;
  const customTitled = new Set<string>();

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
      continue; // corrupt line: skip, don't take down the whole unit
    }
    const type = typeof obj.type === "string" ? obj.type : "(missing)";

    if ((type === "custom-title" || type === "ai-title") && !isLight) {
      const raw = type === "custom-title" ? obj.customTitle : obj.aiTitle;
      const title = typeof raw === "string" ? raw.trim() : "";
      if (title && typeof obj.sessionId === "string") {
        const isCustom = type === "custom-title";
        if (isCustom || !customTitled.has(obj.sessionId)) {
          const session = touchSession(acc, obj.sessionId);
          session.title = title;
          session.raw_ref = path;
          if (isCustom) customTitled.add(obj.sessionId);
        }
      }
      processed++;
      continue;
    }

    if (type !== "user" && type !== "assistant") {
      acc.unknownTypeCounts[type] = (acc.unknownTypeCounts[type] ?? 0) + 1;
      processed++;
      continue;
    }

    const missing = findMissingField(obj);
    if (missing) {
      degraded = {
        reason: `${type} line missing required field "${missing}"`,
        sample: { type, keys: Object.keys(obj).sort() },
      };
      break; // freeze the cursor at this line; don't advance past it
    }

    const nativeId = String(obj.sessionId);
    const session = touchSession(acc, nativeId);
    session.kind = isLight ? (unit.kind as "subagent") : "main";
    if (isLight) {
      // sessionId on a subagent file is the PARENT's session id; the
      // sub-agent's own native id is its agentId (falls back to the file path).
      const agentId = typeof obj.agentId === "string" ? obj.agentId : unit.id;
      session.parent_id = nativeId;
      session.native_id = agentId;
      acc.sessions.delete(nativeId);
      acc.sessions.set(agentId, session);
    }

    const ts = toTs(obj.timestamp);
    updateSessionMeta(session, obj, ts, path);
    const message = obj.message as { role?: string; content?: unknown; model?: string };
    if (typeof message.model === "string") session.model = message.model;

    const before = acc.events.length;
    processMessageLine(acc, session, isLight, delegationCallIds, message, line.byteOffset, ts);
    for (let i = before; i < acc.events.length; i++) charBudget += acc.events[i]!.text.length;

    processed++;
  }

  const nextOffset =
    processed < lines.length ? lines[processed]!.byteOffset : readOffset + rawBytesRead;

  for (const session of acc.sessions.values()) {
    if (session.harness_version && !isKnownVersion(session.harness_version)) {
      warnings.push(`unrecognized claude version "${session.harness_version}" (known-good: 2.1.x)`);
    }
  }

  return {
    sessions: [...acc.sessions.values()],
    events: acc.events,
    nextCursor: { path, fileId, offset: nextOffset } satisfies JsonlCursor,
    warnings,
    unknownTypeCounts: acc.unknownTypeCounts,
    degraded,
    rawBytesRead: nextOffset - readOffset,
    isLight,
  };
}

export const claudeAdapter: SourceAdapter = {
  harness: "claude",
  isKnownVersion,
  discover,
  read,
};
