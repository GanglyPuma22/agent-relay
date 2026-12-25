/**
 * Raw fetch: `hub show --raw` asks the node that ingested a session for the
 * original transcript. The request rides the same claim long-poll as
 * dispatched runs; the node reads only the file (or OpenClaw rows) it
 * ingested that session from, caps and redacts it, and posts it back.
 * Content is kept a day, then dropped.
 */
import type { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import type { HubConfig } from "../config/schema.ts";
import { redactText } from "../agent/redact.ts";
import type { FetchSpec, Harness, RawFetchResponse } from "../shared/api.ts";
import { RunError } from "./runs.ts";

const LEASE_MS = 60_000;
/** A fetch nobody answered in this long fails (node offline, or an agent without raw fetch). */
const ANSWER_WITHIN_MS = 120_000;
const KEEP_MS = 86_400_000;
export const MAX_RAW_CHARS = 8_000_000;
const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

interface FetchRow {
  id: string;
  session_id: string;
  node: string;
  harness: Harness;
  native_id: string;
  raw_ref: string;
  requester: string;
  state: RawFetchResponse["state"];
  created_at: number;
  lease_until: number | null;
  finished_at: number | null;
  content: string | null;
  bytes: number | null;
  truncated: number;
  error: string | null;
}

function newFetchId(): string {
  let id = "f";
  for (let i = 0; i < 6; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return id;
}

function toResponse(r: FetchRow, withContent: boolean): RawFetchResponse {
  const out: RawFetchResponse = {
    id: r.id,
    session_id: r.session_id,
    node: r.node,
    state: r.state,
    created_at: r.created_at,
    finished_at: r.finished_at,
    bytes: r.bytes,
    truncated: r.truncated === 1,
    error: r.error,
  };
  if (withContent && r.content !== null) out.content = r.content;
  return out;
}

export function createFetch(db: Database, requester: string, sessionId: string, now: number): RawFetchResponse {
  db.query("DELETE FROM raw_fetches WHERE created_at < ?").run(now - KEEP_MS);
  const s = db.query("SELECT id, node, harness, native_id, raw_ref FROM sessions WHERE id = ?").get(sessionId) as {
    id: string;
    node: string;
    harness: Harness;
    native_id: string;
    raw_ref: string | null;
  } | null;
  if (!s) throw new RunError(404, "session_not_found", `no session ${sessionId}`);
  if (!s.raw_ref) throw new RunError(404, "no_raw_ref", "the node didn't record where this session came from");
  const id = newFetchId();
  db.query(
    `INSERT INTO raw_fetches (id, session_id, node, harness, native_id, raw_ref, requester, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
  ).run(id, s.id, s.node, s.harness, s.native_id, s.raw_ref, requester, now);
  return toResponse(fetchRow(db, id)!, false);
}

function fetchRow(db: Database, id: string): FetchRow | null {
  return db.query("SELECT * FROM raw_fetches WHERE id = ?").get(id) as FetchRow | null;
}

/** The oldest fetch for `node` that's queued or whose claim lapsed. */
export function claimFetch(db: Database, node: string, now: number): FetchSpec | null {
  const r = db
    .query(
      `UPDATE raw_fetches SET state = 'claimed', lease_until = ?
       WHERE id = (SELECT id FROM raw_fetches
                   WHERE node = ? AND (state = 'queued' OR (state = 'claimed' AND lease_until < ?)) AND created_at >= ?
                   ORDER BY created_at LIMIT 1)
       RETURNING *`,
    )
    .get(now + LEASE_MS, node, now, now - ANSWER_WITHIN_MS) as FetchRow | null;
  if (!r) return null;
  return { id: r.id, session_id: r.session_id, harness: r.harness, native_id: r.native_id, raw_ref: r.raw_ref };
}

export function finishFetch(db: Database, config: HubConfig, node: string, id: string, body: unknown, now: number): RawFetchResponse {
  const r = fetchRow(db, id);
  if (!r || r.node !== node) throw new RunError(404, "fetch_not_found", `no fetch ${id} for this node`);
  if (r.state === "done" || r.state === "failed") return toResponse(r, false);
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const error = typeof b.error === "string" && b.error.trim() ? b.error.trim().slice(0, 1000) : null;
  let content = typeof b.content === "string" ? b.content : null;
  let truncated = b.truncated === true;
  if (content !== null && content.length > MAX_RAW_CHARS) {
    content = content.slice(content.length - MAX_RAW_CHARS);
    truncated = true;
  }
  if (content !== null) content = redactText(content, config.redact?.extra_patterns ?? []);
  const bytes = typeof b.bytes === "number" && Number.isFinite(b.bytes) ? Math.trunc(b.bytes) : null;
  db.query(
    `UPDATE raw_fetches SET state = ?, finished_at = ?, lease_until = NULL, content = ?, bytes = ?, truncated = ?, error = ?
     WHERE id = ?`,
  ).run(error || content === null ? "failed" : "done", now, error ? null : content, bytes, truncated ? 1 : 0, error ?? (content === null ? "the node sent no content" : null), id);
  return toResponse(fetchRow(db, id)!, false);
}

export function getFetch(db: Database, id: string, now: number): RawFetchResponse | null {
  const r = fetchRow(db, id);
  if (!r) return null;
  if ((r.state === "queued" || r.state === "claimed") && now - r.created_at > ANSWER_WITHIN_MS) {
    db.query("UPDATE raw_fetches SET state = 'failed', finished_at = ?, error = ? WHERE id = ?").run(
      now,
      `${r.node} didn't answer within ${ANSWER_WITHIN_MS / 60_000} min (offline, or its agent predates raw fetch)`,
      id,
    );
    return toResponse(fetchRow(db, id)!, true);
  }
  return toResponse(r, true);
}

export function isFetchFinished(f: RawFetchResponse): boolean {
  return f.state === "done" || f.state === "failed";
}
