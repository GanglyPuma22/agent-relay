import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, unlinkSync, writeFileSync, writeSync, type Stats,
} from "node:fs";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { expandPath } from "../agent/exec/harness.ts";
import { BUILTIN_PROTECTED_PATHS, GITHUB_CREDENTIALS } from "../agent/exec/preflight.ts";
import {
  FILE_INBOX_ID, FILE_INBOX_MAX_FILE_BYTES, FILE_LIBRARY_ID, credentialFilename, validInboxFilename,
} from "../shared/file-inbox.ts";
import { configDir, dataDir } from "../shared/paths.ts";

export class LocalFileError extends Error {}

const win = process.platform === "win32";
const hubDataDefaults = new Set(["~/.local/share/hub", "%LOCALAPPDATA%/hub"]);
const readFlags = constants.O_RDONLY | (win ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

export function fileDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function samePath(a: string, b: string): boolean {
  return win ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function locationContains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

function requireLocalPath(path: string): void {
  if (win && (/^[\\/]{2}/.test(path) || path.slice(/^[a-z]:/i.test(path) ? 2 : 0).includes(":"))) {
    throw new LocalFileError("Use a local Windows path without a device name or alternate data stream.");
  }
}

function protects(path: string, roots: string[]): boolean {
  return roots.some((root) => {
    const abs = resolve(expandPath(root));
    if (locationContains(abs, path)) return true;
    try {
      return locationContains(realpathSync.native(abs), path);
    } catch {
      return false;
    }
  });
}

function credentialPath(path: string): boolean {
  return path.split(sep).some((part) =>
    /^\.(?:keys|ssh|aws|gnupg|git-credentials)$/i.test(part) || credentialFilename(part));
}

function ensureDirectory(path: string, create: boolean): void {
  const { root } = parse(path);
  let current = root;
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (create) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (!lstatSync(current).isDirectory()) throw new LocalFileError("File inbox paths require real directories without links.");
  }
  if (!samePath(path, realpathSync.native(path))) throw new LocalFileError("File inbox paths require canonical directories without links.");
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Open a regular, unlinked file and check that the descriptor is the file that was named. */
function openRegularFile(path: string, maxBytes = Infinity): { fd: number; opened: Stats } {
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || !samePath(path, realpathSync.native(path))) {
    throw new LocalFileError("Select one regular file without symbolic or hard links.");
  }
  if (before.size > maxBytes) throw new LocalFileError("Shared library files are limited to 8 MiB.");
  const fd = openSync(path, readFlags);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened)) throw new LocalFileError("The file changed while it was opened.");
    return { fd, opened };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

const CHUNK_BYTES = 256 * 1024;

/** Hash a regular file in fixed-size chunks from its verified descriptor. */
function hashRegularFile(path: string): { size: number; sha256: string } {
  const { fd, opened } = openRegularFile(path);
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let size = 0;
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, size);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
      size += read;
      if (size > opened.size) break;
    }
    if (size !== opened.size || !sameFile(opened, fstatSync(fd))) throw new LocalFileError("The file changed while it was read.");
    return { size, sha256: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

/** Verify the opened descriptor without using the named path for the actual byte read. */
function readRegularFile(path: string): Buffer<ArrayBuffer> {
  const { fd, opened } = openRegularFile(path, FILE_INBOX_MAX_FILE_BYTES);
  try {
    const buffer = Buffer.alloc(opened.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, size);
      if (read === 0) break;
      size += read;
    }
    if (size !== opened.size || !sameFile(opened, fstatSync(fd))) throw new LocalFileError("The file changed while it was read.");
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export function readOutboxFile(input: string, protectedPaths: string[]): { filename: string; bytes: Buffer<ArrayBuffer> } {
  const expanded = expandPath(input);
  requireLocalPath(expanded);
  const path = resolve(expanded);
  requireLocalPath(path);
  const roots = [...BUILTIN_PROTECTED_PATHS, ...GITHUB_CREDENTIALS, ...protectedPaths]
    .filter((entry) => win || !entry.startsWith("%"));
  roots.push(configDir(), dataDir());
  if (credentialPath(path) || protects(path, roots)) throw new LocalFileError("File inbox refuses protected paths and credential files.");
  const filename = basename(path).normalize("NFC");
  if (!validInboxFilename(filename)) throw new LocalFileError("The file has an unsupported inbox filename.");
  ensureDirectory(parse(path).dir, false);
  if (!samePath(path, realpathSync.native(expanded))) throw new LocalFileError("Select a file without symbolic links or path aliases.");
  return { filename, bytes: readRegularFile(path) };
}

/** Checks the path exactly like readOutboxFile without reading it. */
function outboxPath(input: string, protectedPaths: string[]): { path: string; filename: string } {
  const expanded = expandPath(input);
  requireLocalPath(expanded);
  const path = resolve(expanded);
  requireLocalPath(path);
  const roots = [...BUILTIN_PROTECTED_PATHS, ...GITHUB_CREDENTIALS, ...protectedPaths]
    .filter((entry) => win || !entry.startsWith("%"));
  roots.push(configDir(), dataDir());
  if (credentialPath(path) || protects(path, roots)) throw new LocalFileError("File inbox refuses protected paths and credential files.");
  const filename = basename(path).normalize("NFC");
  if (!validInboxFilename(filename)) throw new LocalFileError("The file has an unsupported inbox filename.");
  ensureDirectory(parse(path).dir, false);
  if (!samePath(path, realpathSync.native(expanded))) throw new LocalFileError("Select a file without symbolic links or path aliases.");
  return { path, filename };
}

/** The file as it is now, after the same checks as openOutboxStream. */
export function checkOutboxFile(input: string, protectedPaths: string[]): { filename: string; size: number; sha256: string } {
  const { path, filename } = outboxPath(input, protectedPaths);
  return { filename, ...hashRegularFile(path) };
}

export interface OutboxStream {
  filename: string;
  size: number;
  /** The file's bytes in fixed-size chunks; errors if the file changes while it is read. */
  body: ReadableStream<Uint8Array>;
  /** SHA-256 of exactly the bytes streamed; resolves when the stream ends. */
  digest: Promise<string>;
  /** The local read error that ended the stream, if any. */
  failure(): unknown;
  /** Stops reading and closes the file (e.g. Hub rejected the upload before reading it all). */
  abort(): void;
}

/** The inbox upload source: same protected-path, link and alias checks as readOutboxFile, streamed from the opened descriptor. */
export function openOutboxStream(input: string, protectedPaths: string[]): OutboxStream {
  const { path, filename } = outboxPath(input, protectedPaths);
  const { fd, opened } = openRegularFile(path);
  const hash = createHash("sha256");
  let position = 0;
  let closed = false;
  let failed: unknown;
  let settle!: { resolve: (v: string) => void; reject: (e: unknown) => void };
  const digest = new Promise<string>((resolve, reject) => { settle = { resolve, reject }; });
  digest.catch(() => {});
  const close = () => { if (!closed) { closed = true; closeSync(fd); } };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (closed) {
        controller.error(new LocalFileError("The upload stopped before the file was sent."));
        return;
      }
      try {
        const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, opened.size - position + 1));
        const read = readSync(fd, chunk, 0, chunk.length, position);
        if (read === 0 || position + read > opened.size) {
          if (position + read !== opened.size || !sameFile(opened, fstatSync(fd))) throw new LocalFileError("The file changed while it was read.");
          if (read) { hash.update(chunk.subarray(0, read)); controller.enqueue(chunk.subarray(0, read)); }
          close();
          settle.resolve(hash.digest("hex"));
          controller.close();
          return;
        }
        hash.update(chunk.subarray(0, read));
        position += read;
        controller.enqueue(chunk.subarray(0, read));
      } catch (error) {
        close();
        failed = error;
        settle.reject(error);
        controller.error(error);
      }
    },
    cancel() {
      close();
      settle.reject(new LocalFileError("The upload stopped before the file was sent."));
    },
  });
  const abort = () => {
    if (closed) return;
    close();
    settle.reject(new LocalFileError("The upload stopped before the file was sent."));
  };
  return { filename, size: opened.size, body, digest, failure: () => failed, abort };
}

function requirePrivateDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (!win && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
    throw new LocalFileError("The Hub file inbox requires a private directory owned by the current user.");
  }
}

interface FileLocation {
  id: string;
  filename: string;
}

function localDestination(file: FileLocation, folder: "inbox" | "library" | "from-people", idPattern: RegExp, dataRoot = dataDir()): string {
  if (!idPattern.test(file.id) || !validInboxFilename(file.filename)) throw new LocalFileError("Hub supplied an invalid file name.");
  requireLocalPath(dataRoot);
  const root = resolve(dataRoot);
  requireLocalPath(root);
  const roots = [...BUILTIN_PROTECTED_PATHS, ...GITHUB_CREDENTIALS]
    .filter((entry) => !hubDataDefaults.has(entry) && (win || !entry.startsWith("%")));
  if (credentialPath(root) || protects(root, [...roots, configDir()])) throw new LocalFileError("Choose a Hub data directory outside credential locations.");
  const saveFolder = join(root, folder);
  ensureDirectory(saveFolder, true);
  requirePrivateDirectory(saveFolder);
  const transferDir = join(saveFolder, file.id);
  ensureDirectory(transferDir, true);
  requirePrivateDirectory(transferDir);
  return join(transferDir, file.filename);
}

export function inboxDestination(file: FileLocation, dataRoot?: string): string {
  return localDestination(file, "inbox", FILE_INBOX_ID, dataRoot);
}

/** Apart from the inbox, which holds only files from the person's own machines. */
export function teamFileDestination(file: FileLocation): string {
  return localDestination(file, "from-people", FILE_INBOX_ID);
}

export function libraryDestination(file: FileLocation): string {
  return localDestination(file, "library", FILE_LIBRARY_ID);
}

interface FileDigest {
  size: number;
  sha256: string;
}

/** Matching local bytes can be acknowledged again after a lost receipt response. */
export function verifiedDestination(path: string, file: FileDigest): boolean {
  ensureDirectory(parse(path).dir, false);
  let saved: { size: number; sha256: string };
  try {
    saved = hashRegularFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (saved.size !== file.size || saved.sha256 !== file.sha256) {
    throw new LocalFileError("The inbox destination already exists with different bytes.");
  }
  return true;
}

function publishFile(temp: string, path: string): void {
  if (!win) {
    linkSync(temp, path);
    return;
  }
  // Node's Windows rename replaces an existing destination. File.Move performs
  // a same-volume move without replacing it and does not require hard links.
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; [IO.File]::Move($env:HUB_INBOX_TEMP, $env:HUB_INBOX_DESTINATION)"], {
    env: { ...process.env, HUB_INBOX_TEMP: temp, HUB_INBOX_DESTINATION: path },
    stdio: "ignore",
    timeout: 10_000,
    windowsHide: true,
  });
}

function writeAll(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
}

/**
 * Streams a download into a private temp file next to `path` while hashing, reading at most
 * `file.size` bytes, then publishes it without replacing anything and re-verifies. Never holds the
 * whole file in memory. A size or SHA-256 mismatch removes the temp file and throws.
 */
export async function saveInboxStream(path: string, file: FileDigest, body: ReadableStream<Uint8Array> | null): Promise<void> {
  const dir = parse(path).dir;
  ensureDirectory(dir, false);
  requirePrivateDirectory(dir);
  const temp = join(dir, `.partial-${crypto.randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  const hash = createHash("sha256");
  let size = 0;
  let moved = false;
  let closed = false;
  try {
    const reader = body?.getReader();
    try {
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.byteLength > file.size) {
          void reader.cancel().catch(() => {});
          throw new LocalFileError("The downloaded file failed size or SHA-256 verification.");
        }
        writeAll(fd, value);
        hash.update(value);
        size += value.byteLength;
      }
    } finally {
      reader?.releaseLock();
    }
    if (size !== file.size || hash.digest("hex") !== file.sha256) {
      throw new LocalFileError("The downloaded file failed size or SHA-256 verification.");
    }
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    ensureDirectory(dir, false);
    publishFile(temp, path);
    moved = win;
  } finally {
    if (!closed) closeSync(fd);
    if (!moved) {
      try { unlinkSync(temp); } catch { /* published by link, or never created */ }
    }
  }
  if (!win) {
    const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  }
  if (!verifiedDestination(path, file)) throw new LocalFileError("Hub could not verify that the received file was saved.");
}

export function saveInboxFile(path: string, file: FileDigest, bytes: Uint8Array<ArrayBuffer>): void {
  if (bytes.byteLength !== file.size || fileDigest(bytes) !== file.sha256) {
    throw new LocalFileError("The downloaded file failed size or SHA-256 verification.");
  }
  const dir = parse(path).dir;
  ensureDirectory(dir, false);
  requirePrivateDirectory(dir);
  const temp = join(dir, `.partial-${crypto.randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  let moved = false;
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    ensureDirectory(dir, false);
    publishFile(temp, path);
    moved = win;
  } finally {
    if (!moved) unlinkSync(temp);
  }
  if (!win) {
    const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  }
  if (!verifiedDestination(path, file)) throw new LocalFileError("Hub could not verify that the received file was saved.");
}
