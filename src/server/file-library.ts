import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import {
  FILE_INBOX_MAX_FILE_BYTES, FILE_INBOX_MAX_ROWS, FILE_INBOX_MAX_TOTAL_BYTES,
  FileBodyTooLarge, decodeFilename, readFileBody, type LibraryFile,
} from "../shared/file-inbox.ts";
import { INGEST_STORAGE_RETRY_SECONDS } from "../shared/limits.ts";
import { authenticate, sha256hex, type NodeRow } from "./auth.ts";
import type { IngestStorageProblem } from "./ingest.ts";
import { jsonResponse } from "./respond.ts";
import { samePerson } from "./team.ts";

const METADATA = "id, owner, filename, size, sha256, created_at";
const MAX_CONCURRENT_UPLOADS = 2;

function problem(status: number, error: string): Response {
  return jsonResponse(status, { error });
}

function storageFailure(status: 503 | 507, error: string): Response {
  const response = problem(status, error);
  response.headers.set("retry-after", String(INGEST_STORAGE_RETRY_SECONDS));
  return response;
}

interface Options {
  db: Database;
  config: HubConfig;
  now: () => number;
  checkIngestStorage?: () => IngestStorageProblem | undefined;
}

export class FileLibrary {
  private readonly members: Set<string>;
  private uploads = 0;

  constructor(private readonly options: Options) {
    this.members = new Set(options.config.file_library?.members);
  }

  private get db(): Database {
    return this.options.db;
  }

  private currentOwner(owner: string): string | undefined {
    if (!this.members.has(owner)) return;
    const node = this.db.query("SELECT token_hash, scopes FROM nodes WHERE name = ? AND enrolled_at IS NOT NULL AND revoked_at IS NULL")
      .get(owner) as Pick<NodeRow, "token_hash" | "scopes"> | null;
    if (node?.token_hash && node.scopes.split(",").some((scope) => scope.trim() === "ingest")) return node.token_hash;
  }

  private checkStorage(): Response | undefined {
    if (!this.options.checkIngestStorage) return storageFailure(503, "storage_check_unavailable");
    const blocked = this.options.checkIngestStorage();
    if (blocked) return storageFailure(blocked.status, blocked.error);
  }

  private async put(req: Request, ip: string, node: NodeRow): Promise<Response> {
    const filename = decodeFilename(req.headers.get("x-hub-file-name"));
    if (!filename) return problem(400, "invalid_filename");
    if (req.headers.get("content-type") !== "application/octet-stream" || req.headers.has("content-encoding")) {
      return problem(415, "expected_unencoded_file_bytes");
    }
    const length = req.headers.get("content-length");
    if (length !== null && !/^\d+$/.test(length)) return problem(400, "invalid_file_length");
    const declared = length === null ? undefined : Number(length);
    if (declared !== undefined && declared > FILE_INBOX_MAX_FILE_BYTES) return problem(413, "file_too_large");
    const blocked = this.checkStorage();
    if (blocked) return blocked;
    if (this.uploads >= MAX_CONCURRENT_UPLOADS) return problem(429, "file_library_busy");

    let bytes: Uint8Array<ArrayBuffer>;
    this.uploads++;
    try {
      bytes = await readFileBody(req.body, declared ?? FILE_INBOX_MAX_FILE_BYTES);
    } catch (error) {
      if (error instanceof FileBodyTooLarge && (declared ?? FILE_INBOX_MAX_FILE_BYTES) === FILE_INBOX_MAX_FILE_BYTES) {
        return problem(413, "file_too_large");
      }
      return problem(400, "incomplete_file_body");
    } finally {
      this.uploads--;
    }
    if (declared !== undefined && bytes.byteLength !== declared) return problem(400, "incomplete_file_body");

    // Reject an upload if its credentials or disk reserve changed while reading the body.
    const auth = authenticate(this.db, req, ip, "ingest");
    if (!auth.ok) return auth.response;
    if (auth.node.name !== node.name || auth.node.token_hash !== node.token_hash ||
        this.currentOwner(node.name) !== node.token_hash) return problem(403, "file_library_denied");
    const stillBlocked = this.checkStorage();
    if (stillBlocked) return stillBlocked;

    const file: LibraryFile = {
      id: "l" + crypto.randomUUID().replaceAll("-", ""),
      owner: node.name, filename, size: bytes.byteLength, sha256: sha256hex(bytes), created_at: this.options.now(),
    };
    try {
      const accepted = this.db.transaction(() => {
        const counts = this.db.query("SELECT count(*) AS rows, coalesce(sum(size), 0) AS bytes FROM file_library")
          .get() as { rows: number; bytes: number };
        if (counts.rows >= FILE_INBOX_MAX_ROWS || counts.bytes + file.size > FILE_INBOX_MAX_TOTAL_BYTES) return false;
        this.db.query("INSERT INTO file_library (id, owner, filename, size, sha256, created_at, owner_token_hash, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(file.id, file.owner, file.filename, file.size, file.sha256, file.created_at, node.token_hash, bytes);
        return true;
      }).immediate();
      return accepted ? jsonResponse(201, file) : problem(429, "file_library_full");
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_FULL") return storageFailure(507, "insufficient_storage");
      throw error;
    }
  }

  async handle(req: Request, ip: string, id?: string, content = false): Promise<{ response: Response; node?: string }> {
    const auth = authenticate(this.db, req, ip, "ingest");
    if (!auth.ok) return { response: auth.response };
    const node = auth.node.name;
    if (!this.members.size) return { node, response: problem(403, "file_library_disabled") };
    if (this.currentOwner(node) !== auth.node.token_hash) return { node, response: problem(403, "file_library_denied") };
    const response = req.method === "POST" ? await this.put(req, ip, auth.node) : this.read(req, auth.node, id, content);
    return { node, response };
  }

  private read(req: Request, node: NodeRow, id?: string, content = false): Response {
    const visible = (file: LibraryFile & { owner_token_hash: string }): boolean =>
      samePerson(this.options.config, file.owner, node.name) && this.currentOwner(file.owner) === file.owner_token_hash;
    if (!id) {
      const rows = this.db.query("SELECT " + METADATA + ", owner_token_hash FROM file_library ORDER BY created_at, id")
        .all() as (LibraryFile & { owner_token_hash: string })[];
      return jsonResponse(200, { files: rows.filter(visible).map(({ owner_token_hash, ...file }) => file) });
    }

    const row = this.db.query("SELECT " + METADATA + ", owner_token_hash FROM file_library WHERE id = ?")
      .get(id) as (LibraryFile & { owner_token_hash: string }) | null;
    if (!row || !visible(row)) return problem(404, "file_library_not_found");
    const { owner_token_hash, ...file } = row;
    if (req.method === "DELETE") {
      if (file.owner !== node.name || owner_token_hash !== node.token_hash) return problem(403, "file_library_owner_only");
      const deleted = this.db.query("DELETE FROM file_library WHERE id = ? AND owner_token_hash = ?").run(id, owner_token_hash);
      return deleted.changes ? new Response(null, { status: 204 }) : problem(404, "file_library_not_found");
    }
    if (!content) return jsonResponse(200, file);
    const data = this.db.query("SELECT payload FROM file_library WHERE id = ? AND owner_token_hash = ?")
      .get(id, owner_token_hash) as { payload: Uint8Array<ArrayBuffer> } | null;
    if (!data) return problem(404, "file_library_not_found");
    return new Response(data.payload, { headers: {
      "content-type": "application/octet-stream",
      "content-length": String(file.size),
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
    } });
  }
}
