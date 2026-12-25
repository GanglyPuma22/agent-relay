// Delivers queued file-inbox handoffs to this node on their own, like email.
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { LocalFileError } from "../cli/file-inbox-local.ts";
import { FILE_INBOX_ID } from "../shared/file-inbox.ts";
import { FileCommandError, hubRequest, listInbox, receiveTransfer, type HubRequest } from "../cli/file-transfer.ts";

export const INBOX_INTERVAL_MS = 30_000;
/** How long to wait when Hub says the inbox is off or this node may not receive. */
export const INBOX_DISABLED_BACKOFF_MS = 10 * 60_000;
const INBOX_MAX_BACKOFF_MS = 5 * 60_000;
/** Per-file retry after a failed download/verification: starts here, doubles, capped. */
const FILE_RETRY_MS = 60_000;
const FILE_RETRY_MAX_MS = 30 * 60_000;
export const INBOX_FILES_PER_TICK = 4;

export type InboxLogger = (level: "info" | "error", msg: string) => void;

export interface InboxReceiverOptions {
  serverUrl: string;
  token: string;
  dataDir: string;
  log: InboxLogger;
  now?: () => number;
  /** Test hook. */
  request?: HubRequest;
  intervalMs?: number;
  disabledBackoffMs?: number;
}

/** `HUB_INBOX_AUTO_RECEIVE=0` (or false/off/no) turns automatic delivery off. On by default. */
export function inboxAutoReceiveEnabled(value = process.env.HUB_INBOX_AUTO_RECEIVE): boolean {
  return !["0", "false", "off", "no"].includes((value ?? "").trim().toLowerCase());
}

export interface InboxReceiver {
  /** One bounded pass; concurrent calls share the pass in flight. Never throws. Resolves to the delay before the next pass. */
  tick(): Promise<number>;
}

export function createInboxReceiver(options: InboxReceiverOptions): InboxReceiver {
  const now = options.now ?? Date.now;
  const interval = options.intervalMs ?? INBOX_INTERVAL_MS;
  const disabledBackoff = options.disabledBackoffMs ?? INBOX_DISABLED_BACKOFF_MS;
  let request = options.request;
  let running: Promise<number> | undefined;
  let failures = 0;
  let disabled = false;
  const retries = new Map<string, { at: number; wait: number }>();

  async function pass(): Promise<number> {
    try {
      request ??= hubRequest(options.serverUrl, options.token);
      const queued = (await listInbox(request)).filter((f) => f.received_at === null);
      if (disabled) options.log("info", "inbox: Hub file inbox is available again; receiving automatically");
      disabled = false;
      failures = 0;
      const live = new Set(queued.map((f) => f.id));
      for (const id of retries.keys()) if (!live.has(id)) retries.delete(id);
      const due = queued.filter((f) => (retries.get(f.id)?.at ?? 0) <= now());
      for (const file of due.slice(0, INBOX_FILES_PER_TICK)) {
        try {
          const { destination } = await receiveTransfer(request, file.id, options.dataDir);
          retries.delete(file.id);
          options.log("info", `inbox: received ${file.filename} from ${file.sender} -> ${destination}`);
        } catch (err) {
          // Unreachable, or this node lost access: pause the whole pass, not just this file.
          if (err instanceof FileCommandError && (err.status === 0 || err.status === 401 || err.status === 403)) throw err;
          const wait = Math.min((retries.get(file.id)?.wait ?? FILE_RETRY_MS / 2) * 2, FILE_RETRY_MAX_MS);
          retries.set(file.id, { at: now() + wait, wait });
          options.log("error", `inbox: ${file.id} (${file.filename} from ${file.sender}) not received, retrying in ${Math.round(wait / 1000)} s: ${(err as Error).message}`);
        }
      }
      return due.length > INBOX_FILES_PER_TICK ? Math.min(1_000, interval) : interval;
    } catch (err) {
      const status = err instanceof FileCommandError ? err.status : undefined;
      if (status === 403 || status === 401) {
        if (!disabled) {
          options.log("info", `inbox: automatic receive paused (${(err as Error).message}); checking again every ${Math.round(disabledBackoff / 60_000)} min`);
        }
        disabled = true;
        return disabledBackoff;
      }
      failures++;
      const wait = Math.min(interval * 2 ** (failures - 1), Math.max(interval, INBOX_MAX_BACKOFF_MS));
      const message = err instanceof FileCommandError || err instanceof LocalFileError ? err.message : `unexpected error: ${(err as Error)?.message}`;
      options.log("error", `inbox: check failed, retrying in ${Math.round(wait / 1000)} s: ${message}`);
      return wait;
    }
  }

  return {
    tick() {
      running ??= pass().finally(() => { running = undefined; });
      return running;
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
  });
}

export const STALE_PARTIAL_MS = 60 * 60_000;

/**
 * Removes `.partial-*` temp files older than `maxAgeMs` from <dataDir>/inbox/<id>/ (left by a download
 * interrupted by a crash or shutdown). Only real directories and regular files are touched. Never throws.
 */
export function sweepStalePartials(dataDir: string, now = Date.now(), maxAgeMs = STALE_PARTIAL_MS): number {
  const inbox = join(dataDir, "inbox");
  let removed = 0;
  let ids: string[];
  try {
    if (!lstatSync(inbox).isDirectory()) return 0;
    ids = readdirSync(inbox);
  } catch {
    return 0;
  }
  for (const id of ids) {
    if (!FILE_INBOX_ID.test(id)) continue;
    const dir = join(inbox, id);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(".partial-")) continue;
        const path = join(dir, name);
        const stat = lstatSync(path);
        if (stat.isFile() && now - stat.mtimeMs >= maxAgeMs) {
          unlinkSync(path);
          removed++;
        }
      }
    } catch { /* tried again next start */ }
  }
  return removed;
}

/** Runs passes one after another until `signal` aborts. */
export async function runInboxLoop(options: InboxReceiverOptions & { signal: AbortSignal }): Promise<void> {
  const removed = sweepStalePartials(options.dataDir, (options.now ?? Date.now)());
  if (removed) options.log("info", `inbox: removed ${removed} interrupted download file(s)`);
  const receiver = createInboxReceiver(options);
  while (!options.signal.aborted) {
    const wait = await receiver.tick();
    await sleep(wait, options.signal);
  }
}
