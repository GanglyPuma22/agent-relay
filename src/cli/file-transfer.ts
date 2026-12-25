// Shared by `hub files` and the agent's automatic inbox delivery.
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import {
  FILE_INBOX_ID, FILE_INBOX_LIST_LIMIT, FILE_INBOX_NODE, FILE_INBOX_SHA256,
  formatBytes, readFileBody, validInboxFilename, type FileTransfer, type LibraryFile,
} from "../shared/file-inbox.ts";
import { inboxDestination, saveInboxFile, saveInboxStream, verifiedDestination } from "./file-inbox-local.ts";

export const FILES_ROOT = "/v1/files";

const ERRORS = new Map([
  ["file_inbox_disabled", "Hub file handoffs are disabled."],
  ["file_between_people", "That machine is someone else's. To offer them a file: hub files offer <person> --why \"...\" -- <path>"],
  ["file_route_denied", "Hub has no permitted file route for this request."],
  ["file_transfer_not_found", "The file transfer is unavailable or has expired."],
  ["file_inbox_full", "The Hub file inbox holds its maximum number of undelivered files."],
  ["file_inbox_busy", "The Hub file inbox is busy. Retry shortly."],
  ["file_too_large", "Shared library files are limited to 8 MiB."],
  ["file_length_required", "Hub needs the file's size up front. Update this Hub CLI."],
  ["recipient_storage_unknown", "Hub has no recent machine-status sample from the recipient, so it cannot tell whether the file fits. Check that its status reporter is running."],
  ["insufficient_storage", "The Hub server lacks room for this file above its free-space reserve."],
  ["storage_check_unavailable", "Hub cannot check storage and has paused uploads."],
  ["missing_scope", "This node's enrollment lacks the required file command scope."],
  ["file_already_received", "Hub recorded the receipt and cleared its copy of the file."],
  ["file_library_disabled", "The Hub shared file library is disabled."],
  ["file_library_denied", "This node is outside the Hub shared file library."],
  ["file_library_not_found", "The requested shared file is unavailable."],
  ["file_library_owner_only", "Only the uploader can remove this shared file."],
  ["file_library_full", "The Hub shared file library is at its storage limit."],
  ["file_library_busy", "The Hub shared file library is busy. Retry shortly."],
]);

/** `status` is the HTTP status (0 when Hub was unreachable); `code` is Hub's error code when it sent one. */
export class FileCommandError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
  }
}

export type HubRequest = (path: string, init?: RequestInit) => Promise<Response>;

/** A request ends after this long without a byte moving, however long the whole file takes. */
const STALL_MS = 60_000;
/** A delivery that would leave the recipient's disk with less than this is not started. */
const RECEIVE_FLOOR_BYTES = 1024 ** 3;

function watched(body: ReadableStream<Uint8Array>, moved: () => void): ReadableStream<Uint8Array> {
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) { moved(); out.enqueue(chunk); },
  }));
}

/** An authenticated request function for one Hub server and node token. */
export function hubRequest(serverUrl: string, token: string, stallMs = STALL_MS): HubRequest {
  const server = new URL(serverUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname);
  if (server.protocol !== "https:" && !(server.protocol === "http:" && loopback)) {
    throw new FileCommandError("File handoffs require the Hub HTTPS URL.");
  }
  return async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${token}`);
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(new DOMException("The transfer stalled.", "TimeoutError")), stallMs);
    timer.unref();
    const moved = () => { timer.refresh(); };
    const body = init?.body instanceof ReadableStream ? watched(init.body, moved) : init?.body;
    let response: Response;
    try {
      response = await fetch(new URL(path, server), {
        ...init, body, headers, redirect: "error", signal: stalled.signal,
      });
    } catch {
      throw new FileCommandError("Could not reach Hub for the file handoff.", 0);
    }
    moved();
    if (response.ok) return response.body ? new Response(watched(response.body, moved), response) : response;
    if (response.status === 401) throw new FileCommandError("Hub rejected this node's enrollment token.", 401);
    const problem = await response.json().catch(() => undefined) as { error?: string; detail?: string; node?: string; room_gib?: number } | undefined;
    throw new FileCommandError(describe(problem) ?? `Hub rejected the file request (HTTP ${response.status}).`, response.status, problem?.error);
  };
}

function describe(body: { error?: string; detail?: string; node?: string; room_gib?: number } | undefined): string | undefined {
  const node = typeof body?.node === "string" && FILE_INBOX_NODE.test(body.node) ? body.node : "the recipient";
  if (body?.error === "recipient_storage_full" && typeof body.room_gib === "number" && Number.isSafeInteger(body.room_gib) && body.room_gib >= 0) {
    const room = body.room_gib === 0 ? "under 1 GiB" : `about ${body.room_gib} GiB`;
    return `${node} has room for ${room} more inbox files (free space minus a reserve of 10 GiB or 10% of the disk, whichever is smaller, minus files still waiting for it). Free space there or wait for queued files to arrive.`;
  }
  if (body?.error === "recipient_storage_unknown") {
    return `Hub has no machine-status sample from ${node} in the last 2 minutes, so it cannot tell whether the file fits. Check that ${node}'s status reporter is running.`;
  }
  if (body?.error === "recipient_storage_disk_unknown") {
    return `Hub did not recognise ${node}'s inbox disk in its status sample (it looks for data, home, C: on Windows or / on Linux), so it cannot tell whether the file fits.`;
  }
  return ERRORS.get(body?.error ?? "") ?? (typeof body?.detail === "string" ? body.detail : undefined);
}

export function utcTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

export function validateTransfer(data: unknown): FileTransfer {
  const f = data as Partial<FileTransfer> | null;
  if (!f || typeof f.id !== "string" || !FILE_INBOX_ID.test(f.id) ||
      typeof f.sender !== "string" || !FILE_INBOX_NODE.test(f.sender) ||
      typeof f.recipient !== "string" || !FILE_INBOX_NODE.test(f.recipient) ||
      typeof f.filename !== "string" || !validInboxFilename(f.filename) ||
      typeof f.size !== "number" || !Number.isSafeInteger(f.size) || f.size < 0 ||
      typeof f.sha256 !== "string" || !FILE_INBOX_SHA256.test(f.sha256) ||
      !utcTimestamp(f.queued_at) || !utcTimestamp(f.expires_at) ||
      (f.received_at !== null && !utcTimestamp(f.received_at))) {
    throw new FileCommandError("Hub returned invalid file transfer metadata.");
  }
  return f as FileTransfer;
}

export async function listInbox(request: HubRequest): Promise<FileTransfer[]> {
  const { files } = await (await request(FILES_ROOT)).json() as { files?: unknown[] };
  if (!Array.isArray(files) || files.length > FILE_INBOX_LIST_LIMIT) throw new FileCommandError("Hub returned an invalid inbox list.");
  return files.map(validateTransfer);
}

/** Shared library download (buffered; the library is unchanged by inbox streaming). */
export async function download(request: HubRequest, path: string, destination: string, file: FileTransfer | LibraryFile): Promise<void> {
  const response = await request(path + "/content");
  const bytes = await readFileBody(response.body, file.size).catch(() => {
    throw new FileCommandError("Hub's file download failed or exceeded its expected size.");
  });
  saveInboxFile(destination, file, bytes);
}

/** Free bytes on the folder's disk, or undefined when it can't be read. */
function diskFree(dir: string): number | undefined {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return Number(bavail) * Number(bsize);
  } catch {
    return undefined;
  }
}

/** Throws when the file would fill this machine's disk. */
export function checkReceiveRoom(destination: string, file: { filename: string; size: number }, freeBytes = diskFree): void {
  const free = freeBytes(dirname(destination));
  if (free !== undefined && free - file.size < RECEIVE_FLOOR_BYTES) {
    throw new FileCommandError(`Not enough free disk space here for ${file.filename} (${formatBytes(file.size)}, with ${formatBytes(free)} free). It stays queued in Hub.`);
  }
}

/**
 * Fetch the transfer's metadata, verify an existing local copy or download and save it,
 * then post the receipt. No receipt is sent unless the saved bytes match the SHA-256.
 * `root` is the Hub data directory (default: dataDir()).
 */
export async function receiveTransfer(
  request: HubRequest, id: string, root?: string, freeBytes = diskFree,
): Promise<{ file: FileTransfer; destination: string }> {
  const path = `${FILES_ROOT}/${id}`;
  const file = validateTransfer(await (await request(path)).json());
  if (file.id !== id) throw new FileCommandError("Hub returned a different transfer ID.");
  const destination = inboxDestination(file, root);
  if (!verifiedDestination(destination, file)) {
    if (file.received_at !== null) throw new FileCommandError("Hub cleared this file after receipt. The verified local copy is missing.");
    // Hub checked the room when the file was sent. By now the disk may be fuller, or hold Hub's own
    // copy too (the server's machine), so look again before writing.
    checkReceiveRoom(destination, file, freeBytes);
    // Streams to a private temp file while hashing; a mismatch throws before any receipt.
    const response = await request(path + "/content");
    await saveInboxStream(destination, file, response.body);
  }
  if (file.received_at !== null) return { file, destination };
  try {
    const response = await request(`${path}/receipt`, {
      method: "POST", headers: { "x-hub-file-sha256": file.sha256 },
    });
    const receipt = validateTransfer(await response.json());
    if (receipt.id !== id || receipt.sender !== file.sender || receipt.recipient !== file.recipient ||
        receipt.sha256 !== file.sha256 || receipt.received_at === null) throw new Error();
    return { file: receipt, destination };
  } catch {
    throw new FileCommandError(`File verified and saved. Hub's receipt was unconfirmed. Retry hub files receive ${id}.`);
  }
}
