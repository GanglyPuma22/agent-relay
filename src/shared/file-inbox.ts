/** Shared file library per-file cap. The inbox has no per-file cap. */
export const FILE_INBOX_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Shared file library byte cap. */
export const FILE_INBOX_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** A recipient keeps min(10 GiB, 10% of its inbox disk) free after its undelivered files land. */
export const FILE_INBOX_RECIPIENT_RESERVE_BYTES = 10 * 1024 ** 3;
export const FILE_INBOX_RECIPIENT_RESERVE_FRACTION = 0.1;
/** Machine-status samples arrive every few seconds; admission accepts one this recent. */
export const FILE_INBOX_SAMPLE_MAX_AGE_MS = 2 * 60_000;
/**
 * `expires_at` sent for queued files, which never expire. Older CLIs and agents require a number;
 * this is the largest timestamp they accept (year 275760).
 */
export const FILE_INBOX_NO_EXPIRY = 8.64e15;
/** Shared file library row cap. */
export const FILE_INBOX_MAX_ROWS = 128;
/** Safety net on unreceived inbox rows; bytes and free space are the real limits. */
export const FILE_INBOX_MAX_QUEUED_ROWS = 10_000;
/** Most rows one inbox listing returns (queued files first). */
export const FILE_INBOX_LIST_LIMIT = 500;
/** Uploads read into memory at once. */
export const FILE_INBOX_MAX_CONCURRENT_UPLOADS = 8;
/** Receipts stay readable (hub files status) this long after received_at, then are pruned. */
export const FILE_INBOX_TTL_MS = 24 * 60 * 60 * 1000;
export const FILE_INBOX_NODE = /^[a-z][a-z0-9-]{1,30}$/;
export const FILE_INBOX_ID = /^f[0-9a-f]{32}$/;
export const FILE_INBOX_SHA256 = /^[0-9a-f]{64}$/;

export interface FileTransfer {
  id: string;
  sender: string;
  recipient: string;
  filename: string;
  size: number;
  sha256: string;
  queued_at: number;
  /** FILE_INBOX_NO_EXPIRY while queued (stored as NULL); received_at + 24 h once received. */
  expires_at: number;
  received_at: number | null;
}

export const FILE_LIBRARY_ID = /^l[0-9a-f]{32}$/;

export interface LibraryFile {
  id: string;
  owner: string;
  filename: string;
  size: number;
  sha256: string;
  created_at: number;
}

const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i;
const CREDENTIAL_NAME = /^(?:\.env(?:\.|$)|\.npmrc$|\.pypirc$|\.netrc$|_netrc$|auth(?:-profiles)?\.json$|node\.json$|(?:\.?credentials?|secrets?|service[-_]account)(?:[._-]|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$))|\.(?:pem|key|p12|pfx|ppk|keystore)$/i;

export function credentialFilename(name: string): boolean {
  return CREDENTIAL_NAME.test(name);
}

/** A portable, visible basename with no control characters, aliases or credential names. */
export function validInboxFilename(name: string): boolean {
  return name.length > 0 && Buffer.byteLength(name) <= 160 && name === name.trim() &&
    name === name.normalize("NFC") && !name.startsWith(".") && !name.endsWith(".") &&
    !/[<>:"/\\|?*\p{C}\p{Zl}\p{Zp}]/u.test(name) &&
    !DEVICE_NAME.test(name.split(".")[0]!.trimEnd()) && !credentialFilename(name);
}

export function decodeFilename(raw: string | null): string | undefined {
  if (!raw || raw.length > 480) return;
  try {
    const name = decodeURIComponent(raw);
    if (validInboxFilename(name)) return name;
  } catch {
    // A malformed escape is an invalid filename.
  }
}

export class FileBodyTooLarge extends Error {}

/** Bound the bytes consumed even when Content-Length is absent. */
export async function readFileBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(limit);
  if (!body) return bytes.subarray(0, 0);
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return bytes.subarray(0, size);
      if (size + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        throw new FileBodyTooLarge();
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export interface DiskReading { name: string; total: number; free: number }

/**
 * The disk a recipient's inbox lands on, from its machine-status sample. A disk the sampler names
 * "data" or "home" wins. Otherwise Windows uses C:, and Linux/macOS use the root disk ("/", or
 * "/ (WSL)"). On WSL the virtual disk lives on Windows C:, so when "C: (Windows)" is also reported
 * the smaller allowance of the two counts.
 */
export function inboxDisks(os: string, disks: DiskReading[]): DiskReading[] {
  const named = disks.filter((d) => /^(data|home|\/home)$/i.test(d.name.trim()));
  if (named.length) return named.slice(0, 1);
  // Samplers name C: as "C:", "C:\\" or "C: (Windows)"; match the drive letter, not the exact label.
  const systemDrive = disks.filter((d) => /^c:/i.test(d.name.trim()));
  if (os === "windows") return systemDrive.slice(0, 1);
  const root = disks.filter((d) => d.name === "/" || d.name === "/ (WSL)").slice(0, 1);
  if (root[0]?.name === "/ (WSL)") return [...root, ...systemDrive].slice(0, 2);
  return root;
}

/**
 * Bytes a disk can take for the inbox: free minus min(10 GiB, 10% of total), never negative.
 * Disks of 100 GiB and up keep 10 GiB; smaller ones keep a tenth.
 */
export function diskAllowance(disk: DiskReading): number {
  const reserve = Math.min(FILE_INBOX_RECIPIENT_RESERVE_BYTES, Math.ceil(disk.total * FILE_INBOX_RECIPIENT_RESERVE_FRACTION));
  return Math.max(0, disk.free - reserve);
}

/** Spool bytes between server free-space re-checks during one upload. */
export const FILE_INBOX_RECHECK_BYTES = 64 * 1024 * 1024;

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}
