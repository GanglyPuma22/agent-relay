/**
 * POST /v1/ingest: validates one harness's batch of sessions/events from a
 * node (never trusting a `node` field in the body — the node comes from
 * the bearer token, see auth.ts) and upserts it. Sessions are upserted
 * keeping the earliest `started_at`, the latest `last_event_at`, and the
 * latest known `title` (renames win); events are inserted `ON CONFLICT DO
 * NOTHING` so a resent (overlapping) batch after a network retry is a no-op.
 * Individually malformed sessions/events are dropped and counted as
 * `rejected` instead of failing the whole batch: the agent resends an
 * identical batch until it gets a 200, so one bad record must never stall a
 * harness forever. `sources` tracks health and a running `events_count`.
 */
import type { Database } from "bun:sqlite";
import { statfsSync, statSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { release } from "node:os";
import type { HubConfig } from "../config/schema.ts";
import { redactText } from "../agent/redact.ts";
import type { Harness, IngestBatchRequest, IngestEventWire, IngestResponse, SessionKind } from "../shared/api.ts";
import { recordProjects } from "./team.ts";

const GIB = 1024 ** 3;
const DEFAULT_MIN_FREE_GIB = 10;
const DEFAULT_WSL_HOST_VOLUME = "/mnt/c";

export type IngestStorageProblem = {
  status: 507 | 503;
  error: "insufficient_storage" | "storage_check_unavailable";
  message: string;
};

function availableBytes(path: string): number {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}

/** WSL's virtual disk can report free blocks after its physical backing volume runs low. */
function ingestVolumes(dataDir: string, config: HubConfig["services"]["hub"]) {
  const minimum = config.ingest_min_free_gib ?? DEFAULT_MIN_FREE_GIB;
  const autoHostVolume = config.ingest_host_volume === undefined && /microsoft.*wsl2/i.test(release());
  const hostPath = autoHostVolume ? DEFAULT_WSL_HOST_VOLUME : config.ingest_host_volume;
  const volumes = [{ path: dataDir, label: "Hub database volume", mounted: false }];
  if (hostPath) volumes.push({ path: hostPath, label: "host backing volume", mounted: autoHostVolume });
  return { minimum, volumes: minimum === 0 ? [] : volumes };
}

/** SQLite's own limit, or a disk the free-space check sees differently. */
export const SQLITE_FULL: IngestStorageProblem = {
  status: 507,
  error: "insufficient_storage",
  message: "Transcript ingest paused. SQLite ran out of space while writing the batch.",
};

export function unreadableVolume(label: string): IngestStorageProblem {
  return { status: 503, error: "storage_check_unavailable", message: `Transcript ingest paused. Hub cannot check free space on the ${label}.` };
}

function shortOf(free: number, minimum: number, label: string): IngestStorageProblem | undefined {
  if (free >= minimum * GIB) return undefined;
  return {
    status: 507,
    error: "insufficient_storage",
    message: `Transcript ingest paused. The ${label} has ${(free / GIB).toFixed(2)} GiB free and requires ${minimum} GiB.`,
  };
}

/**
 * Why new conversations can't be taken now, by the free space. Off the server's thread, for watch.ts to keep
 * asking: a volume that has stopped answering mustn't hold up the rest.
 */
export function createIngestStorageLook(
  dataDir: string,
  config: HubConfig["services"]["hub"],
  freeBytes = async (path: string) => {
    const { bavail, bsize } = await statfs(path);
    return bavail * bsize;
  },
): () => Promise<IngestStorageProblem | undefined> {
  const { minimum, volumes } = ingestVolumes(dataDir, config);
  return async () => {
    for (const { path, label, mounted } of volumes) {
      let free: number;
      try {
        if (mounted && (await stat(path)).dev === (await stat("/mnt")).dev) throw new Error("Windows backing volume is not mounted");
        free = await freeBytes(path);
      } catch {
        return unreadableVolume(label);
      }
      const problem = shortOf(free, minimum, label);
      if (problem) return problem;
    }
  };
}

/**
 * Bytes the hub can still take on its data volume (and the WSL host volume) above its ingest reserve
 * (`ingest_min_free_gib`, default 10 GiB): the smallest across the checked volumes. undefined when
 * free space cannot be read.
 */
export function createStorageRoom(
  dataDir: string,
  config: HubConfig["services"]["hub"],
  freeBytes = availableBytes,
): () => number | undefined {
  const minimum = config.ingest_min_free_gib ?? DEFAULT_MIN_FREE_GIB;
  const autoHostVolume = config.ingest_host_volume === undefined && /microsoft.*wsl2/i.test(release());
  const hostPath = autoHostVolume ? DEFAULT_WSL_HOST_VOLUME : config.ingest_host_volume;
  const paths = [dataDir, ...(hostPath ? [hostPath] : [])];
  return () => {
    let room = Infinity;
    for (const path of paths) {
      try {
        if (autoHostVolume && path === DEFAULT_WSL_HOST_VOLUME && statSync(path).dev === statSync("/mnt").dev) return undefined;
        room = Math.min(room, freeBytes(path) - minimum * GIB);
      } catch {
        return undefined;
      }
    }
    return Math.max(0, room);
  };
}

const VALID_HARNESS = new Set<Harness>(["claude", "codex", "openclaw", "markdown", "antigravity"]);
const VALID_ROLE = new Set(["user", "assistant", "tool_call", "tool_result"]);
const VALID_KIND = new Set<SessionKind>(["main", "subagent", "guardian", "hub_run"]);

export type ValidationResult =
  | { ok: true; batch: IngestBatchRequest; rejected: number }
  | { ok: false; error: string };

function isValidSession(s: unknown): boolean {
  if (!s || typeof s !== "object") return false;
  const rec = s as Record<string, unknown>;
  return typeof rec.native_id === "string" && rec.native_id.length > 0 && VALID_KIND.has(rec.kind as SessionKind);
}

function isValidEvent(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const rec = e as Record<string, unknown>;
  return (
    typeof rec.session_native_id === "string" &&
    rec.session_native_id.length > 0 &&
    Number.isFinite(rec.seq) &&
    Number.isFinite(rec.ts) &&
    typeof rec.role === "string" &&
    VALID_ROLE.has(rec.role) &&
    typeof rec.text === "string" &&
    Number.isFinite(rec.orig_len) &&
    Number.isFinite(rec.raw_pos)
  );
}

/**
 * Validates the parsed JSON body. The envelope (harness, arrays) must be
 * well-formed or the batch is refused; individual bad sessions/events are
 * filtered out and counted. Never trusts a body-supplied `node`.
 */
export function validateIngestBody(body: unknown): ValidationResult {
  if (!body || typeof body !== "object") return { ok: false, error: "invalid_body" };
  const b = body as Record<string, unknown>;
  if (typeof b.harness !== "string" || !VALID_HARNESS.has(b.harness as Harness)) {
    return { ok: false, error: "invalid_harness" };
  }
  if (!Array.isArray(b.sessions)) return { ok: false, error: "invalid_sessions" };
  if (!Array.isArray(b.events)) return { ok: false, error: "invalid_events" };
  let discovery: IngestBatchRequest["discovery"];
  if (b.discovery !== undefined) {
    const d = b.discovery as Record<string, unknown> | null;
    const count = (v: unknown): v is number =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (
      !d ||
      typeof d !== "object" ||
      !count(d.processed) ||
      !count(d.unresolved) ||
      !(d.total === null || count(d.total)) ||
      typeof d.complete !== "boolean" ||
      (d.error !== undefined &&
        (typeof d.error !== "string" || d.error.length > 512 || d.complete)) ||
      d.unresolved > d.processed ||
      (d.total !== null && d.processed > (d.total as number)) ||
      (d.complete &&
        (d.total === null || d.processed !== d.total || d.unresolved !== 0)) ||
      b.events.length !== 0 ||
      b.markdown_live_refs !== undefined ||
      b.quota !== undefined ||
      b.sessions.length > 200 ||
      b.sessions.some((v: unknown) => {
        if (!isValidSession(v)) return true;
        const s = v as Record<string, unknown>;
        return (
          s.replace_events !== undefined ||
          (s.native_id as string).length > 4096 ||
          ["title", "cwd", "parent_id", "raw_ref"].some(
            (k) =>
              s[k] !== undefined &&
              (typeof s[k] !== "string" || (s[k] as string).length > 16384),
          )
        );
      })
    ) {
      return { ok: false, error: "invalid_discovery" };
    }
    discovery = {
      processed: d.processed,
      total: d.total,
      unresolved: d.unresolved,
      complete: d.complete,
      ...(typeof d.error === "string" ? { error: d.error } : {}),
    };
  }
  const sessions = b.sessions.filter(isValidSession);
  const events = b.events.filter(isValidEvent);
  const rejected = b.sessions.length - sessions.length + (b.events.length - events.length);
  const health = b.source_health as Record<string, unknown> | undefined;
  const state = health?.state === "degraded" ? "degraded" : "ok";
  const lastError = typeof health?.last_error === "string" ? health.last_error : undefined;

  return {
    ok: true,
    batch: {
      harness: b.harness as Harness,
      ...(discovery ? { discovery } : {}),
      sessions: sessions as IngestBatchRequest["sessions"],
      events: events as IngestBatchRequest["events"],
      source_health: { state, last_error: lastError },
      ...(b.harness === "markdown" && Array.isArray(b.markdown_live_refs) && b.markdown_live_refs.every((r) => typeof r === "string")
        ? { markdown_live_refs: b.markdown_live_refs as string[] }
        : {}),
    },
    rejected,
  };
}

/**
 * Second redaction pass over a batch, in place (nodes redact before sending). A node still on an older
 * build sends what its own patterns miss, and this keeps that out of the database. What only the node
 * knows, which result belongs to a call that read a credentials file, can't be redone here.
 */
export function scrubBatch(batch: IngestBatchRequest, extraPatterns: string[] = []): void {
  for (const s of batch.sessions) if (typeof s.title === "string") s.title = redactText(s.title, extraPatterns);
  for (const e of batch.events) e.text = redactText(e.text, extraPatterns);
}

/** Deletes a session's events and returns how many there were (`changes` would count trigger work too). */
function deleteEvents(db: Database, sessionId: string): number {
  const n = (db.query("SELECT COUNT(*) AS n FROM events WHERE session_id = ?").get(sessionId) as { n: number }).n;
  db.query("DELETE FROM events WHERE session_id = ?").run(sessionId);
  return n;
}

/**
 * For a session about to be replaced: keeps the stored events whose text is also in `incoming`, moved to
 * their new place, and deletes the rest. A kept event keeps its row, and so its embeddings: editing one
 * section of a note must not pay for embedding all the others again.
 */
function keepUnchangedEvents(db: Database, sessionId: string, incoming: IngestEventWire[]): { removed: number } {
  const stored = new Map<string, number[]>();
  for (const r of db.query("SELECT id, text FROM events WHERE session_id = ? ORDER BY seq").all(sessionId) as { id: number; text: string }[]) {
    const ids = stored.get(r.text);
    if (ids) ids.push(r.id);
    else stored.set(r.text, [r.id]);
  }
  const moves: { id: number; e: IngestEventWire }[] = [];
  const seqs = new Set<number>();
  for (const e of incoming) {
    if (seqs.has(e.seq)) continue; // an older agent can send two notes under one id
    seqs.add(e.seq);
    const id = stored.get(e.text)?.shift();
    if (id !== undefined) moves.push({ id, e });
  }
  let removed = 0;
  const drop = db.query("DELETE FROM events WHERE id = ?");
  for (const ids of stored.values()) for (const id of ids) {
    drop.run(id);
    removed++;
  }
  // (session_id, seq) is unique, so step aside first: two sections may have swapped places.
  const aside = db.query("UPDATE events SET seq = -1 - seq WHERE id = ?");
  for (const m of moves) aside.run(m.id);
  const place = db.query("UPDATE events SET seq = ?, ts = ?, orig_len = ?, raw_pos = ? WHERE id = ?");
  for (const { id, e } of moves) place.run(e.seq, e.ts, e.orig_len, e.raw_pos, id);
  return { removed };
}

/** Link a session first seen through ingest or metadata discovery to its stored run. */
function linkStoredRun(db: Database, sessionId: string): void {
  db.query(
    `UPDATE sessions SET kind = 'hub_run',
       run_id = (SELECT id FROM runs WHERE session_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1)
     WHERE id = ?1 AND run_id IS NULL AND EXISTS (SELECT 1 FROM runs WHERE session_id = ?1)`,
  ).run(sessionId);
}

/** Upserts one node+harness batch inside a single transaction. Returns accepted/duplicate event counts. */
export function ingestBatch(
  db: Database,
  node: string,
  batch: IngestBatchRequest,
  now: number,
): IngestResponse {
  let accepted = 0;
  let duplicates = 0;
  let removed = 0; // events deleted by replacement/pruning, taken off the source's count

  const run = db.transaction(() => {
    if (batch.discovery) {
      // Server-enforced isolation: no transcript replacement, pruning, or activity writes.
      if (
        batch.events.length ||
        batch.markdown_live_refs !== undefined ||
        batch.quota !== undefined ||
        batch.sessions.some((s) => s.replace_events !== undefined)
      ) {
        throw new Error("invalid discovery mutation");
      }
      for (const s of batch.sessions) {
        const id = `${node}:${batch.harness}:${s.native_id}`;
        db.query(
          `INSERT INTO sessions (id,node,harness,native_id,kind,parent_id,title,cwd,raw_ref)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          parent_id=COALESCE(sessions.parent_id,excluded.parent_id),
          title=COALESCE(sessions.title,excluded.title), cwd=COALESCE(sessions.cwd,excluded.cwd),
          raw_ref=COALESCE(sessions.raw_ref,excluded.raw_ref)`,
        ).run(
          id,
          node,
          batch.harness,
          s.native_id,
          s.kind,
          s.parent_id ?? null,
          s.title ?? null,
          s.cwd ?? null,
          s.raw_ref ?? null,
        );
        linkStoredRun(db, id);
        db.query(
          "UPDATE session_inventory SET last_discovered_at=? WHERE session_id=?",
        ).run(now, id);
      }
      db.query(
        `INSERT INTO source_discovery (node,harness,observed_at,progress_json) VALUES (?,?,?,?)
        ON CONFLICT(node,harness) DO UPDATE SET observed_at=excluded.observed_at,progress_json=excluded.progress_json`,
      ).run(node, batch.harness, now, JSON.stringify(batch.discovery));
      return;
    }
    for (const s of batch.sessions) {
      const id = `${node}:${batch.harness}:${s.native_id}`;
      // Older Antigravity runs retained native IDs but deliberately omitted search links.
      if (batch.harness === "antigravity") {
        db.query(`UPDATE runs SET session_id = ? WHERE target_node = ? AND harness = 'antigravity'
          AND session_native_id = ? AND session_id IS NULL`).run(id, node, s.native_id);
      }
      const existing = db.query("SELECT started_at, last_event_at, title FROM sessions WHERE id = ?").get(
        id,
      ) as { started_at: number | null; last_event_at: number | null; title: string | null } | undefined;

      // markdown digests are rewritten in place: drop the old events this batch no longer has (the
      // delete triggers clear their FTS rows and embedding chunks) before its new ones go in.
      if (existing && s.replace_events === true && batch.harness === "markdown") {
        const kept = keepUnchangedEvents(db, id, batch.events.filter((e) => e.session_native_id === s.native_id));
        removed += kept.removed;
      }

      if (!existing) {
        db.query(
          `INSERT INTO sessions
             (id, node, harness, native_id, kind, parent_id, title, cwd, cwd_norm, repo, git_branch,
              model, harness_version, started_at, last_event_at, raw_ref)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          node,
          batch.harness,
          s.native_id,
          s.kind,
          s.parent_id ?? null,
          s.title ?? null,
          s.cwd ?? null,
          s.cwd_norm ?? null,
          s.repo ?? null,
          s.git_branch ?? null,
          s.model ?? null,
          s.harness_version ?? null,
          s.started_at ?? null,
          s.last_event_at ?? null,
          s.raw_ref ?? null,
        );
      } else {
        const startedAt =
          existing.started_at !== null && s.started_at !== undefined
            ? Math.min(existing.started_at, s.started_at)
            : (existing.started_at ?? s.started_at ?? null);
        const lastEventAt =
          existing.last_event_at !== null && s.last_event_at !== undefined
            ? Math.max(existing.last_event_at, s.last_event_at)
            : (existing.last_event_at ?? s.last_event_at ?? null);
        const title = s.title ?? existing.title ?? null;
        db.query(
          `UPDATE sessions SET
             kind = CASE WHEN run_id IS NOT NULL THEN 'hub_run' ELSE ? END, parent_id = COALESCE(parent_id, ?), title = ?,
             cwd = COALESCE(?, cwd), cwd_norm = COALESCE(?, cwd_norm), repo = COALESCE(?, repo),
             git_branch = COALESCE(?, git_branch), model = COALESCE(?, model),
             harness_version = COALESCE(?, harness_version),
             started_at = ?, last_event_at = ?, raw_ref = COALESCE(?, raw_ref)
           WHERE id = ?`,
        ).run(
          s.kind,
          s.parent_id ?? null,
          title,
          s.cwd ?? null,
          s.cwd_norm ?? null,
          s.repo ?? null,
          s.git_branch ?? null,
          s.model ?? null,
          s.harness_version ?? null,
          startedAt,
          lastEventAt,
          s.raw_ref ?? null,
          id,
        );
      }
      linkStoredRun(db, id);
      if (s.projects !== undefined) recordProjects(db, id, s.projects);
      db.query("UPDATE session_inventory SET last_ingested_at = ? WHERE session_id = ?").run(now, id);
    }

    for (const e of batch.events) {
      const sessionId = `${node}:${batch.harness}:${e.session_native_id}`;
      const result = db
        .query(
          `INSERT INTO events (session_id, seq, ts, role, tool_name, text, orig_len, raw_pos)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (session_id, seq) DO NOTHING`,
        )
        .run(sessionId, e.seq, e.ts, e.role, e.tool_name ?? null, e.text, e.orig_len, e.raw_pos);
      if (result.changes > 0) accepted++;
      else duplicates++;
    }

    // Digest files that vanished (deleted/renamed): drop their sessions, events (FTS rows and chunks go
    // with them by trigger) so they stop being searchable.
    if (batch.harness === "markdown" && batch.markdown_live_refs) {
      const live = JSON.stringify(batch.markdown_live_refs);
      const gone = db
        .query(
          `SELECT id FROM sessions WHERE node = ? AND harness = 'markdown'
             AND (raw_ref IS NULL OR raw_ref NOT IN (SELECT value FROM json_each(?)))`,
        )
        .all(node, live) as { id: string }[];
      for (const g of gone) {
        removed += deleteEvents(db, g.id);
        db.query("DELETE FROM sessions WHERE id = ?").run(g.id);
      }
    }

    db.query(
      `INSERT INTO sources (node, harness, state, last_error, last_ingest_at, events_count)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (node, harness) DO UPDATE SET
         state = excluded.state, last_error = excluded.last_error,
         last_ingest_at = excluded.last_ingest_at,
         events_count = MAX(0, sources.events_count + excluded.events_count)`,
    ).run(node, batch.harness, batch.source_health.state, batch.source_health.last_error ?? null, now, accepted - removed);
  });
  run();

  return { accepted, duplicates };
}
