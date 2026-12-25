/** Antigravity CLI and desktop conversation exports (1.4.x).
 * Read only canonical transcript.jsonl files: transcript_full and chunks contain
 * duplicate material/private reasoning. Tool results have no reliable call IDs,
 * so only completed user/assistant prose is shipped, never tool payloads.
 */
import { TEXT_MAX_CHARS, truncateHead } from "../../shared/limits.ts";
import { Database } from "bun:sqlite";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, isAbsolute } from "node:path";
import { readNewLines, type JsonlCursor } from "./jsonl-reader.ts";
import { listDirs } from "./walk.ts";
import type { NormalizedSession, ReadResult, SourceAdapter, SourceUnit } from "./types.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
interface SnapshotCursor extends JsonlCursor { stamp?: string }
export function antigravityStamp(path: string): string {
  const st = statSync(path);
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

/** A fixed layout, with realpath containment: no recursive scan of credentials or symlinks. */
export function antigravityUnits(home: string, dataDir?: string): SourceUnit[] {
  const stores = ["antigravity-cli", "antigravity"].map((name) => ({ root: join(home, name), hub: false }));
  if (dataDir) for (const run of listDirs(join(dataDir, "runs"))) {
    stores.push({ root: join(run, "antigravity-home", ".gemini", "antigravity-cli"), hub: true });
  }
  const units: SourceUnit[] = [];
  for (const { root, hub } of stores) {
    const titles = new Map<string, string>();
    let db: Database | undefined;
    try {
      db = new Database(join(root, "conversation_summaries.db"), { readonly: true });
      for (const row of db.query("SELECT conversation_id, title FROM conversation_summaries").all() as { conversation_id: string; title: string }[]) {
        if (row.title) titles.set(row.conversation_id, row.title);
      }
    } catch { /* optional metadata cache; canonical transcripts remain sufficient */ }
    finally { db?.close(); }
    for (const brain of listDirs(join(root, "brain"))) {
      const nativeId = basename(brain);
      if (!UUID.test(nativeId)) continue;
      const path = join(brain, ".system_generated", "logs", "transcript.jsonl");
      try {
        if (!lstatSync(path).isFile()) continue;
        const rel = relative(realpathSync(root), realpathSync(path));
        if (isAbsolute(rel) || rel.startsWith("..")) continue;
      } catch { continue; }
      units.push({ id: path, path, root, nativeId, kind: hub ? "hub_run" : "main", title: titles.get(nativeId) });
    }
  }
  return units.sort((a, b) => a.id.localeCompare(b.id));
}

/** Explicit allowlist, also used by raw fetch: never return thinking/tool fields. */
export function antigravityMessage(o: Record<string, unknown>): { role: "user" | "assistant"; text: string } | undefined {
  if (o.status !== "DONE" || typeof o.content !== "string") return;
  if (o.type === "USER_INPUT" && o.source === "USER_EXPLICIT") {
    // The remaining envelope is injected metadata/settings, not the user's request.
    const wrapped = o.content.match(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>(?:\s*<|\s*$)/);
    return { role: "user", text: wrapped ? wrapped[1]! : o.content };
  }
  if (o.type === "PLANNER_RESPONSE" && o.source === "MODEL") return { role: "assistant", text: o.content };
}

export const antigravityAdapter: SourceAdapter = {
  harness: "antigravity",
  isKnownVersion: (v) => /^1\.4\./.test(v),
  async discover(home, context) { return antigravityUnits(home, context?.dataDir); },
  async read(unit, saved, limits) {
    const path = unit.path!;
    const stamp = antigravityStamp(path);
    const cursor = saved as SnapshotCursor | undefined;
    // Exports may be rewritten in place as steps complete. Replay changed snapshots;
    // step_index is stable across rewrites, so server dedupe absorbs earlier steps.
    const read = readNewLines(path, cursor?.stamp === stamp ? cursor : undefined);
    const out: ReadResult = { sessions: [], events: [], nextCursor: saved, warnings: [], unknownTypeCounts: {}, rawBytesRead: 0, isLight: false };
    const session: NormalizedSession = { native_id: unit.nativeId!, kind: unit.kind === "hub_run" ? "hub_run" : "main", raw_ref: path, title: unit.title };
    let offset = read.readOffset;
    let chars = 0;
    for (let i = 0; i < read.lines.length; i++) {
      const line = read.lines[i]!;
      if (chars >= limits.maxChars) break;
      let o: Record<string, unknown>;
      try { o = JSON.parse(line.text); }
      catch {
        out.degraded = { reason: "malformed Antigravity JSONL", sample: {} };
        break; // retry this line after the writer fixes it
      }
      if (!o || typeof o !== "object" || !Number.isSafeInteger(o.step_index) || (o.step_index as number) < 0 || typeof o.type !== "string") {
        out.degraded = { reason: "unrecognized Antigravity step schema", sample: { keys: Object.keys(o ?? {}) } };
        break;
      }
      const message = antigravityMessage(o);
      if (message?.text.trim()) {
        const ts = Date.parse(String(o.created_at));
        if (!Number.isFinite(ts)) {
          out.degraded = { reason: "invalid Antigravity timestamp", sample: { keys: Object.keys(o) } };
          break;
        }
        const text = truncateHead(message.text, TEXT_MAX_CHARS);
        out.events.push({ session_native_id: session.native_id, seq: o.step_index as number, ts, role: message.role, text: text.text, orig_len: text.origLen, raw_pos: line.byteOffset });
        chars += text.text.length;
        session.started_at = Math.min(session.started_at ?? ts, ts);
        session.last_event_at = Math.max(session.last_event_at ?? ts, ts);
        if (!session.title && message.role === "user") session.title = message.text.slice(0, 160);
      }
      offset = read.lines[i + 1]?.byteOffset ?? read.readOffset + read.rawBytesRead;
    }
    if (read.skippedLongLineBytes) {
      out.degraded = { reason: "Antigravity step exceeds read window", sample: {} };
      offset = read.readOffset; // don't silently lose dialogue
    }
    if (out.events.length) out.sessions.push(session);
    out.rawBytesRead = offset - read.readOffset;
    out.nextCursor = { path, fileId: read.fileId, offset, stamp } satisfies SnapshotCursor;
    return out;
  },
};
