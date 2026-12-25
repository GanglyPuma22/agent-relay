import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { coldReader } from "./sources/cold.ts";
/**
 * The node side of `hub show --raw`: read the original transcript a session
 * was ingested from and send it back, capped (the newest part is kept) and
 * redacted. Whatever the server asks for, only a transcript this node's
 * ingester actually read is served (a cursors.json unit inside the
 * harness's configured home, or the configured OpenClaw db), and the
 * results of tool calls that touched a never-ship path are blanked, the
 * same rule ingestion applies.
 */
import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { platform } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import type { FetchSpec, RawFetchFinishRequest } from "../shared/api.ts";
import { loadCursors } from "./cursors.ts";
import { expandPath } from "./exec/harness.ts";
import { openclawAdapter, openclawEventJson } from "./sources/openclaw.ts";
import { antigravityMessage, antigravityUnits } from "./sources/antigravity.ts";
import { DEFAULT_NEVER_SHIP_PATHS, OMITTED_MARKER, redactText, touchesNeverShipPath } from "./redact.ts";

export const MAX_RAW_BYTES = 6 * 1024 * 1024;

export interface RawFetchConfig {
  node?: { harnesses?: Record<string, Record<string, unknown>> } | null;
  redact?: { extra_patterns?: string[]; never_ship_paths?: string[] } | null;
}

class RefusedError extends Error {}

function realpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    throw new RefusedError(`${p} no longer exists on this node`);
  }
}

const fold = (p: string) => (platform() === "win32" ? p.toLowerCase() : p);

function isInside(child: string, parent: string): boolean {
  return fold(child).startsWith(fold(parent.endsWith(sep) ? parent : parent + sep));
}

/** UNC shares and device paths (\\host\share, //host/share, \\?\, \\.\) would reach off the node. */
function isRemoteOrDevicePath(p: string): boolean {
  return /^[\\/]{2}/.test(p);
}

/** Tool-call lines (claude tool_use, codex function/custom/shell calls, OpenClaw toolCall). */
const CALL_LINE = /"type"\s*:\s*"(?:tool_use|function_call|custom_tool_call|local_shell_call|toolCall|tool_call)"/;
const CALL_IDS = /"(?:id|call_id|tool_use_id|toolCallId|tool_call_id)"\s*:\s*"([^"\\]{1,200})"/g;
const RESULT_REFS = /"(?:tool_use_id|call_id|toolCallId|tool_call_id)"\s*:\s*"([^"\\]{1,200})"/g;
const OMITTED_LINE = JSON.stringify({ type: "hub_omitted", reason: OMITTED_MARKER });

/**
 * Reads transcript lines once: remembers the ids of tool calls that touched
 * a never-ship path (anywhere in the transcript) and keeps the newest lines
 * that fit in `max` bytes.
 */
class TailCollector {
  private lines: string[] = [];
  private start = 0;
  private size = 0;
  private readonly hidden = new Set<string>();
  private readonly callLines = new Set<string>();
  bytes = 0;
  dropped = false;

  constructor(
    private readonly max: number,
    private readonly neverShip: string[],
  ) {}

  push(line: string): void {
    if (!line) return;
    const n = Buffer.byteLength(line) + 1;
    this.bytes += n;
    if (CALL_LINE.test(line) && touchesNeverShipPath(line, this.neverShip)) {
      for (const m of line.matchAll(CALL_IDS)) this.hidden.add(m[1]!);
      this.callLines.add(line);
    }
    this.lines.push(line);
    this.size += n;
    while (this.size > this.max && this.start < this.lines.length) {
      this.size -= Buffer.byteLength(this.lines[this.start++]!) + 1;
      this.dropped = true;
    }
    if (this.start > 10_000) {
      this.lines = this.lines.slice(this.start);
      this.start = 0;
    }
  }

  content(): string {
    const kept = this.lines.slice(this.start).map((line) => {
      if (this.hidden.size === 0 || this.callLines.has(line)) return line;
      for (const m of line.matchAll(RESULT_REFS)) if (this.hidden.has(m[1]!)) return OMITTED_LINE;
      return line;
    });
    return kept.length ? `${kept.join("\n")}\n` : "";
  }
}

function collectFile(path: string, into: TailCollector, filter: (line: string) => string = (s) => s): void {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let carry = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const text = carry + buf.toString("utf8", 0, n);
      const parts = text.split("\n");
      carry = parts.pop()!;
      for (const p of parts) into.push(filter(p.replace(/\r$/, "")));
    }
    into.push(filter(carry.replace(/\r$/, "")));
  } finally {
    closeSync(fd);
  }
}

function collectOpenclaw(dbPath: string, nativeId: string, into: TailCollector): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    let any = false;
    const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (!openclawAdapter.isKnownVersion(String(version))) throw new RefusedError("unsupported OpenClaw schema");
    const cold = coldReader(db, dbPath);
    const storage = version !== 19 ? "event_zstd, event_utf8_bytes" : "NULL AS event_zstd, NULL AS event_utf8_bytes";
    for (const r of db.query(`SELECT seq,event_json, ${storage} FROM transcript_events WHERE session_id = ? ORDER BY seq`).iterate(nativeId)) {
      any = true;
      const row = r as Parameters<typeof openclawEventJson>[0] & {seq:number};
      into.push(version === 48 && row.event_json === null && row.event_zstd === null
        ? cold(nativeId, row.seq, row.event_utf8_bytes) : openclawEventJson(row));
    }
    if (!any) throw new RefusedError(`no transcript rows for ${nativeId}`);
  } finally {
    db.close();
  }
}

/** Reads what `spec` points at, or explains why not. Never throws. */
export function readRawTranscript(
  spec: FetchSpec,
  cfg: RawFetchConfig | undefined,
  dataDir: string,
  max = MAX_RAW_BYTES,
): RawFetchFinishRequest {
  const neverShip = [...DEFAULT_NEVER_SHIP_PATHS, ...(cfg?.redact?.never_ship_paths ?? [])];
  const entry = cfg?.node?.harnesses?.[spec.harness];
  const out = new TailCollector(max, neverShip);
  try {
    if (!entry) throw new RefusedError(`${spec.harness} isn't configured on this node`);
    if (spec.harness === "antigravity") {
      const home = expandPath(typeof entry.home === "string" ? entry.home : "~/.gemini");
      const unit = antigravityUnits(home, dataDir).find((u) => u.path === spec.raw_ref && u.nativeId === spec.native_id);
      if (!unit || !(spec.raw_ref in loadCursors(join(dataDir, "cursors.json")))) {
        throw new RefusedError("not an Antigravity transcript this node ingested");
      }
      if (touchesNeverShipPath(realpath(spec.raw_ref), neverShip)) throw new RefusedError("a never-ship path");
      collectFile(spec.raw_ref, out, (line) => {
        try {
          const o = JSON.parse(line);
          if (!o || typeof o !== "object") return "";
          const message = antigravityMessage(o);
          return message ? JSON.stringify({ step_index: o.step_index, created_at: o.created_at, ...message }) : "";
        } catch { return ""; }
      });
    } else if (spec.harness === "openclaw") {
      const hash = spec.raw_ref.indexOf("#");
      const dbPath = hash > 0 ? spec.raw_ref.slice(0, hash) : "";
      if (typeof entry.db !== "string" || !dbPath || isRemoteOrDevicePath(dbPath)) {
        throw new RefusedError("not an OpenClaw transcript this node ingested");
      }
      const configured = expandPath(entry.db);
      if (fold(resolve(dbPath)) !== fold(resolve(configured)) || realpath(dbPath) !== realpath(configured)) {
        throw new RefusedError("not this node's OpenClaw database");
      }
      collectOpenclaw(dbPath, spec.native_id, out);
    } else {
      if (typeof entry.home !== "string") throw new RefusedError(`${spec.harness} has no home configured on this node`);
      const ref = spec.raw_ref;
      if (!isAbsolute(ref) || isRemoteOrDevicePath(ref) || !ref.toLowerCase().endsWith(spec.harness === "markdown" ? ".md" : ".jsonl")) {
        throw new RefusedError("not a transcript file");
      }
      const home = expandPath(entry.home);
      if (!isInside(resolve(ref), resolve(home))) throw new RefusedError(`not under this node's ${spec.harness} home`);
      if (!(ref in loadCursors(join(dataDir, "cursors.json")))) throw new RefusedError("not a transcript this node ingested");
      const archived = spec.harness === "codex" && platform() === "linux" && !existsSync(ref);
      let candidate = archived ? ref + ".zst" : ref;
      if (archived && !existsSync(candidate) && isInside(resolve(ref), resolve(home, "sessions"))
          && basename(ref).startsWith("rollout-") && basename(ref).endsWith("-" + spec.native_id + ".jsonl")) {
        candidate = join(home, "archived_sessions", basename(ref) + ".zst");
      }
      const file = realpath(candidate);
      if (!isInside(file, realpath(home))) throw new RefusedError(`not under this node's ${spec.harness} home`);
      if (touchesNeverShipPath(file, neverShip)) throw new RefusedError("a never-ship path");
      if (!archived) {
        collectFile(file, out);
      } else {
        // Only the adjacent archive of the original ingested path is eligible.
        const st = lstatSync(candidate);
        if (!st.isFile() || st.size > 256 * 1024 ** 2 || touchesNeverShipPath(ref, neverShip))
          throw new RefusedError("unsafe or oversized Codex archive");
        const dir = mkdtempSync(join(tmpdir(), "hub-zstd-"));
        try {
          const dst = join(dir, "session.jsonl");
          const r = spawnSync("/usr/bin/prlimit", ["--fsize=1073741824", "--", "/usr/bin/zstd",
            "-q", "-d", "-M128MB", "-o", dst, "--", file], {timeout:30000,stdio:"ignore"});
          if (r.status !== 0) throw new RefusedError("could not decompress Codex archive");
          collectFile(dst, out);
        } finally {
          rmSync(dir, {recursive:true,force:true});
        }
      }
    }
    return {
      content: redactText(out.content(), cfg?.redact?.extra_patterns ?? []),
      bytes: out.bytes,
      truncated: out.dropped,
    };
  } catch (err) {
    const why = err instanceof RefusedError ? `refused: ${err.message}` : `could not read it: ${(err as Error).message}`;
    return { error: why.slice(0, 500) };
  }
}
