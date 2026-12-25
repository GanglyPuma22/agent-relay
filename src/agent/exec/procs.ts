/**
 * Process plumbing for dispatched runs: liveness checks that survive pid
 * reuse, killing a harness with everything it started, and launching the
 * per-run supervisor so it outlives the agent.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { platform } from "node:os";
import { basename, join } from "node:path";
import { CLAUDE_TOKEN_ENV } from "../../shared/claude-token.ts";

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but we can't signal it — still alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The executable name of a live pid, or undefined when it can't be told. */
export function processName(pid: number): string | undefined {
  try {
    if (platform() === "linux") return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    if (platform() === "win32") {
      const out = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
      return /^"([^"]+)"/.exec(out.stdout?.trim() ?? "")?.[1];
    }
  } catch {
    // fall through
  }
  return undefined;
}

/**
 * Whether a pid read back from a file is still one of our own processes.
 * Windows reuses pids quickly, so a live pid only counts when it runs a
 * hub/bun executable (or its name can't be read, which errs on alive).
 */
export function isHubProcess(pid: number): boolean {
  if (pid === process.pid) return true;
  if (!isPidAlive(pid)) return false;
  const name = processName(pid);
  return name === undefined || /^(hub|hubw|bun)(\.exe)?$/i.test(name);
}

/**
 * Something a live process has that a later process given the same pid
 * won't: its start time (with the boot id on Linux, since start times count
 * from boot). Undefined when it can't be read.
 */
export function processStartToken(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (platform() === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after "(comm) " start at field 3; starttime is field 22.
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return start && /^\d+$/.test(start) ? `${boot}:${start}` : undefined;
    }
    if (platform() === "win32") {
      const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const out = spawnSync(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`],
        { encoding: "utf8", windowsHide: true, timeout: 20_000 },
      );
      const t = (out.stdout ?? "").trim();
      return out.status === 0 && /^\d+$/.test(t) ? t : undefined;
    }
  } catch {
    // gone, or not ours to read
  }
  return undefined;
}

/**
 * Whether a harness pid read back from a spool is still the process the
 * supervisor started: its start token must match the one recorded then.
 * When that can't be told, the answer is no (leaving a stray harness beats
 * killing someone else's process).
 */
export function isSameHarnessProcess(pid: number, startToken: string | undefined): boolean {
  if (!startToken || !isPidAlive(pid)) return false;
  if (platform() === "win32" && !/^(claude|codex|agy)\.exe$/i.test(processName(pid) ?? "")) return false;
  return processStartToken(pid) === startToken;
}

/**
 * Kills a process and everything it started. On Linux the harness is spawned
 * as a process-group leader, so the group gets SIGTERM, then SIGKILL after
 * `graceMs`. On Windows `taskkill /T /F` walks the tree.
 */
export async function killTree(pid: number, graceMs = 5_000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform() === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  // Only ever the group: the pid alone may have been reused since.
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  if (!signalGroup("SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await Bun.sleep(200);
    if (!groupAlive(pid)) return;
  }
  signalGroup("SIGKILL");
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * argv that re-runs this hub binary: the compiled exe itself, or bun plus
 * the entry script when running from source.
 */
export function selfCommand(): string[] {
  const exe = process.execPath;
  if (/^bun(\.exe)?$/i.test(basename(exe))) return [exe, Bun.main];
  return [exe];
}

/**
 * systemd expands `${VAR}` (and a bare `$VAR` word) in a transient unit's
 * command line, even from systemd-run; `$$` is a literal `$`. Arguments can
 * carry text from elsewhere (a wake-up message), so every `$` is escaped.
 */
export function systemdArgv(argv: string[]): string[] {
  return argv.map((a) => a.replaceAll("$", "$$$$"));
}

export interface LaunchOptions {
  /** Transient systemd unit name; used when the agent itself runs under systemd. */
  unit?: string;
  env?: Record<string, string | undefined>;
  log?: (msg: string) => void;
  /** Killed after this long (for commands that may not exit on their own). */
  maxRuntimeSeconds?: number;
}

/**
 * What a transient systemd unit gets of this process's environment: systemd-run starts it clean, so a
 * hub dir left out here is the default one in the unit (a throwaway hub's runs once landed in ~/hub-work).
 */
export const SYSTEMD_ENV_KEYS = ["PATH", "HOME", "HUB_URL", "HUB_CONFIG_DIR", "HUB_DATA_DIR", "HUB_WORK_DIR", "LANG"];

/** This process's environment with `own` over it. One that is undefined there is taken out, however it is capitalized (Windows). */
export function launchEnv(own: LaunchOptions["env"] = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out = new Set(Object.keys(own).filter((k) => own[k] === undefined).map((k) => k.toUpperCase()));
  return Object.fromEntries(Object.entries({ ...base, ...own }).filter(([k]) => !out.has(k.toUpperCase())));
}

export function systemdRunArgs(argv: string[], opts: LaunchOptions, env: Record<string, string | undefined>): string[] {
  // The user's own systemd may have been given one that is to be left out; the unit would get it from there.
  const unset = Object.entries(opts.env ?? {}).filter(([, v]) => v === undefined).map(([k]) => k);
  return [
    "--user",
    "--quiet",
    "--collect",
    `--unit=${opts.unit}`,
    "--property=KillMode=mixed",
    ...(opts.maxRuntimeSeconds ? [`--property=RuntimeMaxSec=${Math.ceil(opts.maxRuntimeSeconds)}`] : []),
    ...(unset.length ? [`--property=UnsetEnvironment=${unset.join(" ")}`] : []),
    ...SYSTEMD_ENV_KEYS.filter((k) => env[k] !== undefined).map((k) => `--setenv=${k}=${env[k]}`),
    "--",
    ...systemdArgv(argv),
  ];
}

/**
 * Starts `argv` so it survives the agent stopping or restarting.
 *
 * Under systemd (the agent's unit has the default KillMode=control-group,
 * which would take every child down on restart) it goes into its own
 * transient unit with `systemd-run --user`. Elsewhere it's a detached,
 * windowless process in a new session / process group.
 */
export function launchDetached(argv: string[], opts: LaunchOptions = {}): void {
  const env = launchEnv(opts.env);
  if (platform() === "linux" && process.env.INVOCATION_ID && opts.unit) {
    const res = spawnSync("systemd-run", systemdRunArgs(argv, opts, env), { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], env: launchEnv({ [CLAUDE_TOKEN_ENV]: undefined }, env as NodeJS.ProcessEnv) });
    if (res.status === 0) return;
    opts.log?.(`systemd-run failed (${res.status}): ${(res.stderr ?? "").trim().slice(0, 200)}; starting detached instead`);
  }
  const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore", windowsHide: true, env });
  child.on("error", (err) => opts.log?.(`supervisor launch failed: ${err.message}`));
  child.unref();
  if (opts.maxRuntimeSeconds) {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, opts.maxRuntimeSeconds * 1000).unref();
  }
}
