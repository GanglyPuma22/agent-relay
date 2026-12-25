import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { HubConfig } from "../config/schema.ts";
import type {
  Harness,
  InventoryCoverage,
  RunState,
  SessionInventoryEntry,
  SessionInventoryResponse,
  WorkLifecycle,
  WorkFreshness,
  WorkReference,
  WorkStatusResponse,
} from "../shared/api.ts";
import { TERMINAL_RUN_STATES } from "../shared/api.ts";
import { getRunSessionId, shownApproval } from "./runs.ts";

const HARNESS = ["claude", "codex", "openclaw", "markdown", "antigravity"];
const SCOPES: Record<string, string> = {
  claude:
    "Configured projects and subagent JSONL; bounded-prefix identities only",
  codex:
    "Configured sessions rollout JSONL; excludes archived_sessions and other stores",
  openclaw:
    "Configured verified-schema DB transcript/current navigation IDs; excludes other DBs and cold archives",
  markdown: "Configured curated folder within adapter depth/file limits",
  antigravity:
    "Configured canonical transcript exports and discovered Hub run exports",
};
export class WorkError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
export interface InventoryOptions {
  node?: string;
  harness?: string;
  limit?: number;
  cursor?: string;
  order?: string;
}
interface Cursor {
  v: 1;
  high: number;
  node: string | null;
  harness: string | null;
  order: "asc" | "desc";
  lastNode: string;
  lastId: string;
}
interface RunRow {
  id: string;
  state: RunState;
  target_node: string;
  harness: Harness;
  session_id: string | null;
  session_native_id: string | null;
  created_at: number;
  claimed_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  activity_at: number | null;
  lease_until: number | null;
  approval_json: string | null;
}
interface SessionRow {
  id: string;
  node: string;
  harness: Harness;
  native_id: string;
  kind: SessionInventoryEntry["kind"];
  title: string | null;
  cwd: string | null;
  repo: string | null;
  last_event_at: number | null;
  last_discovered_at: number | null;
  last_ingested_at: number | null;
  events_count: number;
  max_event_id: number | null;
}
const SESSION_SELECT = `SELECT s.*,i.last_discovered_at,i.last_ingested_at,
  (SELECT COUNT(*) FROM events e WHERE e.session_id=s.id) AS events_count,
  (SELECT MAX(id) FROM events e WHERE e.session_id=s.id) AS max_event_id
  FROM sessions s JOIN session_inventory i ON i.session_id=s.id`;
const RUN_SELECT = `SELECT id,state,target_node,harness,session_id,session_native_id,
  created_at,claimed_at,started_at,finished_at,activity_at,lease_until,approval_json FROM runs`;

function latestRun(db: Database, session: SessionRow): RunRow | null {
  const nativeId = getRunSessionId({
    session_id: null,
    session_native_id: session.native_id,
    target_node: session.node,
    harness: session.harness,
  }) === session.id ? session.native_id : null;
  return db
    .query(
      `${RUN_SELECT}
        WHERE session_id=? OR (session_id IS NULL AND target_node=? AND harness=? AND session_native_id=?)
        ORDER BY created_at DESC,id DESC LIMIT 1`,
    )
    .get(session.id, session.node, session.harness, nativeId) as RunRow | null;
}
function lifecycle(run: RunRow | null, now: number): WorkLifecycle {
  if (!run)
    return {
      state: "unknown",
      last_reported_state: null,
      provenance: "unverified",
      run_id: null,
      observed_at: null,
      lease_until: null,
      stale: false,
      awaiting_approval: false,
    };
  const terminal = (TERMINAL_RUN_STATES as readonly string[]).includes(
    run.state,
  );
  const stale =
    !terminal &&
    run.state !== "queued" &&
    (run.lease_until === null || run.lease_until <= now);
  const approval = terminal || stale ? null : shownApproval(run, now);
  return {
    state: stale ? "unknown" : run.state,
    last_reported_state: run.state,
    provenance: "hub_run",
    run_id: run.id,
    observed_at: Math.max(
      run.created_at,
      run.claimed_at ?? 0,
      run.started_at ?? 0,
      run.finished_at ?? 0,
      run.activity_at ?? 0,
    ),
    lease_until: run.lease_until,
    stale,
    awaiting_approval: approval?.decision === null && approval.expires_at > now,
  };
}
function freshness(
  db: Database,
  config: HubConfig,
  node: string | null,
  harness: Harness | null,
  now: number,
): WorkFreshness {
  const n = node
    ? (db
        .query("SELECT last_seen_at,revoked_at FROM nodes WHERE name=?")
        .get(node) as {
        last_seen_at: number | null;
        revoked_at: number | null;
      } | null)
    : null;
  const src =
    node && harness
      ? (db
          .query(
            "SELECT state,last_ingest_at FROM sources WHERE node=? AND harness=?",
          )
          .get(node, harness) as {
          state: WorkFreshness["source_state"];
          last_ingest_at: number | null;
        } | null)
      : null;
  const d =
    node && harness
      ? (db
          .query(
            "SELECT observed_at FROM source_discovery WHERE node=? AND harness=?",
          )
          .get(node, harness) as { observed_at: number } | null)
      : null;
  return {
    node_last_seen_at: n?.last_seen_at ?? null,
    node_online:
      !!n &&
      n.revoked_at === null &&
      n.last_seen_at !== null &&
      now - n.last_seen_at <= config.auth.online_after_seconds * 1000,
    node_revoked: n?.revoked_at !== undefined && n.revoked_at !== null,
    source_state: src?.state ?? null,
    source_last_ingest_at: src?.last_ingest_at ?? null,
    discovery_observed_at: d?.observed_at ?? null,
  };
}
function entry(
  db: Database,
  config: HubConfig,
  row: SessionRow,
  now: number,
  run: RunRow | null = latestRun(db, row),
): SessionInventoryEntry {
  return {
    session_id: row.id,
    node: row.node,
    harness: row.harness,
    native_id: row.native_id,
    kind: run ? "hub_run" : row.kind,
    title: row.title,
    cwd: row.cwd,
    repo: row.repo,
    last_event_at: row.last_event_at,
    last_discovered_at: row.last_discovered_at,
    last_ingested_at: row.last_ingested_at,
    events_count: row.events_count,
    lifecycle: lifecycle(run, now),
    freshness: freshness(db, config, row.node, row.harness, now),
    history: {
      session_id: row.id,
      path: `/v1/sessions/${encodeURIComponent(row.id)}`,
    },
  };
}
function coverage(
  db: Database,
  config: HubConfig,
  opts: InventoryOptions,
  now: number,
): InventoryCoverage[] {
  const pairs = new Map<string, { node: string; harness: Harness }>();
  for (const [node, n] of Object.entries(config.nodes))
    for (const harness of Object.keys(n.harnesses ?? {})) {
      if (HARNESS.includes(harness))
        pairs.set(`${node}:${harness}`, { node, harness: harness as Harness });
    }
  for (const row of db
    .query(
      "SELECT node,harness FROM sources UNION SELECT node,harness FROM source_discovery UNION SELECT node,harness FROM sessions",
    )
    .all() as { node: string; harness: Harness }[])
    pairs.set(`${row.node}:${row.harness}`, row);
  return [...pairs.values()]
    .filter(
      (r) =>
        (!opts.node || r.node === opts.node) &&
        (!opts.harness || r.harness === opts.harness),
    )
    .sort((a, b) =>
      a.node < b.node
        ? -1
        : a.node > b.node
          ? 1
          : a.harness < b.harness
            ? -1
            : 1,
    )
    .map((r) => {
      const d = db
        .query(
          "SELECT observed_at,progress_json FROM source_discovery WHERE node=? AND harness=?",
        )
        .get(r.node, r.harness) as {
        observed_at: number;
        progress_json: string;
      } | null;
      const src = db
        .query(
          "SELECT state,last_ingest_at FROM sources WHERE node=? AND harness=?",
        )
        .get(r.node, r.harness) as {
        state: InventoryCoverage["source_state"];
        last_ingest_at: number | null;
      } | null;
      const progress = d ? JSON.parse(d.progress_json) : null;
      return {
        ...r,
        scope:
          (SCOPES[r.harness] ?? "Unknown adapter coverage") +
          "; enumerated units only, inaccessible directories are not attested",
        state: progress
          ? progress.complete
            ? "complete"
            : "partial"
          : "indexed_only",
        observed_at: d?.observed_at ?? null,
        stale:
          !d || now - d.observed_at > config.auth.online_after_seconds * 1000,
        progress,
        source_state: src?.state ?? null,
        last_ingest_at: src?.last_ingest_at ?? null,
      };
    });
}
export function listSessionInventory(
  db: Database,
  config: HubConfig,
  opts: InventoryOptions,
  now: number,
): SessionInventoryResponse {
  const limit = opts.limit ?? 50,
    order = opts.order ?? "asc";
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw new WorkError("invalid_limit");
  if (order !== "asc" && order !== "desc") throw new WorkError("invalid_order");
  if (
    opts.node !== undefined &&
    (opts.node.length === 0 || opts.node.length > 4096)
  )
    throw new WorkError("invalid_node");
  if (opts.harness !== undefined && !HARNESS.includes(opts.harness))
    throw new WorkError("invalid_harness");
  const filters = {
    node: opts.node ?? null,
    harness: opts.harness ?? null,
    order,
  };
  let cursor: Cursor | undefined;
  if (opts.cursor !== undefined) {
    try {
      if (opts.cursor.length > 16_384 || !/^[A-Za-z0-9_-]+$/.test(opts.cursor))
        throw Error();
      cursor = JSON.parse(
        Buffer.from(opts.cursor, "base64url").toString(),
      ) as Cursor;
      if (
        cursor.v !== 1 ||
        !Number.isSafeInteger(cursor.high) ||
        cursor.high < 0 ||
        typeof cursor.lastNode !== "string" ||
        typeof cursor.lastId !== "string" ||
        cursor.node !== filters.node ||
        cursor.harness !== filters.harness ||
        cursor.order !== order
      )
        throw Error();
    } catch {
      throw new WorkError("invalid_cursor");
    }
  }
  const high =
    cursor?.high ??
    (
      db
        .query("SELECT COALESCE(MAX(seq),0) AS n FROM session_inventory")
        .get() as { n: number }
    ).n;
  const base =
    "i.seq<=? AND (? IS NULL OR s.node=?) AND (? IS NULL OR s.harness=?)";
  const args = [
    high,
    filters.node,
    filters.node,
    filters.harness,
    filters.harness,
  ];
  const cmp = order === "asc" ? ">" : "<";
  const after = cursor
    ? ` AND (s.node ${cmp} ? OR (s.node=? AND s.id ${cmp} ?))`
    : "";
  const rows = db
    .query(
      `${SESSION_SELECT} WHERE ${base}${after} ORDER BY s.node ${order},s.id ${order} LIMIT ?`,
    )
    .all(
      ...args,
      ...(cursor ? [cursor.lastNode, cursor.lastNode, cursor.lastId] : []),
      limit + 1,
    ) as SessionRow[];
  const visible = rows.slice(0, limit),
    last = visible.at(-1);
  const next =
    rows.length > limit && last
      ? Buffer.from(
          JSON.stringify({
            v: 1,
            high,
            ...filters,
            lastNode: last.node,
            lastId: last.id,
          }),
        ).toString("base64url")
      : null;
  const groups = db
    .query(
      `SELECT s.node,COUNT(*) AS sessions FROM sessions s JOIN session_inventory i ON i.session_id=s.id WHERE ${base} GROUP BY s.node ORDER BY s.node ${order}`,
    )
    .all(...args) as { node: string; sessions: number }[];
  return {
    now,
    sessions: visible.map((r) => entry(db, config, r, now)),
    next_cursor: next,
    groups,
    coverage: coverage(db, config, opts, now),
  };
}
export function pollWorkStatus(
  db: Database,
  config: HubConfig,
  body: unknown,
  now: number,
): WorkStatusResponse {
  const refs = (body as { refs?: unknown })?.refs;
  if (
    !Array.isArray(refs) ||
    refs.length > 100 ||
    refs.some(
      (r) =>
        !r ||
        typeof r !== "object" ||
        Object.keys(r).length !== 1 ||
        !(
          (typeof r.run_id === "string" &&
            r.run_id.length > 0 &&
            r.run_id.length <= 4096) ||
          (typeof r.session_id === "string" &&
            r.session_id.length > 0 &&
            r.session_id.length <= 4096)
        ),
    )
  )
    throw new WorkError("invalid_refs");
  return {
    now,
    statuses: (refs as WorkReference[]).map((reference) => {
      let run: RunRow | null = null,
        row: SessionRow | null = null;
      let sessionId: string | null;
      if (reference.run_id) {
        run = db
          .query(`${RUN_SELECT} WHERE id=?`)
          .get(reference.run_id) as RunRow | null;
        sessionId = run ? getRunSessionId(run) : null;
      } else {
        sessionId = reference.session_id!;
      }
      if (sessionId) {
        row = db
          .query(`${SESSION_SELECT} WHERE s.id=?`)
          .get(sessionId) as SessionRow | null;
        if (!reference.run_id && row) run = latestRun(db, row);
      }
      const status = {
        reference,
        found: !!run || !!row,
        node: run?.target_node ?? row?.node ?? null,
        session_id: reference.run_id ? sessionId : row?.id ?? null,
        lifecycle: lifecycle(run, now),
        session: row ? entry(db, config, row, now, reference.run_id ? latestRun(db, row) : run) : null,
        freshness: freshness(
          db,
          config,
          run?.target_node ?? row?.node ?? null,
          run?.harness ?? row?.harness ?? null,
          now,
        ),
      };
      // Exclude receipt/heartbeat/lease timestamps. Stale boundary and real activity remain evidence.
      const stableLifecycle = ({ lease_until: _, ...rest }: WorkLifecycle) =>
        rest;
      const evidence = {
        ...status,
        freshness: undefined,
        lifecycle: stableLifecycle(status.lifecycle),
        session: status.session
          ? {
              ...status.session,
              freshness: undefined,
              last_discovered_at: undefined,
              last_ingested_at: undefined,
              lifecycle: stableLifecycle(status.session.lifecycle),
            }
          : null,
        max_event_id: row?.max_event_id ?? null,
      };
      return {
        ...status,
        change_token: createHash("sha256")
          .update(JSON.stringify(evidence))
          .digest("hex"),
      };
    }),
  };
}
