import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isHubProcess } from "../agent/exec/procs.ts";
import { acquireLock, releaseLock } from "../agent/lock.ts";
import { launchUpdateHelper } from "../agent/autoupdate.ts";
import { directStartScript, powershellArgs, startWindowsAgentVerified } from "../agent/winstart.ts";
import {
  checkForUpdate,
  cleanAfterOk,
  commitSwap,
  CONFIRM_TIMEOUT_MS,
  discardFailedSwap,
  finishUpdate,
  installLayout,
  needsUpdate,
  OLD_EXIT_TIMEOUT_MS,
  pendingUpdate,
  readUpdateState,
  restore,
  samePath,
  stage,
  withStateLock,
  writeUpdateState,
  type Check,
  type FinishDeps,
  type UpdateFile,
} from "../agent/update.ts";
import { resolveServerUrl } from "../shared/client.ts";
import { dataDir as defaultDataDir } from "../shared/paths.ts";

const USAGE = "usage: hub update [--check]";

function logTo(dataDir: string): (msg: string) => void {
  return (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    try {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(join(dataDir, "update.log"), line + "\n");
    } catch {
      // the console line is enough
    }
  };
}

/** The running agent's pid from its lock file, if it's a live hub process other than this one. */
function agentPid(dataDir: string): number | null {
  try {
    const pid = Number(readFileSync(join(dataDir, "agent.lock"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid && isHubProcess(pid) ? pid : null;
  } catch {
    return null;
  }
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const by = Date.now() + ms;
  while (isHubProcess(pid) && Date.now() < by) await Bun.sleep(250);
  return !isHubProcess(pid);
}

/**
 * Only the agent: its supervisors are separate processes and finish their runs. Only the pid
 * seen before the helper started: by now the helper may have started a new agent.
 */
async function stopWindowsAgent(pid: number | null, log: (m: string) => void): Promise<void> {
  if (pid === null || !isHubProcess(pid)) return;
  spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true });
  if (!(await waitGone(pid, 10_000))) log(`agent ${pid} is still running after taskkill`);
}

/**
 * The logon task, checked against the agent lock, else the agent exe via
 * Start-Process. A direct spawn hands the new agent this process's
 * inheritable handles, so whatever reads `hub update`'s output (a pipe) would
 * wait for the agent to exit; Start-Process doesn't pass them on.
 */
function startWindowsAgent(dataDir: string, agentExe: string, log: (m: string) => void, previousPid: number | null, what?: string): Promise<boolean> {
  return startWindowsAgentVerified(
    {
      runTask: () => {
        const res = spawnSync("schtasks", ["/Run", "/TN", "hub-agent"], { encoding: "utf8", windowsHide: true });
        return { ok: res.status === 0, out: `${res.stderr ?? ""}${res.stdout ?? ""}${res.error ? String(res.error) : ""}` };
      },
      startDirect: () => {
        const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const out = spawnSync(ps, powershellArgs(directStartScript(agentExe)), { encoding: "utf8", windowsHide: true, timeout: 30_000 });
        const via = /task-action/.test(out.stdout ?? "") ? "task-action" : /\bexe\b/.test(out.stdout ?? "") ? "exe" : "task action or exe";
        if (out.status === 0) return { ok: true, via };
        return { ok: false, via, detail: (out.stderr || out.stdout || String(out.error ?? "")).trim().slice(0, 200) };
      },
      agentPid: () => agentPid(dataDir),
      sleep: (ms) => Bun.sleep(ms),
      now: Date.now,
      log,
    },
    { previousPid, what },
  );
}

/** Whether a unit is active within a few seconds (a restarted unit can sit in "activating"). */
export async function waitActive(isActive: () => boolean, sleep: (ms: number) => Promise<void>, tries = 10, pollMs = 1_000): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (isActive()) return true;
    if (i < tries - 1) await sleep(pollMs);
  }
  return false;
}

function systemctl(args: string[]): { status: number | null; out: string } {
  const res = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
  return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim() };
}

/** Whether a systemd user unit is active and runs this very file. */
function unitRuns(unit: string, execPath: string): boolean {
  if (systemctl(["is-active", "--quiet", unit]).status !== 0) return false;
  return systemctl(["show", "-p", "ExecStart", "--value", unit]).out.includes(`path=${execPath} ;`);
}

function realDeps(opts: { dataDir: string; start: "systemd" | "schtasks"; agentExe: string; unit?: string; oldPid: number | null; log: (m: string) => void }): FinishDeps {
  return {
    oldAlive: () => opts.oldPid !== null && isHubProcess(opts.oldPid),
    startAgent: () => {
      // Under systemd the agent's exit code (75) has it restarted.
      if (opts.start === "schtasks") return startWindowsAgent(opts.dataDir, opts.agentExe, opts.log, opts.oldPid, "the new agent");
    },
    restartAgent: () => {
      if (opts.start === "systemd") {
        const unit = opts.unit ?? "hub-agent.service";
        // A unit that crash-looped on the bad build may have hit its start limit.
        systemctl(["reset-failed", unit]);
        const r = systemctl(["restart", unit]);
        if (r.status !== 0) opts.log(`systemctl --user restart ${unit} failed: ${r.out.slice(0, 160)}`);
        return waitActive(() => systemctl(["is-active", "--quiet", unit]).status === 0, (ms) => Bun.sleep(ms));
      }
      const pid = agentPid(opts.dataDir);
      // The whole tree: a task wrapper that waits on it (Start-Process -Wait) only lets the task go once it's all gone.
      if (pid !== null) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
      if (pid !== null) Bun.sleepSync(2_000);
      return startWindowsAgent(opts.dataDir, opts.agentExe, opts.log, pid, "the old agent");
    },
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
    log: opts.log,
  };
}

function systemdMainPid(unit: string): number | null {
  const pid = Number(systemctl(["show", "-p", "MainPID", "--value", unit]).out);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Follows the helper's verdict in the state file. */
async function waitForOutcome(dataDir: string, id: string): Promise<number> {
  const by = Date.now() + OLD_EXIT_TIMEOUT_MS + CONFIRM_TIMEOUT_MS + 30_000;
  for (;;) {
    const state = readUpdateState(dataDir);
    if (state?.id !== id) {
      console.error(`the state file now describes ${state?.id ?? "nothing"}; see update.log`);
      return 1;
    }
    if (state.state === "ok") {
      console.log(`update ${id}: the agent is up on the new build`);
      return 0;
    }
    if (state.state === "rolled_back") {
      console.error(`rolled back: ${state.note ?? "see update.log"}`);
      return 1;
    }
    if (Date.now() >= by) {
      console.error("no verdict from the rollback watch yet; see update.log");
      return 1;
    }
    await Bun.sleep(1_000);
  }
}

/** `hub _update-finish ...`: started by the agent or `hub update` from the old binary, not by people. */
export async function runFinish(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      "data-dir": { type: "string" },
      id: { type: "string" },
      "old-pid": { type: "string" },
      start: { type: "string" },
      "agent-exe": { type: "string" },
      unit: { type: "string" },
    },
    strict: true,
  });
  const oldPid = Number(values["old-pid"]);
  const start = values.start;
  // --old-pid 0: no old agent to wait for.
  if (!values["data-dir"] || !values.id || !/^[a-z0-9]+$/.test(values.id) || !Number.isInteger(oldPid) || oldPid < 0 || (start !== "systemd" && start !== "schtasks") || !values["agent-exe"]) {
    console.error("usage: hub _update-finish --data-dir <dir> --id <id> --old-pid <pid> --start systemd|schtasks --agent-exe <path> [--unit <name>.service]");
    return 2;
  }
  if (values.unit !== undefined && !/^[A-Za-z0-9@._-]+\.service$/.test(values.unit)) {
    console.error(`invalid --unit: ${values.unit}`);
    return 2;
  }
  const dataDir = values["data-dir"];
  const log = logTo(dataDir);
  // One helper per update: a duplicate launch (e.g. after an unclear WMI result) leaves quietly.
  const helperLock = join(dataDir, `update-helper-${values.id}.lock`);
  if (!acquireLock(helperLock)) return 2;
  try {
    return await finishUpdate(
      { dataDir, id: values.id },
      realDeps({ dataDir, start, agentExe: values["agent-exe"], unit: values.unit, oldPid: oldPid > 0 ? oldPid : null, log }),
    );
  } finally {
    releaseLock(helperLock);
  }
}

export interface UpdateCliDeps {
  /** Tests point these at a temp install; default: this process's own. */
  execPath?: string;
  os?: NodeJS.Platform;
  arch?: string;
  dataDir?: string;
}

function printCheck(check: Check): void {
  for (const f of check.files) {
    const local = f.local?.slice(0, 12) ?? "(missing)";
    console.log(`${f.dest}  here ${local}  server ${f.remote.slice(0, 12)}  ${f.local === f.remote ? "same" : "differs"}`);
  }
}

/** `hub update [--check]`: install the server's build here and restart the agent on it. */
export async function run(args: string[], deps: UpdateCliDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`${USAGE}

Compares this install with the hub server's build (/v1/dist), and installs
it: download, sha256 check against the server's SHA256SUMS, a test run,
then a swap that keeps the old files. The agent restarts on the new build;
if it doesn't send a heartbeat within 3 minutes the old files go back.
  --check   only compare`);
    return 0;
  }
  let values: { check?: boolean };
  try {
    ({ values } = parseArgs({ args, options: { check: { type: "boolean" } }, strict: true }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const os = deps.os ?? platform();
  const execPath = deps.execPath ?? process.execPath;
  const layout = installLayout(execPath, os, deps.arch ?? arch());
  if ("error" in layout) {
    console.error(`can't update this install: ${layout.error}`);
    return 1;
  }
  let serverUrl: string;
  try {
    serverUrl = resolveServerUrl();
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }

  if (values.check) {
    try {
      const check = await checkForUpdate(serverUrl, layout);
      printCheck(check);
      console.log(needsUpdate(check) ? "an update is available: run `hub update`" : "up to date");
      return 0;
    } catch (err) {
      console.error((err as Error).message);
      return 1;
    }
  }

  const dataDir = deps.dataDir ?? defaultDataDir();
  const log = logTo(dataDir);
  const lock = join(dataDir, "update.lock");
  // Before the check: an update finishing in between would leave this one with stale hashes.
  if (!acquireLock(lock)) {
    console.error("another update is under way here");
    return 1;
  }
  try {
    let check: Check;
    try {
      check = await checkForUpdate(serverUrl, layout);
    } catch (err) {
      console.error((err as Error).message);
      return 1;
    }
    printCheck(check);
    if (!needsUpdate(check)) {
      console.log("up to date");
      return 0;
    }
    const pending = readUpdateState(dataDir);
    if (pendingUpdate(pending, Date.now())) {
      console.error(`update ${pending!.id} is still waiting for its first heartbeat; try again in a few minutes`);
      return 1;
    }
    try {
      await stage(serverUrl, check);
    } catch (err) {
      console.error(`download failed, nothing changed: ${(err as Error).message}`);
      return 1;
    }
    const id = Date.now().toString(36);
    const agentExe = os === "win32" ? layout.find((f) => f.artifact.startsWith("hubw-"))!.dest : execPath;
    const isAgent = (f: { dest: string }) => samePath(f.dest, agentExe, os);
    let files: UpdateFile[];
    try {
      files = commitSwap(
        dataDir,
        check,
        id,
        Date.now(),
        (done, prev) => ({
          id,
          state: done.some(isAgent) ? "swapped" : "ok",
          at: Date.now(),
          files: done,
          // Installing by hand is deliberate: a build that failed here before may go in again.
          failed: (prev?.failed ?? []).filter((sha) => !done.some((f) => f.to === sha)),
        }),
        os,
      );
    } catch (err) {
      console.error(`install failed, nothing changed: ${(err as Error).message}`);
      return 1;
    }
    const agentChanged = files.some(isAgent);
    log(`update ${id}: installed ${files.map((f) => f.artifact).join(", ")}`);
    if (os === "linux" && unitRuns("hub-server", execPath)) {
      console.log("hub-server runs this file too: `systemctl --user restart hub-server` to put it on the new build");
    }
    if (!agentChanged) {
      cleanAfterOk(dataDir, id);
      return 0;
    }
    const start = os === "win32" ? "schtasks" : unitRuns("hub-agent", execPath) ? "systemd" : null;
    const running = os === "win32" ? agentPid(dataDir) !== null : start === "systemd";
    if (start === null || !running) {
      console.log("the agent isn't running as a service here; it runs the new build next time it starts");
      return 0;
    }
    // The rollback watch is the same detached helper the agent starts, from the old binary, so
    // it goes on if this command is interrupted.
    const oldPid = start === "systemd" ? systemdMainPid("hub-agent.service") : agentPid(dataDir);
    const mine = files.find(isAgent)!;
    const argv = [
      mine.backup ?? agentExe,
      "_update-finish",
      "--data-dir", dataDir,
      "--id", id,
      "--old-pid", String(oldPid ?? 0),
      "--start", start,
      "--agent-exe", agentExe,
      ...(start === "systemd" ? ["--unit", "hub-agent.service"] : []),
    ];
    try {
      await launchUpdateHelper(argv, start, id);
    } catch (err) {
      const problems = withStateLock(dataDir, () => {
        const undone = restore(files, id, os);
        if (!undone.length) discardFailedSwap(files, id); // the new files never ran
        const state = readUpdateState(dataDir);
        if (state?.id === id) writeUpdateState(dataDir, { ...state, state: "rolled_back", at: Date.now(), note: "helper didn't start" });
        return undone;
      });
      console.error(`the rollback watch didn't start, so the old files are back: ${(err as Error).message}${problems.length ? ` (${problems.join("; ")})` : ""}`);
      return 1;
    }
    if (start === "systemd") {
      systemctl(["reset-failed", "hub-agent.service"]);
      const r = systemctl(["restart", "hub-agent.service"]);
      if (r.status !== 0) log(`systemctl --user restart hub-agent failed: ${r.out.slice(0, 160)}`);
    } else {
      await stopWindowsAgent(oldPid, log); // the helper starts it again once this pid is gone
    }
    console.log("waiting for the agent's first heartbeat on the new build (up to 3 min); if this is interrupted, the rollback watch goes on by itself");
    return await waitForOutcome(dataDir, id);
  } finally {
    releaseLock(lock);
  }
}
