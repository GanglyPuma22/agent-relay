import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import {
  FILE_INBOX_NO_EXPIRY, FILE_INBOX_RECHECK_BYTES, FILE_INBOX_SAMPLE_MAX_AGE_MS, diskAllowance, inboxDisks, type DiskReading, FILE_INBOX_LIST_LIMIT, FILE_INBOX_MAX_CONCURRENT_UPLOADS,
  FILE_INBOX_MAX_QUEUED_ROWS, FILE_INBOX_NODE, FILE_INBOX_SHA256, FILE_INBOX_TTL_MS, decodeFilename,
  type FileTransfer,
} from "../shared/file-inbox.ts";
import { INGEST_STORAGE_RETRY_SECONDS } from "../shared/limits.ts";
import { existsSync } from "node:fs";
import { authenticate } from "./auth.ts";
import {
  discardTemp, payloadPath, publishPayload, removePayload, spoolBody, type SpooledPayload,
} from "./file-inbox-store.ts";
import type { IngestStorageProblem } from "./ingest.ts";
import { jsonResponse } from "./respond.ts";
import { samePerson } from "./team.ts";

const FILE_METADATA = "id, sender, recipient, filename, size, sha256, queued_at, expires_at, received_at";

function reply(status: number, data: unknown): Response {
  const response = jsonResponse(status, data);
  response.headers.set("cache-control", "no-store");
  return response;
}

function problem(status: number, error: string): Response {
  return reply(status, { error });
}

function storageFailure(status: 503 | 507, error: string): Response {
  const response = problem(status, error);
  response.headers.set("retry-after", String(INGEST_STORAGE_RETRY_SECONDS));
  return response;
}

/** Drops receipt metadata 24 h after receipt. Undelivered files never expire and are never pruned. */
export function pruneExpiredFiles(db: Database, now: number, payloadDir?: string): void {
  const gone = db.query("DELETE FROM file_inbox WHERE received_at IS NOT NULL AND expires_at <= ? RETURNING id")
    .all(now) as { id: string }[];
  // Payloads go at receipt; this only catches one left by a crash between the receipt and its delete.
  for (const { id } of gone) {
    removePayload(payloadDir, id); // a failure is retried by the periodic sweep
  }
}

/** Queued rows are stored with a NULL expiry; clients get a numeric one. */
function wire(file: Omit<FileTransfer, "expires_at"> & { expires_at: number | null }): FileTransfer {
  return { ...file, expires_at: file.expires_at ?? FILE_INBOX_NO_EXPIRY };
}

interface FileInboxOptions {
  db: Database;
  config: HubConfig;
  now: () => number;
  checkIngestStorage?: () => IngestStorageProblem | undefined;
  /** Where undelivered payload files live (<data dir>/file-inbox). Uploads are refused without it. */
  payloadDir?: string;
  /** The recipient's latest machine-status sample if fresh enough for admission (default: none, so uploads are refused). */
  recipientSample?: (node: string) => { os: string; disks: DiskReading[] } | "missing" | "stale";
  /** Bytes the server's data volume can still take above its reserve; undefined when unknown. */
  serverRoom?: () => number | undefined;
}

/** What one recipient can still take: its inbox disk allowance minus undelivered and in-flight bytes. */
export interface RecipientRoom { room: number; disk: string }

class StorageAbort extends Error {
  constructor(readonly status: 503 | 507, readonly code: string) {
    super(code);
  }
}

export class FileInbox {
  private uploads = 0;
  /** Declared bytes of uploads admitted but not yet committed, per recipient and in total. */
  private reserved = new Map<string, number>();
  /** Uploads in progress: what they declared and how much is already on the server's disk. */
  private inflight = new Set<{ declared: number; written: number }>();

  constructor(private readonly options: FileInboxOptions) {}

  private get db(): Database {
    return this.options.db;
  }

  private peerCan(node: string, scope: "dispatch" | "claim"): boolean {
    const row = this.db.query(`SELECT scopes FROM nodes
      WHERE name = ? AND enrolled_at IS NOT NULL AND revoked_at IS NULL AND token_hash IS NOT NULL`)
      .get(node) as { scopes: string } | null;
    return row?.scopes.split(",").some((entry) => entry.trim() === scope) ?? false;
  }

  private allowed(sender: string, recipient: string): boolean {
    return samePerson(this.options.config, sender, recipient) && !!this.options.config.file_inbox?.allow.some(({ from, to }) => from === sender && to === recipient) &&
      this.peerCan(sender, "dispatch") && this.peerCan(recipient, "claim");
  }

  private checkStorage(): Response | undefined {
    if (!this.options.checkIngestStorage) return storageFailure(503, "storage_check_unavailable");
    const blocked = this.options.checkIngestStorage();
    if (blocked) return storageFailure(blocked.status, blocked.error);
  }

  private async send(req: Request, ip: string, sender: string): Promise<Response> {
    const recipient = req.headers.get("x-hub-file-recipient") ?? "";
    if (!FILE_INBOX_NODE.test(recipient)) return problem(400, "invalid_recipient");
    if (!samePerson(this.options.config, sender, recipient)) return problem(403, "file_between_people");
    if (!this.allowed(sender, recipient)) return problem(403, "file_route_denied");
    const filename = decodeFilename(req.headers.get("x-hub-file-name"));
    if (!filename) return problem(400, "invalid_filename");
    if (req.headers.get("content-type") !== "application/octet-stream" || req.headers.has("content-encoding")) {
      return problem(415, "expected_unencoded_file_bytes");
    }
    // No per-file cap: the size must be declared so it can be checked against both machines' room
    // before any byte is stored, and the body is held to exactly that size while it streams.
    const length = req.headers.get("content-length");
    if (length === null) return problem(411, "file_length_required");
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) return problem(400, "invalid_file_length");
    const declared = Number(length);
    const blocked = this.checkStorage();
    if (blocked) return blocked;
    if (this.uploads >= FILE_INBOX_MAX_CONCURRENT_UPLOADS) return problem(429, "file_inbox_busy");
    const dir = this.options.payloadDir;
    if (!dir) return storageFailure(503, "storage_check_unavailable");

    // Check and reserve with no await in between, so concurrent uploads cannot both pass.
    const ticket = this.reserve(recipient, declared);
    if (ticket instanceof Response) return ticket;
    let spooled: SpooledPayload;
    this.uploads++;
    try {
      // Bytes stream to a private temp file while hashing; nothing holds the whole file in memory.
      // The server's reserve is re-checked every FILE_INBOX_RECHECK_BYTES while it streams.
      let checkedAt = 0;
      try {
        spooled = await spoolBody(dir, req.body, declared, (written) => {
          ticket.written = written;
          if (written - checkedAt < FILE_INBOX_RECHECK_BYTES || written >= declared) return;
          checkedAt = written;
          const problem = this.options.checkIngestStorage?.();
          if (problem) throw new StorageAbort(problem.status, problem.error);
          if (this.options.serverRoom?.() === 0) throw new StorageAbort(507, "insufficient_storage");
        });
      } catch (error) {
        if (error instanceof StorageAbort) return storageFailure(error.status, error.code);
        if ((error as NodeJS.ErrnoException).code === "ENOSPC") return storageFailure(507, "insufficient_storage");
        return problem(400, "incomplete_file_body");
      } finally {
        this.uploads--;
      }
      try {
        return await this.admit(req, ip, sender, recipient, filename, declared, spooled, dir);
      } finally {
        discardTemp(spooled.temp);
      }
    } finally {
      this.release(recipient, ticket);
    }
  }

  /** The recipient's room for new inbox files, or why it is unknown. */
  recipientRoom(recipient: string): RecipientRoom | "missing" | "stale" | "no_disk" {
    const sample = this.options.recipientSample?.(recipient) ?? "missing";
    if (sample === "missing" || sample === "stale") return sample;
    const disks = inboxDisks(sample.os, sample.disks);
    if (!disks.length) return "no_disk";
    const disk = disks.reduce((a, b) => (diskAllowance(b) < diskAllowance(a) ? b : a));
    const used = this.queuedCounts(recipient).mine + (this.reserved.get(recipient) ?? 0);
    return { room: Math.max(0, diskAllowance(disk) - used), disk: disk.name };
  }

  private reserve(recipient: string, size: number): Response | { declared: number; written: number } {
    const room = this.recipientRoom(recipient);
    if (room === "no_disk") {
      return reply(503, {
        error: "recipient_storage_disk_unknown", node: recipient,
        message: `${recipient}'s status sample has no disk Hub recognises as its inbox disk (data, home, C: on Windows, / on Linux), so it cannot tell whether the file fits there.`,
      });
    }
    if (room === "missing" || room === "stale") {
      return reply(503, {
        error: "recipient_storage_unknown", node: recipient,
        message: `Hub has no machine-status sample from ${recipient} in the last ${FILE_INBOX_SAMPLE_MAX_AGE_MS / 60_000} minutes, so it cannot tell whether the file fits there.`,
      });
    }
    if (size > room.room) {
      // Coarse on purpose: senders learn roughly how much fits, not the recipient's exact free space.
      return reply(507, { error: "recipient_storage_full", node: recipient, room_gib: Math.floor(room.room / 1024 ** 3) });
    }
    const server = this.options.serverRoom?.();
    if (server === undefined) return storageFailure(503, "storage_check_unavailable");
    // Bytes already in temp files show up in the live free space; count only what is still to come.
    let unwritten = 0;
    for (const upload of this.inflight) unwritten += upload.declared - upload.written;
    if (unwritten + size > server) return storageFailure(507, "insufficient_storage");
    if (this.queuedCounts(recipient).rows >= FILE_INBOX_MAX_QUEUED_ROWS) return problem(429, "file_inbox_full");
    this.reserved.set(recipient, (this.reserved.get(recipient) ?? 0) + size);
    const ticket = { declared: size, written: 0 };
    this.inflight.add(ticket);
    return ticket;
  }

  private release(recipient: string, ticket: { declared: number; written: number }): void {
    const left = (this.reserved.get(recipient) ?? 0) - ticket.declared;
    if (left > 0) this.reserved.set(recipient, left);
    else this.reserved.delete(recipient);
    this.inflight.delete(ticket);
  }

  private async admit(
    req: Request, ip: string, sender: string, recipient: string, filename: string,
    declared: number, spooled: SpooledPayload, dir: string,
  ): Promise<Response> {
    if (spooled.size !== declared) return problem(400, "incomplete_file_body");

    // A transfer can span a revocation or run into the disk reserve while bytes are arriving.
    const auth = authenticate(this.db, req, ip, "dispatch");
    if (!auth.ok) return auth.response;
    if (auth.node.name !== sender || !this.allowed(sender, recipient)) return problem(403, "file_route_denied");
    const stillBlocked = this.checkStorage();
    if (stillBlocked) return stillBlocked;
    const now = this.options.now();
    const file: FileTransfer = {
      id: `f${crypto.randomUUID().replaceAll("-", "")}`,
      sender, recipient, filename, size: spooled.size, sha256: spooled.sha256,
      queued_at: now, expires_at: FILE_INBOX_NO_EXPIRY, received_at: null,
    };
    try {
      const accepted = this.db.transaction(() => {
        pruneExpiredFiles(this.db, now);
        // Bytes were reserved up front against both machines' room; only the row net is rechecked.
        if (this.queuedCounts(recipient).rows >= FILE_INBOX_MAX_QUEUED_ROWS) return false;
        // The file is in place (and durable) before the row commits; a crash in between leaves an
        // orphan the startup sweep removes.
        publishPayload(dir, spooled.temp, file.id);
        this.db.query(`INSERT INTO file_inbox (${FILE_METADATA}) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`)
          .run(file.id, sender, recipient, filename, file.size, file.sha256, file.queued_at);
        return true;
      }).immediate();
      return accepted ? reply(201, file) : problem(429, "file_inbox_full");
    } catch (error) {
      removePayload(dir, file.id);
      if ((error as { code?: string }).code === "SQLITE_FULL") return storageFailure(507, "insufficient_storage");
      throw error;
    }
  }

  /**
   * Undelivered files that can currently be delivered. Receipt metadata never counts, and neither do
   * files whose route left file_inbox.allow or whose recipient is revoked or unenrolled: those stay
   * stored (the sender can cancel them, or the route can come back) but never block new uploads.
   */
  private queuedCounts(recipient: string): { rows: number; bytes: number; mine: number } {
    const groups = this.db.query(`SELECT sender, recipient, count(*) AS rows, sum(size) AS bytes
      FROM file_inbox WHERE received_at IS NULL GROUP BY sender, recipient`)
      .all() as { sender: string; recipient: string; rows: number; bytes: number }[];
    const counts = { rows: 0, bytes: 0, mine: 0 };
    for (const g of groups) {
      if (!this.allowed(g.sender, g.recipient)) continue;
      counts.rows += g.rows;
      counts.bytes += g.bytes;
      if (g.recipient === recipient) counts.mine += g.bytes;
    }
    return counts;
  }

  async handle(req: Request, ip: string, id?: string, action?: string): Promise<{ response: Response; node?: string }> {
    const sending = req.method === "POST" && !id;
    const senderSide = sending || action === "status" || action === "cancel" || action === "outbox";
    const auth = authenticate(this.db, req, ip, senderSide ? "dispatch" : "claim");
    if (!auth.ok) return { response: auth.response };
    const node = auth.node.name;
    if (!this.options.config.file_inbox?.allow.length) return { node, response: problem(403, "file_inbox_disabled") };
    const response = sending ? await this.send(req, ip, node) : this.read(req, node, id, action);
    return { node, response };
  }

  private read(req: Request, node: string, id?: string, action?: string): Response {
    const now = this.options.now();
    if (action === "outbox") {
      const files = this.db.query(`SELECT ${FILE_METADATA} FROM file_inbox
        WHERE sender = ? AND received_at IS NULL ORDER BY queued_at, id LIMIT ?`).all(node, FILE_INBOX_LIST_LIMIT) as FileTransfer[];
      return reply(200, { files: files.map((file) => ({ ...wire(file), deliverable: this.allowed(file.sender, file.recipient) })) });
    }
    if (action === "cancel") {
      // Only the original sender, and only while undelivered. No route check: a sender can always clear its own queue.
      const row = this.db.query("SELECT received_at FROM file_inbox WHERE id = ? AND sender = ?")
        .get(id!, node) as { received_at: number | null } | null;
      if (!row) return problem(404, "file_transfer_not_found");
      if (row.received_at !== null) return problem(409, "file_already_received");
      const { changes } = this.db.query("DELETE FROM file_inbox WHERE id = ? AND sender = ? AND received_at IS NULL").run(id!, node);
      // A receipt can land between the read above and this delete.
      if (changes === 0) return problem(409, "file_already_received");
      removePayload(this.options.payloadDir, id!); // a failure is retried by the periodic sweep
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }
    if (!id) {
      const canReceive = this.options.config.file_inbox?.allow.some(({ to }) => to === node);
      if (!canReceive) return problem(403, "file_route_denied");
      const files = this.db.query(`SELECT ${FILE_METADATA} FROM file_inbox
        WHERE recipient = ? AND (expires_at IS NULL OR expires_at > ?)
        ORDER BY received_at IS NOT NULL, queued_at, id LIMIT ?`).all(node, now, FILE_INBOX_LIST_LIMIT) as FileTransfer[];
      return reply(200, { files: files.filter((file) => this.allowed(file.sender, node)).map(wire) });
    }

    const participant = action === "status" ? "sender" : "recipient";
    const file = this.db.query(`SELECT ${FILE_METADATA} FROM file_inbox
      WHERE id = ? AND ${participant} = ? AND (expires_at IS NULL OR expires_at > ?)`).get(id, node, now) as FileTransfer | null;
    if (!file || !this.allowed(file.sender, file.recipient)) return problem(404, "file_transfer_not_found");
    if (action === "receipt") {
      if (req.headers.get("x-hub-file-sha256") !== file.sha256 || !FILE_INBOX_SHA256.test(file.sha256)) {
        return problem(409, "file_digest_mismatch");
      }
      if (file.received_at === null) {
        const updated = this.db.query(`UPDATE file_inbox SET received_at = ?, expires_at = ?
          WHERE id = ? AND received_at IS NULL RETURNING received_at, expires_at`)
          .get(now, now + FILE_INBOX_TTL_MS, id) as { received_at: number; expires_at: number } | null;
        const receipt = updated ?? this.db.query("SELECT received_at, expires_at FROM file_inbox WHERE id = ?")
          .get(id) as { received_at: number; expires_at: number } | null;
        if (!receipt) return problem(404, "file_transfer_not_found");
        // After the commit: a crash before this unlink leaves a file the startup sweep removes.
        removePayload(this.options.payloadDir, id); // a failure is retried by the periodic sweep
        file.received_at = receipt.received_at;
        file.expires_at = receipt.expires_at;
      }
      return reply(200, wire(file));
    }
    if (action === "content") {
      if (file.received_at !== null) return problem(409, "file_already_received");
      const dir = this.options.payloadDir;
      const path = dir ? payloadPath(dir, id) : undefined;
      if (!path || !existsSync(path)) return problem(404, "file_transfer_not_found");
      return new Response(Bun.file(path).stream(), { headers: {
        "cache-control": "no-store",
        "content-type": "application/octet-stream",
        "content-length": String(file.size),
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
      } });
    }
    return reply(200, wire(file));
  }
}
