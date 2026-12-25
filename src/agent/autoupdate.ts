/**
 * The agent's side of self-update: when a heartbeat says the server's
 * build changed (`dist_sums`, sent only to nodes with `auto_update: true`),
 * check it, install it, start the helper from the old binary and ask the
 * agent to exit so the new one takes over.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CLAUDE_TOKEN_ENV } from "../shared/claude-token.ts";
import { launchEnv, SYSTEMD_ENV_KEYS, systemdArgv } from "./exec/procs.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import { powershellArgs, wmiLaunchScript, wmiOutcome } from "./winstart.ts";
import {
  checkForUpdate,
  cleanAfterOk,
  commitSwap,
  discardFailedSwap,
  installLayout,
  needsUpdate,
  pendingUpdate,
  readUpdateState,
  restore,
  samePath,
  smokeTest,
  stage,
  stagedPath,
  writeUpdateState,
  type InstallFile,
} from "./update.ts";

/** systemd restarts the agent on this exit code (Restart=on-failure); 77 is the one it doesn't. */
export const EXIT_UPDATED = 75;
const RETRY_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

/** How the agent comes back after it exits for an update; null when nothing would start it again. */
export type RestartMode = "systemd" | "schtasks" | null;

/** The systemd unit this process runs in, from /proc/self/cgroup (e.g. hub-agent.service). */
export function ownSystemdUnit(cgroup?: string): string | null {
  let text = cgroup;
  if (text === undefined) {
    try {
      text = readFileSync("/proc/self/cgroup", "utf8");
    } catch {
      return null;
    }
  }
  for (const line of text.split("\n")) {
    const m = /\/([A-Za-z0-9@._-]+\.service)$/.exec(line.trim());
    if (m && !m[1]!.startsWith("user@")) return m[1]!;
  }
  return null;
}

export function restartMode(os: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): RestartMode {
  if (os === "win32") return "schtasks";
  if (os === "linux" && env.INVOCATION_ID) return "systemd";
  return null;
}

export interface AutoUpdateOptions {
  serverUrl: string;
  dataDir: string;
  execPath: string;
  os: NodeJS.Platform;
  arch: string;
  restart: RestartMode;
  /** systemd: the unit to restart after a rollback (default: the one this process runs in). */
  unit?: string;
  /** Called once the new files are in place and the helper runs; the agent then exits with this code. */
  exit: (code: number) => void;
  log: (level: "info" | "error", msg: string) => void;
  now: () => number;
  /** Starts the helper; resolves once it is running. */
  launchHelper?: (argv: string[], restart: Exclude<RestartMode, null>, id: string) => Promise<void>;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  smoke?: (path: string) => void;
}

export interface AutoUpdater {
  /** Heartbeat hook: the server's current build. */
  offer(sums: string): void;
  /** Resolves when no check or install is under way (tests). */
  idle(): Promise<void>;
  /**
   * For agent shutdown: cancels a check or download, but lets a swap that
   * has started finish through the helper's launch (stopping between the
   * two would leave a new build with nothing watching it).
   */
  stop(): Promise<void>;
}

export function createAutoUpdater(o: AutoUpdateOptions): AutoUpdater {
  let busy: Promise<void> | null = null;
  let settled: string | null = null; // a build that needs nothing more from us
  const retryAt = new Map<string, { at: number; tries: number }>();
  const said = new Set<string>();
  const once = (key: string, level: "info" | "error", msg: string) => {
    if (said.has(key)) return;
    said.add(key);
    o.log(level, msg);
  };
  const launchHelper = o.launchHelper ?? launchUpdateHelper;
  let stopping = false;
  const cancel = new AbortController();
  const baseFetch = o.fetchImpl ?? fetch;
  const fetchImpl = (url: string, init?: RequestInit) =>
    baseFetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cancel.signal]) : cancel.signal });

  async function attempt(sums: string, layout: InstallFile[], restart: Exclude<RestartMode, null>): Promise<void> {
    const lock = join(o.dataDir, "update.lock");
    if (!acquireLock(lock)) {
      o.log("info", "update: another update is under way here");
      return;
    }
    try {
      const check = await checkForUpdate(o.serverUrl, layout, fetchImpl);
      if (!needsUpdate(check)) {
        settled = sums;
        return;
      }
      const own = check.files.find((f) => samePath(f.dest, o.execPath, o.os));
      const prev = readUpdateState(o.dataDir);
      if (own && own.local !== own.remote && prev?.failed?.includes(own.remote)) {
        once(`failed:${own.remote}`, "error", `update: build ${own.remote.slice(0, 12)} failed here before; not installing it again by itself (run \`hub update\`)`);
        settled = sums;
        return;
      }
      if (pendingUpdate(prev, o.now())) throw new Error(`update ${prev!.id} is still waiting for its first heartbeat`);
      const names = check.files.filter((f) => f.local !== f.remote).map((f) => f.artifact);
      o.log("info", `update: the server has a new build (${names.join(", ")}); downloading`);
      await stage(o.serverUrl, check, fetchImpl, o.smoke ?? smokeTest);
      if (stopping) {
        for (const f of check.files) rmSync(stagedPath(f.dest), { force: true });
        return;
      }
      const id = o.now().toString(36);
      const isMine = (f: { dest: string }) => samePath(f.dest, o.execPath, o.os);
      const files = commitSwap(
        o.dataDir,
        check,
        id,
        o.now(),
        (done, latest) => ({ id, state: done.some(isMine) ? "swapped" : "ok", at: o.now(), files: done, failed: latest?.failed }),
        o.os,
      );
      const mine = files.find(isMine);
      if (!mine) {
        // Only the CLI exe changed (Windows): nothing running needs a restart.
        cleanAfterOk(o.dataDir, id);
        o.log("info", `update: installed ${names.join(", ")}; the agent itself is unchanged`);
        settled = sums;
        return;
      }
      const argv = [
        mine.backup ?? o.execPath,
        "_update-finish",
        "--data-dir", o.dataDir,
        "--id", id,
        "--old-pid", String(process.pid),
        "--start", restart,
        "--agent-exe", o.execPath,
        ...(restart === "systemd" ? ["--unit", o.unit ?? ownSystemdUnit() ?? "hub-agent.service"] : []),
      ];
      try {
        await launchHelper(argv, restart, id);
      } catch (err) {
        // Without the helper nothing watches the new build (and on Windows nothing starts it): put the old files back and stay.
        const problems = restore(files, id, o.os);
        if (!problems.length) discardFailedSwap(files, id); // the new files never ran
        writeUpdateState(o.dataDir, { id, state: "rolled_back", at: o.now(), files, failed: prev?.failed, note: "helper didn't start" });
        if (problems.length) o.log("error", `update: rollback problems: ${problems.join("; ")}`);
        throw new Error(`the helper didn't start: ${(err as Error).message}`);
      }
      o.log("info", `update ${id}: installed ${names.join(", ")}; restarting on the new build`);
      settled = sums;
      o.exit(restart === "systemd" ? EXIT_UPDATED : 0);
    } finally {
      releaseLock(lock);
    }
  }

  return {
    offer(sums) {
      if (stopping || busy || sums === settled) return;
      const retry = retryAt.get(sums);
      if (retry && o.now() < retry.at) return;
      if (o.restart === null) {
        once("no-restart", "error", "update: auto_update is on, but nothing would start this agent again after it exits (not run by systemd); run `hub update`");
        return;
      }
      const layout = installLayout(o.execPath, o.os, o.arch);
      if ("error" in layout) {
        once("layout", "error", `update: can't update this install: ${layout.error}`);
        return;
      }
      const restart = o.restart;
      busy = attempt(sums, layout, restart)
        .then(() => {
          retryAt.delete(sums);
        })
        .catch((err) => {
          const tries = (retryAt.get(sums)?.tries ?? 0) + 1;
          const wait = RETRY_MS[Math.min(tries - 1, RETRY_MS.length - 1)]!;
          retryAt.set(sums, { at: o.now() + wait, tries });
          o.log("error", `update failed: ${(err as Error).message}; next try in ${wait / 60_000} min`);
        })
        .finally(() => {
          busy = null;
        });
    },
    async idle() {
      while (busy) await busy;
    },
    async stop() {
      stopping = true;
      cancel.abort();
      while (busy) await busy;
    },
  };
}

/**
 * Starts the update helper so it outlives whoever starts it (the agent, or
 * `hub update`): its own transient unit under systemd (the agent's unit
 * stops every process in it on restart), a detached process on Windows.
 * Resolves once it runs.
 */
export async function launchUpdateHelper(argv: string[], restart: Exclude<RestartMode, null>, id: string): Promise<void> {
  if (restart === "systemd") {
    const setenv = SYSTEMD_ENV_KEYS.filter((k) => process.env[k] !== undefined).map((k) => `--setenv=${k}=${process.env[k]}`);
    const res = spawnSync(
      "systemd-run",
      ["--user", "--quiet", "--collect", `--unit=hub-update-${id}`, "--property=KillMode=mixed", ...setenv, "--", ...systemdArgv(argv)],
      { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] },
    );
    if (res.status !== 0) throw new Error(`systemd-run failed (${res.status}): ${(res.stderr ?? String(res.error ?? "")).trim().slice(0, 200)}`);
    return;
  }
  // Outside the agent's process tree and job object: a task wrapper that waits on the agent's tree
  // (PowerShell `Start-Process -Wait`) would otherwise keep the task "running" for as long as the
  // helper lives, and Task Scheduler ignores the helper's `schtasks /Run` (IgnoreNew).
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const wmi = spawnSync(ps, powershellArgs(wmiLaunchScript(argv, dirname(argv[0]!))), { encoding: "utf8", windowsHide: true, timeout: 30_000, env: launchEnv({ [CLAUDE_TOKEN_ENV]: undefined }) });
  const outcome = wmiOutcome(wmi);
  // On "unknown" (e.g. a timeout) a helper may already run; a second one would race it, so don't spawn.
  // The helper's own per-update lock also turns a duplicate away.
  if (outcome !== "failed") return;
  // Still detached; the helper's start checks and falls back if the task run is ignored.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore", windowsHide: true });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", (err) => reject(new Error(`${basename(argv[0]!)}: ${err.message}`)));
  });
}
