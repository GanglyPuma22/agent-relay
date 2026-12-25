/** Metadata discovery is separate from transcript cursors/backfill. Never emit events. */
import { Database } from "bun:sqlite";
import {
  openSync,
  readSync,
  closeSync,
  accessSync,
  constants,
  statSync,
} from "node:fs";
import { basename, relative, sep } from "node:path";
import {
  OPENCLAW_SCHEMA_VERSIONS,
  INGEST_DISCOVER_INTERVAL_MS,
} from "../shared/limits.ts";
import type {
  Harness,
  IngestBatchRequest,
  IngestSessionWire,
} from "../shared/api.ts";
import type { SourceUnit } from "./sources/types.ts";
import { parseFrontMatter } from "./sources/markdown.ts";

const PREFIX_BYTES = 64 * 1024;
const FILES_PER_TICK = 25;
const DB_PAGE = 100;
export interface DiscoveryState {
  home?: string;
  units?: SourceUnit[];
  processed: number;
  unresolved: number;
  after: string;
  finishedAt?: number;
}
export function newDiscoveryState(): DiscoveryState {
  return { processed: 0, unresolved: 0, after: "" };
}
function prefix(path: string, limit = PREFIX_BYTES): string {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(limit);
    return bytes
      .subarray(0, readSync(fd, bytes, 0, bytes.length, 0))
      .toString("utf8");
  } finally {
    closeSync(fd);
  }
}
function metadata(
  harness: Harness,
  unit: SourceUnit,
): IngestSessionWire | undefined {
  const kind = unit.kind === "db" ? "main" : unit.kind;
  const base = { kind, raw_ref: unit.path };
  if (harness === "codex" || harness === "antigravity") {
    return unit.nativeId
      ? { ...base, native_id: unit.nativeId, title: unit.title?.slice(0, 160) }
      : undefined;
  }
  const text = prefix(unit.path!);
  if (harness === "markdown") {
    // An unterminated frontmatter prefix might hide a thread_id; don't guess.
    if (
      /^\uFEFF?---[ \t]*\r?\n/.test(text) &&
      !/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.test(text)
    )
      return;
    const { meta, body } = parseFrontMatter(text);
    const scalar = (v: string | string[] | undefined) =>
      Array.isArray(v) ? v.join(", ") : v;
    return {
      ...base,
      native_id:
        unit.nativeId ||
        scalar(meta.thread_id) ||
        (unit.root
          ? relative(unit.root, unit.path!).split(sep).join("/")
          : basename(unit.path!)),
      title:
        scalar(meta.title)?.slice(0, 160) ||
        /^#[ \t]+(.+)$/m.exec(body)?.[1]?.slice(0, 160),
      cwd: unit.root,
    };
  }
  if (harness === "claude") {
    const identify = (header: string): IngestSessionWire | undefined => {
      // Only complete prefix lines: never parse a cut JSON record or invent a filename ID.
      const end = header.lastIndexOf("\n");
      if (end < 0) return;
      const lines = header.slice(0, end).split("\n");
      for (const line of lines) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          !obj ||
          !["user", "assistant"].includes(String(obj.type)) ||
          typeof obj.sessionId !== "string" ||
          !obj.sessionId
        )
          continue;
        return kind === "subagent"
          ? {
              ...base,
              native_id: typeof obj.agentId === "string" ? obj.agentId : unit.id,
              parent_id: obj.sessionId,
            }
          : { ...base, native_id: obj.sessionId };
      }
    };
    const first = identify(text);
    if (first || Buffer.byteLength(text) < PREFIX_BYTES) return first;
    // A large settings or tool record can precede the first user message.
    // Keep the normal 64 KiB case cheap and cap a single retry at 256 KiB.
    return identify(prefix(unit.path!, PREFIX_BYTES * 4));
  }
}
function openclawPage(
  path: string,
  after: string,
): { sessions: IngestSessionWire[]; more: boolean } {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA query_only=1; PRAGMA busy_timeout=100;");
    const version = (
      db.query("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    if (!OPENCLAW_SCHEMA_VERSIONS.includes(version))
      throw new Error(`unsupported OpenClaw metadata schema ${version}`);
    const rows = db
      .query(
        `WITH ids AS (
      SELECT session_id AS id FROM transcript_events WHERE session_id > ?
      UNION SELECT current_session_id AS id FROM session_nodes WHERE current_session_id > ?
    ) SELECT id FROM ids ORDER BY id LIMIT ?`,
      )
      .all(after, after, DB_PAGE + 1) as { id: string }[];
    const sessions = rows.slice(0, DB_PAGE).map(({ id }): IngestSessionWire => {
      const node = db
        .query(
          `SELECT n.session_key,n.label,n.display_name,p.current_session_id AS parent_id
        FROM session_nodes n LEFT JOIN session_nodes p ON p.session_key=n.parent_session_key
        WHERE n.current_session_id=? LIMIT 1`,
        )
        .get(id) as {
        session_key: string;
        label: string | null;
        display_name: string | null;
        parent_id: string | null;
      } | null;
      return {
        native_id: id,
        kind: node?.parent_id ? "subagent" : "main",
        ...(node?.parent_id ? { parent_id: node.parent_id } : {}),
        title: (node?.display_name ?? node?.label)?.slice(0, 160),
        raw_ref: `${path}#${node?.session_key ?? id}`,
      };
    });
    return { sessions, more: rows.length > DB_PAGE };
  } finally {
    db.close();
  }
}

/** At most 25 file prefixes (64 KiB plus one bounded Claude retry), or 100 DB rows per tick. */
export async function discoveryTick(
  harness: Harness,
  units: SourceUnit[],
  home: string,
  state: DiscoveryState,
  now: number,
  post: (batch: IngestBatchRequest) => Promise<void>,
  log: (level: "info" | "error", message: string) => void,
): Promise<void> {
  const sameHome = state.home === home;
  if (
    sameHome &&
    state.finishedAt !== undefined &&
    now - state.finishedAt < INGEST_DISCOVER_INTERVAL_MS
  )
    return;
  if (!sameHome || !state.units || state.finishedAt !== undefined) {
    state.home = home;
    state.units = [...units];
    state.processed = 0;
    state.unresolved = 0;
    state.after = "";
    delete state.finishedAt;
  }
  try {
    if (harness !== "openclaw") {
      try {
        accessSync(home, constants.R_OK);
        if (!statSync(home).isDirectory()) throw new Error();
      } catch {
        await post({
          harness,
          sessions: [],
          events: [],
          source_health: { state: "degraded" },
          discovery: {
            processed: 0,
            total: null,
            unresolved: 0,
            complete: false,
            error: "Configured metadata root is unavailable",
          },
        });
        state.finishedAt = now;
        return;
      }
    }
    let sessions: IngestSessionWire[] = [],
      processed = state.processed,
      unresolved = state.unresolved,
      end = false,
      after = state.after;
    let total: number | null = state.units.length;
    if (harness === "openclaw") {
      const page = openclawPage(home, after);
      sessions = page.sessions;
      processed += sessions.length;
      end = !page.more;
      after = sessions.at(-1)?.native_id ?? after;
      total = end ? processed : null;
    } else {
      const chunk = state.units.slice(processed, processed + FILES_PER_TICK);
      for (const unit of chunk) {
        try {
          const s = metadata(harness, unit);
          if (s) sessions.push(s);
          else unresolved++;
        } catch {
          unresolved++;
        }
      }
      processed += chunk.length;
      end = processed === state.units.length;
    }
    await post({
      harness,
      sessions,
      events: [],
      source_health: { state: "ok" },
      discovery: {
        processed,
        total,
        unresolved,
        complete: end && unresolved === 0,
      },
    });
    state.processed = processed;
    state.unresolved = unresolved;
    state.after = after;
    if (end) state.finishedAt = now;
  } catch (err) {
    log(
      "error",
      `${harness}: metadata discovery failed: ${(err as Error).message}`,
    );
  }
}
