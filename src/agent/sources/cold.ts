import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

interface Archive {
  archive_name: string;
  archive_sha256: string;
  archive_bytes: number;
  event_count: number;
  generation: string;
}

// Schema 48 may leave only the index in SQLite. Keep one verified chunk per read.
export function coldReader(db: Database, path: string) {
  let cachedSession = "";
  let events = new Map<number, string>();
  return (session: string, seq: number, length: number | null): string => {
    if (cachedSession !== session || !events.has(seq)) {
      const root = db.query("SELECT archive_name,archive_sha256,archive_bytes,event_count,generation FROM session_transcript_cold_archives WHERE session_id=? AND storage='file'").get(session) as Archive | null;
      if (!root) throw Error("missing archive metadata");
      const part = db.query("SELECT archive_name,archive_sha256,archive_bytes,event_count FROM session_transcript_cold_archive_chunks WHERE session_id=? AND first_seq<=? AND last_seq>=?").get(session, seq, seq) as Archive | null;
      const a = part ?? root;
      if (!/^[0-9a-f]{64}$/.test(a.archive_sha256) || a.archive_name !== a.archive_sha256 + ".jsonl.zst") throw Error("bad archive name");
      const dir = join(dirname(dirname(realpathSync(path))), "sessions", "cold");
      if (realpathSync(dir) !== dir) throw Error("unexpected archive directory");
      const fd = openSync(join(dir, a.archive_name), constants.O_RDONLY | constants.O_NOFOLLOW);
      let packed: Buffer;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size !== a.archive_bytes || stat.size > 32 * 1024 ** 2) throw Error("bad archive size");
        packed = readFileSync(fd);
      } finally { closeSync(fd); }
      if (createHash("sha256").update(packed).digest("hex") !== a.archive_sha256) throw Error("bad archive digest");
      const raw = zstdDecompressSync(packed, {maxOutputLength: 64 * 1024 ** 2});
      const lines = new TextDecoder("utf-8", {fatal:true}).decode(raw).split("\n");
      const header = JSON.parse(lines.shift()!);
      if (header.kind !== "header" || header.version !== 1 || header.sessionId !== session || header.generation !== root.generation) throw Error("wrong archive header");
      const batch = new Map<number,string>();
      for (const line of lines) {
        if (!line) continue;
        const item = JSON.parse(line);
        if (item.kind !== "event") continue;
        const {seq: n,event_json: payload} = item.row;
        if (!Number.isSafeInteger(n) || batch.has(n) || typeof payload !== "string") throw Error("bad archived event");
        batch.set(n,payload);
      }
      if (batch.size !== a.event_count) throw Error("archive count mismatch");
      cachedSession = session;
      events = batch;
    }
    const json = events.get(seq);
    if (!json || Buffer.byteLength(json) !== length) throw Error("missing or mismatched archived event");
    return json;
  };
}
