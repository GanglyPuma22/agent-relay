/**
 * Self-update: replace this install's binaries with the hub server's
 * /v1/dist build.
 *
 * Steps: read the server's SHA256SUMS, hash the local files, download what
 * differs next to the install (`hub.new`, `hubw.new.exe`) while hashing it,
 * run each download once (`version`), then swap. A running exe can't be
 * overwritten on Windows but can be renamed, so the old files are renamed
 * to `<name>.old-<id>[.exe]` (Linux: hard-linked, then the new file is
 * renamed over the old name in one step). Supervisors still running the
 * old file keep going.
 *
 * The swap is confirmed by the new agent's first heartbeat. A helper
 * started from the old binary (`hub _update-finish`) waits for that, and if
 * it doesn't come it puts the old files back, restarts the agent and
 * records the build as failed here, so the agent doesn't install it again
 * by itself (`hub update` still can).
 *
 * SHA256SUMS comes from the same server as the binaries: the hashes catch
 * a cut-off or corrupted download, not a compromised server, which can
 * already queue runs on this node.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { CLAUDE_TOKEN_ENV } from "../shared/claude-token.ts";
import { launchEnv } from "./exec/procs.ts";
import { lockSnapshot, removeStaleLock } from "./lock.ts";

/** Larger than any build so far (~110 MB); a response past this is cut off. */
export const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
/** A stalled connection would otherwise hold the updater until the agent restarts. */
export const SUMS_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
/** How long the new agent has to send its first heartbeat before the helper rolls back. */
export const CONFIRM_TIMEOUT_MS = 180_000;
/** How long the helper waits for the old agent to exit before going on anyway. */
export const OLD_EXIT_TIMEOUT_MS = 60_000;
const STATE_FILE = "update-state.json";

export interface InstallFile {
  /** Name under /v1/dist/. */
  artifact: string;
  /** The installed file it replaces. */
  dest: string;
}

/**
 * Which dist artifacts make up the install that `execPath` belongs to.
 * Windows installs are hub.exe (CLI) + hubw.exe (agent, supervisors) in one
 * folder; Linux is the one file `hub`, wherever it lives.
 */
export function installLayout(execPath: string, os: NodeJS.Platform, arch: string): InstallFile[] | { error: string } {
  const name = basename(execPath);
  if (/^bun(\.exe)?$/i.test(name)) return { error: "running from source (bun), not from a hub build" };
  if (os === "linux") {
    if (arch !== "x64" && arch !== "arm64") return { error: `no linux build for ${arch}` };
    // The agent's own process checks (locks, supervisors) recognize hub processes by that name.
    if (name !== "hub") return { error: `expected the file to be named hub, not ${name}` };
    return [{ artifact: `hub-linux-${arch}`, dest: execPath }];
  }
  if (os === "win32") {
    if (arch !== "x64") return { error: `no windows build for ${arch}` };
    if (!/^hubw?\.exe$/i.test(name)) return { error: `expected hub.exe or hubw.exe, not ${name}` };
    const dir = dirname(execPath);
    return [
      { artifact: "hub-windows-x64.exe", dest: join(dir, "hub.exe") },
      { artifact: "hubw-windows-x64.exe", dest: join(dir, "hubw.exe") },
    ];
  }
  return { error: `self-update isn't supported on ${os}` };
}

/** Windows paths compare without case. */
export function samePath(a: string, b: string, os: NodeJS.Platform = process.platform): boolean {
  return os === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `<sha256>  <name>` lines -> name -> sha256. Throws if there are none. */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *]([A-Za-z0-9._-]+)\s*$/.exec(line);
    if (m) sums.set(m[2]!, m[1]!);
  }
  if (sums.size === 0) throw new Error("SHA256SUMS has no entries");
  return sums;
}

export function sha256Hex(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

/**
 * Reads through one 1 MB buffer: hashing via Bun.file().stream() left a
 * Windows agent at ~500 MB after hashing its two exes (vs ~125 MB).
 */
export async function sha256File(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  const hasher = new Bun.CryptoHasher("sha256");
  const buf = Buffer.allocUnsafe(1 << 20);
  const fd = openSync(path, "r");
  try {
    for (let i = 1; ; i++) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hasher.update(buf.subarray(0, n));
      if (i % 16 === 0) await Bun.sleep(0); // let heartbeats through
    }
  } finally {
    closeSync(fd);
  }
  return hasher.digest("hex");
}

/** Where a download waits before the swap; keeps `.exe` last so Windows will run it. */
export function stagedPath(dest: string): string {
  return /\.exe$/i.test(dest) ? dest.replace(/\.exe$/i, ".new.exe") : `${dest}.new`;
}

export function backupPath(dest: string, id: string, kind: "old" | "bad" = "old"): string {
  return /\.exe$/i.test(dest) ? dest.replace(/\.exe$/i, `.${kind}-${id}.exe`) : `${dest}.${kind}-${id}`;
}

export interface UpdateFile {
  artifact: string;
  dest: string;
  /** sha256 of the installed file, null if there was none. */
  from: string | null;
  to: string;
  /** Where the old file went; null if there was none. */
  backup: string | null;
}

export interface UpdateState {
  /** Also the backup suffix. */
  id: string;
  state: "swapped" | "ok" | "rolled_back";
  at: number;
  files: UpdateFile[];
  /** sha256s of agent binaries that failed their first heartbeat here: never installed again automatically. */
  failed?: string[];
  note?: string;
}

export function readUpdateState(dataDir: string): UpdateState | null {
  try {
    const s = JSON.parse(readFileSync(join(dataDir, STATE_FILE), "utf8")) as UpdateState;
    return typeof s?.id === "string" && Array.isArray(s.files) ? s : null;
  } catch {
    return null;
  }
}

export function writeUpdateState(dataDir: string, state: UpdateState): void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, STATE_FILE);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

/**
 * Runs `fn` holding `<data>/update-state.lock`, so the new agent's confirm
 * and the helper's rollback can't both act on one `swapped` state. An
 * exclusive create, not a pid lock: the helper runs as `hubw.old-<id>.exe`,
 * which isn't a name the pid check accepts. A lock older than 30 s is left
 * over from a crash and taken over.
 */
export function withStateLock<T>(dataDir: string, fn: () => T, waitMs = 10_000): T {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, "update-state.lock");
  const by = Date.now() + waitMs;
  for (;;) {
    try {
      closeSync(openSync(path, "wx"));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const seen = lockSnapshot(path);
      if (!seen) continue; // removed meanwhile
      if (Date.now() - seen.mtimeMs > 30_000) removeStaleLock(path, seen);
      if (Date.now() >= by) throw new Error("the update state is locked");
      Bun.sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(path, { force: true });
  }
}

export interface Check {
  files: (InstallFile & { local: string | null; remote: string })[];
  /** sha256 of the SHA256SUMS text: names the build. */
  sums: string;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Compares this install with the server's dist. Throws when the server doesn't have every file this install needs. */
export async function checkForUpdate(serverUrl: string, layout: InstallFile[], fetchImpl: Fetch = fetch): Promise<Check> {
  const res = await fetchImpl(`${serverUrl.replace(/\/+$/, "")}/v1/dist/SHA256SUMS`, { redirect: "error", signal: AbortSignal.timeout(SUMS_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET /v1/dist/SHA256SUMS: HTTP ${res.status}`);
  const text = await res.text();
  const remote = parseSums(text);
  const files: Check["files"] = [];
  for (const f of layout) {
    const sha = remote.get(f.artifact);
    if (!sha) throw new Error(`the server's dist has no ${f.artifact}`);
    files.push({ ...f, local: await sha256File(f.dest), remote: sha });
  }
  return { files, sums: sha256Hex(text) };
}

export function needsUpdate(check: Check): boolean {
  return check.files.some((f) => f.local !== f.remote);
}

/**
 * Downloads one artifact to `out`, hashing as it writes, and removes it
 * again unless it is complete and matches `sha`.
 */
export async function download(url: string, out: string, sha: string, fetchImpl: Fetch = fetch, maxBytes = MAX_ARTIFACT_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS): Promise<void> {
  const res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error(`${basename(out)} is ${declared} bytes, over the ${maxBytes} limit`);
  rmSync(out, { force: true });
  const fd = openSync(out, "w", 0o755);
  const hasher = new Bun.CryptoHasher("sha256");
  let size = 0;
  let ok = false;
  try {
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error(`${basename(out)} is over the ${maxBytes} byte limit`);
      hasher.update(chunk);
      let off = 0;
      while (off < chunk.byteLength) off += writeSync(fd, chunk, off);
    }
    fsyncSync(fd);
    const got = hasher.digest("hex");
    if (got !== sha) throw new Error(`${basename(out)}: sha256 ${got.slice(0, 12)} does not match SHA256SUMS ${sha.slice(0, 12)}`);
    ok = true;
  } finally {
    closeSync(fd);
    if (!ok) rmSync(out, { force: true });
  }
}

/** Runs a downloaded build once (`version`): catches a file that won't start here before it replaces one that does. */
export function smokeTest(path: string): void {
  if (process.platform !== "win32") chmodSync(path, 0o755);
  const out = spawnSync(path, ["version"], { encoding: "utf8", timeout: 60_000, windowsHide: true, env: launchEnv({ [CLAUDE_TOKEN_ENV]: undefined }) });
  if (out.error) throw new Error(`${basename(path)} version: ${out.error.message}`);
  if (out.status !== 0 || !/^hub /.test(out.stdout ?? "")) {
    throw new Error(`${basename(path)} version exited ${out.status}: ${(out.stdout || out.stderr || "").trim().slice(0, 200)}`);
  }
}

/** Downloads, verifies and runs each file that differs. Leaves the staged files on success, nothing on failure. */
export async function stage(serverUrl: string, check: Check, fetchImpl: Fetch = fetch, smoke: (path: string) => void = smokeTest): Promise<void> {
  const todo = check.files.filter((f) => f.local !== f.remote);
  try {
    for (const f of todo) {
      const out = stagedPath(f.dest);
      await download(`${serverUrl.replace(/\/+$/, "")}/v1/dist/${f.artifact}`, out, f.remote, fetchImpl);
      smoke(out);
    }
  } catch (err) {
    for (const f of todo) rmSync(stagedPath(f.dest), { force: true });
    throw err;
  }
}

/**
 * Puts the staged files in place; on any failure puts back what it already
 * swapped and rethrows. Returns what to record in the state file.
 */
export function swap(check: Check, id: string, os: NodeJS.Platform = process.platform): UpdateFile[] {
  const done: UpdateFile[] = [];
  try {
    for (const f of check.files) {
      if (f.local === f.remote) continue;
      const staged = stagedPath(f.dest);
      const backup = f.local === null ? null : backupPath(f.dest, id);
      if (backup) {
        if (os === "win32") renameSync(f.dest, backup);
        else keepCopy(f.dest, backup);
      }
      const entry: UpdateFile = { artifact: f.artifact, dest: f.dest, from: f.local, to: f.remote, backup };
      try {
        renameSync(staged, f.dest);
      } catch (err) {
        if (backup && os === "win32") renameSync(backup, f.dest);
        else if (backup) rmSync(backup, { force: true });
        throw err;
      }
      done.push(entry);
    }
  } catch (err) {
    restore(done, id, os);
    for (const f of check.files) rmSync(stagedPath(f.dest), { force: true });
    throw err;
  }
  return done;
}

/** A `swapped` update younger than this may still have a helper waiting on its first heartbeat. */
export const PENDING_MS = OLD_EXIT_TIMEOUT_MS + CONFIRM_TIMEOUT_MS + 60_000;

/** Whether an earlier update is still waiting for its first heartbeat (a newer one would race its helper). */
export function pendingUpdate(state: UpdateState | null, now: number): boolean {
  return state?.state === "swapped" && now - state.at < PENDING_MS;
}

/**
 * Swaps the staged files in and records the update, under the state lock
 * (the helper's rollback takes it too). Refuses, removing the staged
 * files, while an earlier update waits for its first heartbeat. If the
 * record can't be written the swap is undone: an update nothing knows
 * about could never be confirmed or rolled back.
 */
export function commitSwap(
  dataDir: string,
  check: Check,
  id: string,
  now: number,
  record: (files: UpdateFile[], prev: UpdateState | null) => UpdateState,
  os: NodeJS.Platform = process.platform,
): UpdateFile[] {
  return withStateLock(dataDir, () => {
    const prev = readUpdateState(dataDir);
    if (pendingUpdate(prev, now)) {
      for (const f of check.files) rmSync(stagedPath(f.dest), { force: true });
      throw new Error(`update ${prev!.id} is still waiting for its first heartbeat; try again in a few minutes`);
    }
    const files = swap(check, id, os);
    try {
      writeUpdateState(dataDir, record(files, prev));
    } catch (err) {
      const problems = restore(files, id, os);
      if (!problems.length) discardFailedSwap(files, id);
      throw new Error(`couldn't record the update, the old files are back: ${(err as Error).message}${problems.length ? ` (${problems.join("; ")})` : ""}`);
    }
    return files;
  });
}

/**
 * After `restore` undid a swap whose new files never ran (the helper didn't
 * start, the record couldn't be written): delete the `.bad-<id>` copies it
 * moved aside, so repeated failed attempts don't pile up full binaries.
 */
export function discardFailedSwap(files: UpdateFile[], id: string): void {
  for (const f of files) {
    try {
      rmSync(backupPath(f.dest, id, "bad"), { force: true });
    } catch {
      // best effort
    }
  }
}

/** Removes earlier updates' leftovers once update `id` is recorded `ok` (one that needed no restart). */
export function cleanAfterOk(dataDir: string, id: string): void {
  withStateLock(dataDir, () => {
    const state = readUpdateState(dataDir);
    if (state?.id === id && state.state === "ok") removeLeftovers(state);
  });
}

/** Linux: a second name for the old file, so the rename over `dest` is one step. */
function keepCopy(dest: string, backup: string): void {
  try {
    linkSync(dest, backup);
  } catch {
    copyFileSync(dest, backup);
  }
}

/**
 * Puts the old files back. On Windows the new file may be running (it can
 * be renamed but not replaced), so it's moved aside to `.bad-<id>` first.
 * Returns the problems it ran into; it tries every file regardless.
 */
export function restore(files: UpdateFile[], id: string, os: NodeJS.Platform = process.platform): string[] {
  const problems: string[] = [];
  for (const f of [...files].reverse()) {
    try {
      if (os === "win32" || !f.backup) {
        if (existsSync(f.dest)) renameSync(f.dest, backupPath(f.dest, id, "bad"));
        if (f.backup) renameSync(f.backup, f.dest);
      } else {
        renameSync(f.backup, f.dest);
      }
    } catch (err) {
      problems.push(`${basename(f.dest)}: ${(err as Error).message}`);
    }
  }
  return problems;
}

/**
 * Called by the agent after its first heartbeat: if the last update put
 * this very build in place, mark it good and remove earlier updates'
 * leftovers. `runningSha` is the hash of the image this process runs
 * (taken at startup): the file at `execPath` may already be a newer one.
 * Returns the update id it confirmed.
 */
export async function confirmUpdate(
  dataDir: string,
  execPath: string,
  os: NodeJS.Platform = process.platform,
  runningSha?: string | null,
): Promise<string | null> {
  const state = readUpdateState(dataDir);
  if (!state || state.state !== "swapped") return null;
  const mine = state.files.find((f) => samePath(f.dest, execPath, os));
  if (!mine || (runningSha ?? (await sha256File(execPath))) !== mine.to) return null;
  // The helper may have rolled back, or a newer update swapped in, while this hashed:
  // commit and clean up only if nothing changed.
  return withStateLock(dataDir, () => {
    const now = readUpdateState(dataDir);
    if (now?.id !== state.id || now.state !== "swapped") return null;
    writeUpdateState(dataDir, { ...now, state: "ok", at: Date.now() });
    removeLeftovers(now);
    return now.id;
  });
}

/**
 * Removes `.old-*`, `.bad-*` and `.new` files next to the install, except
 * this update's backups (kept for a manual rollback). A file still running
 * (an old supervisor on Windows) can't be removed and is left for next time.
 */
export function removeLeftovers(state: UpdateState): void {
  const keep = new Set(state.files.map((f) => f.backup).filter((b): b is string => !!b).map((b) => basename(b).toLowerCase()));
  for (const dir of new Set(state.files.map((f) => dirname(f.dest)))) {
    const stems = state.files.filter((f) => dirname(f.dest) === dir).map((f) => basename(f.dest).replace(/\.exe$/i, ""));
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (keep.has(name.toLowerCase())) continue;
      const kind = stems
        .map((s) => new RegExp(`^${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.((old|bad)-[a-z0-9]+|new)(\\.exe)?$`, "i").exec(name)?.[1])
        .find((k) => k !== undefined);
      if (kind === undefined) continue;
      // A `.new` may be another update's download in progress; one an hour old was left by a crash.
      if (kind === "new" && !olderThan(join(dir, name), 3_600_000)) continue;
      try {
        rmSync(join(dir, name));
      } catch {
        // still running; next time
      }
    }
  }
}

function olderThan(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > ms;
  } catch {
    return false;
  }
}

export interface FinishDeps {
  /** Whether the old agent process is still running. */
  oldAlive: () => boolean;
  /** Starts the agent after the old one exited (Windows: the logon task). Linux leaves this to systemd. */
  startAgent: () => unknown;
  /** Stops whatever agent runs now and starts it again, after a rollback. False when it couldn't confirm an agent is running. */
  restartAgent: () => unknown;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (msg: string) => void;
}

/**
 * The helper's half of an update, run from the old binary: wait for the old
 * agent to exit, start the new one, and roll back if it doesn't confirm in
 * time. Returns 0 when confirmed, 1 after a rollback, 2 when the state file
 * no longer describes this update.
 */
export async function finishUpdate(
  opts: { dataDir: string; id: string; os?: NodeJS.Platform; oldExitMs?: number; confirmMs?: number; pollMs?: number },
  deps: FinishDeps,
): Promise<number> {
  const os = opts.os ?? process.platform;
  const pollMs = opts.pollMs ?? 2_000;
  const exitBy = deps.now() + (opts.oldExitMs ?? OLD_EXIT_TIMEOUT_MS);
  while (deps.oldAlive() && deps.now() < exitBy) await deps.sleep(pollMs);
  if (deps.oldAlive()) deps.log("the old agent hasn't exited; going on");

  try {
    await deps.startAgent();
  } catch (err) {
    deps.log(`starting the agent failed: ${(err as Error).message}`);
  }

  const confirmBy = deps.now() + (opts.confirmMs ?? CONFIRM_TIMEOUT_MS);
  for (;;) {
    const state = readUpdateState(opts.dataDir);
    if (!state || state.id !== opts.id) {
      deps.log(`update ${opts.id}: the state file now describes ${state?.id ?? "nothing"}; leaving it`);
      return 2;
    }
    if (state.state === "ok") {
      deps.log(`update ${opts.id}: the new agent is up`);
      return 0;
    }
    if (state.state !== "swapped") return 2;
    if (deps.now() >= confirmBy) break;
    await deps.sleep(pollMs);
  }

  // Under the state lock, so a confirm racing the deadline either lands first (and wins) or sees rolled_back.
  const outcome = withStateLock(opts.dataDir, () => {
    const state = readUpdateState(opts.dataDir);
    if (!state || state.id !== opts.id || state.state !== "swapped") return state?.state === "ok" && state.id === opts.id ? 0 : 2;
    // A running exe can be renamed, so this works with the new agent still up; restartAgent then replaces it.
    const problems = restore(state.files, state.id, os);
    const failed = [...new Set([...(state.failed ?? []), ...state.files.map((f) => f.to)])];
    try {
      writeUpdateState(opts.dataDir, {
        ...state,
        state: "rolled_back",
        at: deps.now(),
        failed,
        note: problems.length ? `rollback problems: ${problems.join("; ")}` : "no heartbeat from the new agent",
      });
    } catch (err) {
      // The old files are back either way; the agent must still be restarted on them.
      problems.push(`couldn't record the rollback: ${(err as Error).message}`);
    }
    return problems;
  });
  if (typeof outcome === "number") return outcome;
  deps.log(`update ${opts.id}: no heartbeat from the new agent in ${Math.round((opts.confirmMs ?? CONFIRM_TIMEOUT_MS) / 1000)} s; rolled back`);
  for (const p of outcome) deps.log(`rollback: ${p}`);
  // Nothing else starts the old build again (Windows has no supervisor that restarts on exit), so this must, and say so.
  deps.log(`update ${opts.id}: starting the agent again on the old build`);
  try {
    const ok = await deps.restartAgent();
    if (ok === false) deps.log(`update ${opts.id}: couldn't confirm the old agent is running again; start it by hand`);
    else deps.log(`update ${opts.id}: the old agent is running again`);
  } catch (err) {
    deps.log(`restarting the agent failed: ${(err as Error).message}; start it by hand`);
  }
  return 1;
}
