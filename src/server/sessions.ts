/**
 * GET /v1/sessions/:id — a single session's metadata plus a window of its
 * events, either centered on `around=<seq>` (falling back to the nearest
 * earlier event if that exact seq doesn't exist) or, with no anchor, the
 * first `2*context+1` events from the start of the session. The window is
 * computed by array position, not by seq arithmetic — `seq` values aren't
 * contiguous (see shared/limits.ts's SEQ_SUBINDEX_MULTIPLIER and the plain
 * byte-offset seqs from the JSONL adapters), so "N events on each side"
 * only means what it says if we count events, not seq distance.
 */
import type { Database } from "bun:sqlite";
import { SHOW_DEFAULT_CONTEXT } from "../shared/limits.ts";
import type { EventRole, Harness, SessionKind, SessionShowResponse } from "../shared/api.ts";

interface SessionRow {
  id: string;
  node: string;
  harness: Harness;
  native_id: string;
  kind: SessionKind;
  parent_id: string | null;
  title: string | null;
  cwd: string | null;
  cwd_norm: string | null;
  repo: string | null;
  git_branch: string | null;
  model: string | null;
  harness_version: string | null;
  started_at: number | null;
  last_event_at: number | null;
  raw_ref: string | null;
}

interface EventRow {
  seq: number;
  ts: number;
  role: EventRole;
  tool_name: string | null;
  text: string;
}

export interface SessionShowOptions {
  around?: number;
  context?: number;
}

export function getSessionShow(
  db: Database,
  sessionId: string,
  opts: SessionShowOptions = {},
): SessionShowResponse | undefined {
  const sessionRow = db.query("SELECT * FROM sessions WHERE id = ?").get(sessionId) as SessionRow | undefined;
  if (!sessionRow) return undefined;

  const context = opts.context ?? SHOW_DEFAULT_CONTEXT;
  const seqRows = db
    .query("SELECT seq FROM events WHERE session_id = ? ORDER BY seq ASC")
    .all(sessionId) as { seq: number }[];

  let startIndex: number;
  let endIndex: number;
  if (seqRows.length === 0) {
    startIndex = 0;
    endIndex = -1; // empty window
  } else if (opts.around === undefined) {
    startIndex = 0;
    endIndex = Math.min(seqRows.length - 1, 2 * context);
  } else {
    let anchorIndex = seqRows.findIndex((r) => r.seq === opts.around);
    if (anchorIndex === -1) {
      // No exact seq match: anchor at the nearest event at or before `around`.
      anchorIndex = 0;
      for (let i = 0; i < seqRows.length; i++) {
        if (seqRows[i]!.seq <= opts.around) anchorIndex = i;
        else break;
      }
    }
    startIndex = Math.max(0, anchorIndex - context);
    endIndex = Math.min(seqRows.length - 1, anchorIndex + context);
  }

  const events: SessionShowResponse["events"] =
    endIndex < startIndex
      ? []
      : ((db
          .query(
            `SELECT seq, ts, role, tool_name, text FROM events
             WHERE session_id = ? AND seq >= ? AND seq <= ?
             ORDER BY seq ASC`,
          )
          .all(sessionId, seqRows[startIndex]!.seq, seqRows[endIndex]!.seq) as EventRow[]) as SessionShowResponse["events"]);

  return {
    session: {
      id: sessionRow.id,
      node: sessionRow.node,
      harness: sessionRow.harness,
      native_id: sessionRow.native_id,
      kind: sessionRow.kind,
      parent_id: sessionRow.parent_id,
      title: sessionRow.title,
      cwd: sessionRow.cwd,
      cwd_norm: sessionRow.cwd_norm,
      repo: sessionRow.repo,
      git_branch: sessionRow.git_branch,
      model: sessionRow.model,
      harness_version: sessionRow.harness_version,
      started_at: sessionRow.started_at,
      last_event_at: sessionRow.last_event_at,
      raw_ref: sessionRow.raw_ref,
    },
    events,
  };
}
