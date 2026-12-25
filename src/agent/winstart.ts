/**
 * Starting the Windows agent from the update helper.
 *
 * The hub-agent logon task uses MultipleInstancesPolicy=IgnoreNew, so
 * `schtasks /Run` exits 0 but does nothing while Task Scheduler still counts
 * an instance as running. That happens whenever the task's action outlives
 * the agent: e.g. a PowerShell wrapper doing `Start-Process ... -Wait`, which
 * in Windows PowerShell waits for the whole process tree, helper included.
 * So the helper runs outside the agent's process tree (see
 * `wmiLaunchScript`), and every start is checked against the agent lock and
 * falls back to starting the exe directly.
 */

/** Quotes one argument the way CommandLineToArgvW reads it back. */
export function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes++;
      continue;
    }
    if (ch === '"') {
      out += "\\".repeat(slashes * 2 + 1) + '"';
    } else {
      out += "\\".repeat(slashes) + ch;
    }
    slashes = 0;
  }
  return out + "\\".repeat(slashes * 2) + '"';
}

export function windowsCommandLine(argv: string[]): string {
  return argv.map(quoteWindowsArg).join(" ");
}

/**
 * A PowerShell script that starts argv through WMI (Win32_Process.Create).
 * The process is created by the WMI service, so it is in neither the caller's
 * process tree nor its job object: whatever waits on the agent (Task
 * Scheduler, a `Start-Process -Wait` wrapper) stops waiting when the agent
 * exits. Prints the new pid; exits 1 on failure.
 */
export function wmiLaunchScript(argv: string[], cwd?: string): string {
  // Run through powershellArgs (-EncodedCommand).
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const args = [`CommandLine=${ps(windowsCommandLine(argv))}`];
  if (cwd) args.push(`CurrentDirectory=${ps(cwd)}`);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{${args.join("; ")}}`,
    "if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine('Win32_Process.Create returned ' + $r.ReturnValue); exit 1 }",
    "$r.ProcessId",
  ].join("; ");
}

/** PowerShell arguments that pass the script as -EncodedCommand (UTF-16LE base64), so no quoting can break it. */
export function powershellArgs(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/**
 * What a WMI launch did: "ok" (a pid came back), "failed" (PowerShell ran and
 * exited non-zero before creating anything), or "unknown" (timed out, killed,
 * or didn't run: a helper may exist, so starting a second one is unsafe).
 */
export function wmiOutcome(res: { status: number | null; stdout?: string | null; error?: unknown }): "ok" | "failed" | "unknown" {
  if (res.status === 0 && /^\s*\d+\s*$/.test(res.stdout ?? "")) return "ok";
  if (typeof res.status === "number" && res.status !== 0 && !res.error) return "failed";
  return "unknown";
}

/**
 * Starts the agent the way the hub-agent task would: runs the task's own
 * action (Execute + Arguments + WorkingDirectory) when it is something other
 * than hubw.exe itself (a wrapper that sets up the environment), else the agent
 * exe. Prints "task-action" or "exe" to say which.
 */
export function directStartScript(agentExe: string): string {
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$a = $null",
    "try { $a = (Get-ScheduledTask -TaskName hub-agent -ErrorAction Stop).Actions | Select-Object -First 1 } catch {}",
    "if ($a -and $a.Execute -and ((Split-Path -Leaf $a.Execute) -ne 'hubw.exe')) {",
    "  $p = @{ FilePath = $a.Execute; WindowStyle = 'Hidden' }",
    "  if ($a.Arguments) { $p.ArgumentList = $a.Arguments }",
    "  if ($a.WorkingDirectory) { $p.WorkingDirectory = $a.WorkingDirectory }",
    "  Start-Process @p; 'task-action'",
    "} else {",
    `  Start-Process -FilePath ${q(agentExe)} -ArgumentList agent -WindowStyle Hidden; 'exe'`,
    "}",
  ].join("\n");
}

export interface WindowsStartDeps {
  /** `schtasks /Run /TN hub-agent`; ok is its exit status, which says nothing about whether the agent started. */
  runTask: () => { ok: boolean; out: string };
  /** Starts the agent without Task Scheduler (its action, or the exe); which way it went, or an error. */
  startDirect: () => { ok: boolean; via: string; detail?: string };
  /** The live agent's pid from its lock file. */
  agentPid: () => number | null;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (msg: string) => void;
}

/**
 * Starts the agent via the logon task and waits for a new agent to take the
 * lock; if none does, starts the exe directly and waits again. Returns
 * whether an agent other than `previousPid` is running.
 */
export async function startWindowsAgentVerified(
  deps: WindowsStartDeps,
  opts: { previousPid?: number | null; waitMs?: number; pollMs?: number; what?: string } = {},
): Promise<boolean> {
  const waitMs = opts.waitMs ?? 20_000;
  const pollMs = opts.pollMs ?? 500;
  const what = opts.what ?? "the agent";
  const prev = opts.previousPid ?? null;
  const up = async (): Promise<number | null> => {
    const by = deps.now() + waitMs;
    for (;;) {
      const pid = deps.agentPid();
      if (pid !== null && pid !== prev) return pid;
      if (deps.now() >= by) return null;
      await deps.sleep(pollMs);
    }
  };

  const task = deps.runTask();
  if (task.ok) {
    const pid = await up();
    if (pid !== null) {
      deps.log(`started ${what} via the hub-agent task (pid ${pid})`);
      return true;
    }
    deps.log(
      `schtasks /Run /TN hub-agent succeeded but no agent took the lock in ${Math.round(waitMs / 1000)} s ` +
        "(Task Scheduler ignores a run while it still counts the task as running); starting it directly",
    );
  } else {
    deps.log(`schtasks /Run /TN hub-agent failed (${task.out.trim().slice(0, 160)}); starting ${what} directly`);
  }
  const direct = deps.startDirect();
  if (!direct.ok) {
    // Something else (a late task run, RestartOnFailure) may have started one meanwhile.
    const other = deps.agentPid();
    if (other !== null && other !== prev) {
      deps.log(`fallback start of ${what} (${direct.via}) failed (${direct.detail ?? "?"}), but an agent is running (pid ${other})`);
      return true;
    }
    deps.log(`fallback start of ${what} (${direct.via}) failed: ${direct.detail ?? "?"}; run Start-ScheduledTask hub-agent`);
    return false;
  }
  const pid = await up();
  if (pid !== null) {
    deps.log(`started ${what} by the fallback path (${direct.via === "task-action" ? "the task's own action, outside Task Scheduler" : "the agent exe"}, pid ${pid})`);
    return true;
  }
  deps.log(`${what} didn't take the lock in ${Math.round(waitMs / 1000)} s after a direct start; run Start-ScheduledTask hub-agent`);
  return false;
}
