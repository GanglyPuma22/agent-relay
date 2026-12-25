import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directStartScript, powershellArgs, quoteWindowsArg, startWindowsAgentVerified, windowsCommandLine, wmiLaunchScript, wmiOutcome, type WindowsStartDeps } from "../src/agent/winstart.ts";
import { runFinish, waitActive } from "../src/cli/update.ts";

function deps(over: Partial<WindowsStartDeps> & { pids?: (number | null)[] } = {}) {
  let t = 0;
  const calls: string[] = [];
  let pid: number | null = 100;
  const d: WindowsStartDeps = {
    runTask: () => {
      calls.push("task");
      return { ok: true, out: "SUCCESS" };
    },
    startDirect: () => {
      calls.push("direct");
      return { ok: true, via: "exe" };
    },
    agentPid: () => pid,
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
    log: (m) => calls.push(`log ${m}`),
    ...over,
  };
  return { d, calls, setPid: (p: number | null) => (pid = p) };
}

describe("windows agent start", () => {
  test("a task run that starts a new agent is enough", async () => {
    const f = deps();
    f.d.runTask = () => {
      f.calls.push("task");
      f.setPid(200);
      return { ok: true, out: "" };
    };
    expect(await startWindowsAgentVerified(f.d, { previousPid: 100 })).toBe(true);
    expect(f.calls.filter((c) => !c.startsWith("log"))).toEqual(["task"]);
    expect(f.calls.join("\n")).toMatch(/via the hub-agent task \(pid 200\)/);
  });

  test("an ignored task run (still counted as running) falls back to a direct start", async () => {
    // A task that still counts as running: schtasks /Run exits 0, IgnoreNew drops it, no agent takes the lock.
    const f = deps();
    f.setPid(null);
    f.d.startDirect = () => {
      f.calls.push("direct");
      f.setPid(300);
      return { ok: true, via: "task-action" };
    };
    expect(await startWindowsAgentVerified(f.d, { previousPid: 100, waitMs: 5_000 })).toBe(true);
    expect(f.calls.filter((c) => !c.startsWith("log"))).toEqual(["task", "direct"]);
    expect(f.calls.join("\n")).toMatch(/succeeded but no agent took the lock/);
    expect(f.calls.join("\n")).toMatch(/fallback path \(the task's own action, outside Task Scheduler, pid 300\)/);
  });

  test("the old pid still holding the lock doesn't count as started", async () => {
    const f = deps(); // pid stays 100
    expect(await startWindowsAgentVerified(f.d, { previousPid: 100, waitMs: 1_000 })).toBe(false);
    expect(f.calls.filter((c) => !c.startsWith("log"))).toEqual(["task", "direct"]);
    expect(f.calls.join("\n")).toMatch(/Start-ScheduledTask hub-agent/);
  });

  test("a failed task run starts directly", async () => {
    const f = deps({ runTask: () => ({ ok: false, out: "ERROR: The system cannot find the file specified." }) });
    f.setPid(null);
    f.d.startDirect = () => (f.setPid(5), { ok: true, via: "exe" });
    expect(await startWindowsAgentVerified(f.d, {})).toBe(true);
    expect(f.calls.join("\n")).toMatch(/schtasks \/Run \/TN hub-agent failed \(ERROR/);
  });
});

describe("fallback failures", () => {
  test("a failed direct start still counts when another agent took the lock", async () => {
    const f = deps();
    f.d.startDirect = () => (f.setPid(77), { ok: false, via: "exe", detail: "Access denied" });
    expect(await startWindowsAgentVerified(f.d, { previousPid: 100, waitMs: 1_000 })).toBe(true);
    expect(f.calls.join("\n")).toMatch(/failed \(Access denied\), but an agent is running \(pid 77\)/);
  });

  test("a failed direct start with no agent is reported", async () => {
    const f = deps();
    f.d.startDirect = () => ({ ok: false, via: "exe", detail: "boom" });
    expect(await startWindowsAgentVerified(f.d, { previousPid: 100, waitMs: 1_000 })).toBe(false);
    expect(f.calls.join("\n")).toMatch(/fallback start of the agent \(exe\) failed: boom/);
  });

  test("the direct start runs the task's own action unless it is hubw.exe", () => {
    const sc = directStartScript("C:\\Users\\o'neil\\hub\\hubw.exe");
    expect(sc).toContain("Get-ScheduledTask -TaskName hub-agent");
    expect(sc).toContain("-ne 'hubw.exe'");
    expect(sc).toContain("'task-action'");
    expect(sc).toContain("Start-Process -FilePath 'C:\\Users\\o''neil\\hub\\hubw.exe' -ArgumentList agent");
  });
});

describe("powershell + wmi", () => {
  test("scripts go as -EncodedCommand", () => {
    const a = powershellArgs("Write-Output 'a b'");
    expect(a.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(Buffer.from(a[3]!, "base64").toString("utf16le")).toBe("Write-Output 'a b'");
  });

  test("only a clear PowerShell failure allows a second launch", () => {
    expect(wmiOutcome({ status: 0, stdout: "1234\r\n" })).toBe("ok");
    expect(wmiOutcome({ status: 1, stdout: "" })).toBe("failed");
    expect(wmiOutcome({ status: null, stdout: "", error: new Error("spawnSync powershell.exe ETIMEDOUT") })).toBe("unknown");
    expect(wmiOutcome({ status: 0, stdout: "" })).toBe("unknown");
  });

  test("a second helper for the same update leaves quietly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hub-helper-lock-"));
    writeFileSync(join(dataDir, "update-helper-abc.lock"), String(process.pid)); // held by a live hub process (this one)
    const code = await runFinish(["--data-dir", dataDir, "--id", "abc", "--old-pid", "0", "--start", "schtasks", "--agent-exe", "x.exe"]);
    expect(code).toBe(2);
    expect(existsSync(join(dataDir, "update.log"))).toBe(false); // finishUpdate never ran (it would log about the state file)
    rmSync(join(dataDir, "update-helper-abc.lock"));
    expect(await runFinish(["--data-dir", dataDir, "--id", "abc", "--old-pid", "0", "--start", "schtasks", "--agent-exe", "x.exe"])).toBe(2);
    expect(existsSync(join(dataDir, "update.log"))).toBe(true); // without the lock held, it does run
    expect(existsSync(join(dataDir, "update-helper-abc.lock"))).toBe(false); // and lets go of it
  });

  test("systemd restart waits for the unit to become active", async () => {
    let n = 0;
    let slept = 0;
    expect(await waitActive(() => ++n >= 3, async (ms) => void (slept += ms))).toBe(true);
    expect(slept).toBe(2_000);
    expect(await waitActive(() => false, async () => {}, 3)).toBe(false);
  });
});

describe("helper launch outside the agent's tree", () => {
  test("quotes like CommandLineToArgvW", () => {
    expect(quoteWindowsArg("plain")).toBe("plain");
    expect(quoteWindowsArg("C:\\Program Files\\hub\\hubw.exe")).toBe('"C:\\Program Files\\hub\\hubw.exe"');
    expect(quoteWindowsArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(quoteWindowsArg('a"b')).toBe('"a\\"b"');
    expect(quoteWindowsArg("")).toBe('""');
  });

  test("creates the helper through WMI with the full argv", () => {
    const argv = ["C:\\Users\\o'neil\\hub\\hubw.old-x.exe", "_update-finish", "--data-dir", "C:\\Users\\o'neil\\Hub Data", "--id", "x"];
    const s = wmiLaunchScript(argv, "C:\\Users\\o'neil\\hub");
    expect(s).toContain("Invoke-CimMethod -ClassName Win32_Process -MethodName Create");
    expect(s).toContain(`CommandLine='${windowsCommandLine(argv).replace(/'/g, "''")}'`);
    expect(s).toContain("CurrentDirectory='C:\\Users\\o''neil\\hub'");
    expect(windowsCommandLine(argv)).toContain('"C:\\Users\\o\'neil\\Hub Data"');
  });
});
