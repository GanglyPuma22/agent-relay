/**
 * Shared shape for the three ingestion adapters (claude/codex/openclaw).
 * A `SourceUnit` is one discoverable, independently-cursored stream: a
 * single JSONL file for claude/codex, or the whole database for openclaw.
 * Cursors are opaque to the caller but must be JSON-serializable so
 * `<dataDir>/cursors.json` can persist them.
 */

import type { QuotaObservationWire } from "../../shared/api.ts";

export type Harness = "claude" | "codex" | "openclaw" | "markdown" | "antigravity";
export type SessionKind = "main" | "subagent" | "guardian" | "hub_run";
export type EventRole = "user" | "assistant" | "tool_call" | "tool_result";

export interface SourceUnit {
  /** Stable key used for cursor persistence, e.g. an absolute file path. */
  id: string;
  kind: SessionKind | "db";
  /** Absolute path on this node, for jsonl-backed units (raw_ref / resume hints). */
  path?: string;
  /** markdown: the configured folder this file was found under (its relative path names the session). */
  root?: string;
  /** Pre-looked-up title (codex: from session_index.jsonl), if discover() found one. */
  title?: string;
  /**
   * The session's native_id, when discover() can establish it up front by
   * peeking the unit (codex: session_meta.payload.id from the file's first
   * line). Lets read() attach events to the right session even on a batch
   * that doesn't happen to include the line that first announced it (e.g.
   * a large file split across several ~2MB ingest batches) instead of
   * depending on re-seeing that line in every single call.
   * markdown: set by nameNotes() when the file can't take the id it asks for.
   */
  nativeId?: string;
  /**
   * codex forked sub-agent threads: byte offset where the thread's own lines
   * begin. Lines between the first one and this are a copy of the parent's
   * history (starting with the parent's session_meta) and are skipped.
   */
  ownHistoryStart?: number;
  /**
   * discover() could not finish describing this unit yet (codex: a new file
   * whose first lines are still being written). The caller should discover
   * again on its next pass rather than reuse this list.
   */
  provisional?: boolean;
}

export interface NormalizedSession {
  native_id: string;
  kind: SessionKind;
  parent_id?: string;
  title?: string;
  cwd?: string;
  /** Every folder this read saw the session in, `cwd` included: team mode needs each one's project (`sawCwd`). */
  cwds?: string[];
  git_branch?: string;
  model?: string;
  harness_version?: string;
  started_at?: number;
  last_event_at?: number;
  /** Absolute path to the original JSONL, or "db#<session_key>" for openclaw. */
  raw_ref?: string;
  /**
   * markdown: the source rewrites the whole file, so the server drops this
   * session's earlier events before inserting this batch's.
   */
  replace_events?: boolean;
}

/** Notes a folder the session worked in, without making it the session's `cwd`. */
export function sawCwd(session: NormalizedSession, cwd: string): void {
  if (!session.cwds?.includes(cwd)) (session.cwds ??= []).push(cwd);
}

export interface NormalizedEvent {
  session_native_id: string;
  seq: number;
  ts: number;
  role: EventRole;
  tool_name?: string;
  text: string;
  orig_len: number;
  raw_pos: number;
  /**
   * tool_use_id / call_id / toolCallId pairing a tool_call with its
   * tool_result, used by redact.ts to omit results of sensitive tool calls.
   * Never sent over the wire.
   */
  correlation_id?: string;
  /** A tool_call's whole input when `text` is cut short, for redact.ts to look for sensitive paths. Never sent. */
  full_input?: string;
  /** A tool_call that hands a prompt to another agent (see redact.ts). Never sent. */
  delegates?: boolean;
}

export interface ReadLimits {
  /** Stop once roughly this many characters of normalized text have been produced. */
  maxChars: number;
  /** The configured redaction patterns, for an adapter that splits a text: a part can start inside a secret. */
  extraPatterns?: string[];
}

export interface DegradedInfo {
  reason: string;
  /** Structure only: key names / short enum-like values, never message text. */
  sample: Record<string, unknown>;
}

export interface ReadResult {
  sessions: NormalizedSession[];
  events: NormalizedEvent[];
  nextCursor: unknown;
  warnings: string[];
  /** Unknown top-level `type` values seen, with counts. */
  unknownTypeCounts: Record<string, number>;
  degraded?: DegradedInfo;
  /** Raw bytes consumed from disk this read (for `hub agent scan` sizing). */
  rawBytesRead: number;
  /** True if this unit is a lightly-indexed sub-agent/guardian thread. */
  isLight: boolean;
  /** Usage-limit reading(s) extracted from this read, if any (codex `token_count` events). */
  quota?: QuotaObservationWire[];
}

/** What a discover() call could not list or will not index, so the caller can say so. */
export interface DiscoverReport {
  /** Folders that couldn't be listed: the files in them are missing from the units, not deleted. */
  unreadable: string[];
  /** Files over the size limit. They stay in the units, so what was indexed before isn't dropped. */
  tooBig: string[];
}

export interface SourceAdapter {
  harness: Harness;
  /** True if `version` looks like a version this adapter was built against. */
  isKnownVersion(version: string): boolean;
  discover(home: string, context?: { dataDir: string; report?: DiscoverReport }): Promise<SourceUnit[]>;
  read(unit: SourceUnit, cursor: unknown, limits: ReadLimits): Promise<ReadResult>;
}
