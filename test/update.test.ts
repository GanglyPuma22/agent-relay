import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAutoUpdater, EXIT_UPDATED, ownSystemdUnit, restartMode } from "../src/agent/autoupdate.ts";
import { acquireLock, lockSnapshot, removeStaleLock } from "../src/agent/lock.ts";
import { runAgent } from "../src/agent/daemon.ts";
import {
  backupPath,
  checkForUpdate,
  commitSwap,
  confirmUpdate,
  download,
  finishUpdate,
  installLayout,
  needsUpdate,
  parseSums,
  readUpdateState,
  removeLeftovers,
  restore,
  sha256Hex,
  stage,
  stagedPath,
  swap,
  withStateLock,
  writeUpdateState,
  type FinishDeps,
  type InstallFile,
  type UpdateFile,
  type UpdateState,
} from "../src/agent/update.ts";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { distDigest } from "../src/server/dist.ts";
import { createServer } from "../src/server/http.ts";
import { run as updateCli } from "../src/cli/update.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

const script = (label: string, exit = 0) => `#!/bin/sh\necho "hub ${label}"\nexit ${exit}\n`;

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hub-update-${prefix}-`));
}

/** A dist dir like scripts/build.ts makes: files plus SHA256SUMS. */
function writeDist(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const [name, body] of Object.entries(files).sort()) {
    writeFileSync(join(dir, name), body, { mode: 0o755 });
    lines.push(`${sha256Hex(body)}  ${name}`);
  }
  writeFileSync(join(dir, "SHA256SUMS"), lines.join("\n") + "\n");
}

function config(autoUpdate: boolean): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {}, auto_update: autoUpdate } },
  };
}

function startServer(autoUpdate = true) {
  const dir = tmp("server");
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: config(autoUpdate), configVersion: "v1", distDir, port: 0 });
  return { server, db, distDir, baseUrl: `http://127.0.0.1:${server.port}` };
}

async function enroll(db: ReturnType<typeof openDb>, baseUrl: string): Promise<string> {
  const { code } = createEnrollCode(db, "atticpc", ["search"], 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0" }) });
  return ((await res.json()) as { token: string }).token;
}

/** An install dir holding the old build at bin/hub. */
function linuxInstall(old = script("1.0.0 (old)")) {
  const dir = tmp("install");
  const exe = join(dir, "bin", "hub");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(exe, old, { mode: 0o755 });
  const layout = installLayout(exe, "linux", "x64") as InstallFile[];
  return { dir, exe, layout, dataDir: join(dir, "data") };
}

describe("installLayout", () => {
  test("linux is the one file named hub, wherever it lives; windows is hub.exe + hubw.exe side by side", () => {
    expect(installLayout("/opt/x/hub", "linux", "x64")).toEqual([{ artifact: "hub-linux-x64", dest: "/opt/x/hub" }]);
    expect("error" in (installLayout("/opt/x/hub-linux-x64", "linux", "x64") as object)).toBe(true);
    expect(installLayout("/opt/x/hub", "linux", "arm64")).toEqual([{ artifact: "hub-linux-arm64", dest: "/opt/x/hub" }]);
    const win = installLayout("/c/hub/HubW.exe", "win32", "x64") as InstallFile[];
    expect(win.map((f) => f.artifact)).toEqual(["hub-windows-x64.exe", "hubw-windows-x64.exe"]);
    expect(win.map((f) => f.dest)).toEqual(["/c/hub/hub.exe", "/c/hub/hubw.exe"]);
  });

  test("refuses source runs, unknown exe names and platforms without a build", () => {
    expect("error" in (installLayout("/usr/bin/bun", "linux", "x64") as object)).toBe(true);
    expect("error" in (installLayout("C:/x/bun.exe", "win32", "x64") as object)).toBe(true);
    expect("error" in (installLayout("C:/x/other.exe", "win32", "x64") as object)).toBe(true);
    expect("error" in (installLayout("/x/hub", "linux", "ia32") as object)).toBe(true);
    expect("error" in (installLayout("/x/hub", "darwin", "arm64") as object)).toBe(true);
  });
});

describe("sums and names", () => {
  test("parseSums reads text and binary mode lines and skips the rest", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    const m = parseSums(`${a}  hub-linux-x64\n${b} *hubw-windows-x64.exe\nnot a line\n${"c".repeat(63)}  short\n`);
    expect([...m]).toEqual([["hub-linux-x64", a], ["hubw-windows-x64.exe", b]]);
    expect(() => parseSums("nothing here\n")).toThrow(/no entries/);
  });

  test("staged and backup names keep .exe last", () => {
    expect(stagedPath("C:/h/hubw.exe")).toBe("C:/h/hubw.new.exe");
    expect(stagedPath("/x/hub")).toBe("/x/hub.new");
    expect(backupPath("C:/h/hub.exe", "abc")).toBe("C:/h/hub.old-abc.exe");
    expect(backupPath("/x/hub", "abc", "bad")).toBe("/x/hub.bad-abc");
  });

  test("ownSystemdUnit reads the unit from the cgroup path, not the user manager", () => {
    expect(ownSystemdUnit("0::/user.slice/user-1000.slice/user@1000.service/app.slice/hub-agent.service\n")).toBe("hub-agent.service");
    expect(ownSystemdUnit("0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-u12.service\n")).toBe("run-u12.service");
    expect(ownSystemdUnit("0::/user.slice/user-1000.slice/user@1000.service\n")).toBeNull();
    expect(ownSystemdUnit("0::/init.scope\n")).toBeNull();
  });

  test("restartMode: windows uses the logon task, linux only under systemd", () => {
    expect(restartMode("win32", {})).toBe("schtasks");
    expect(restartMode("linux", { INVOCATION_ID: "x" })).toBe("systemd");
    expect(restartMode("linux", {})).toBeNull();
  });
});

describe("check, stage, swap", () => {
  test("installs a differing build, keeping the old file as a backup", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)"), "hub-windows-x64.exe": "win" });
    const { exe, layout } = linuxInstall();

    const check = await checkForUpdate(baseUrl, layout);
    expect(needsUpdate(check)).toBe(true);
    expect(check.sums).toBe(sha256Hex(readFileSync(join(distDir, "SHA256SUMS"))));
    await stage(baseUrl, check);
    expect(readFileSync(stagedPath(exe), "utf8")).toBe(script("2.0.0 (new)"));

    const files = swap(check, "t1", "linux");
    expect(readFileSync(exe, "utf8")).toBe(script("2.0.0 (new)"));
    expect(readFileSync(backupPath(exe, "t1"), "utf8")).toBe(script("1.0.0 (old)"));
    expect(statSync(exe).mode & 0o111).not.toBe(0);
    expect(existsSync(stagedPath(exe))).toBe(false);
    expect(files).toEqual([{ artifact: "hub-linux-x64", dest: exe, from: sha256Hex(script("1.0.0 (old)")), to: sha256Hex(script("2.0.0 (new)")), backup: backupPath(exe, "t1") }]);

    expect(needsUpdate(await checkForUpdate(baseUrl, layout))).toBe(false);
    server.stop(true);
  });

  test("a server without this install's artifact is an error, not an update", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-windows-x64.exe": "win" });
    await expect(checkForUpdate(baseUrl, linuxInstall().layout)).rejects.toThrow(/no hub-linux-x64/);
    server.stop(true);
  });

  test("a download that doesn't match SHA256SUMS is removed", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    writeFileSync(join(distDir, "hub-linux-x64"), script("2.0.0 (half copied"));
    const { exe, layout } = linuxInstall();
    const check = await checkForUpdate(baseUrl, layout);
    await expect(stage(baseUrl, check)).rejects.toThrow(/does not match/);
    expect(existsSync(stagedPath(exe))).toBe(false);
    expect(readFileSync(exe, "utf8")).toBe(script("1.0.0 (old)"));
    server.stop(true);
  });

  test("downloads stop at the size limit", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": "x".repeat(5000) });
    const out = join(tmp("dl"), "f.new");
    await expect(download(`${baseUrl}/v1/dist/hub-linux-x64`, out, sha256Hex("x".repeat(5000)), fetch, 1000)).rejects.toThrow(/limit/);
    expect(existsSync(out)).toBe(false);
    server.stop(true);
  });

  test("a download that stalls is given up on", async () => {
    const stall = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("partial")) }), {
          headers: { "content-length": "100" },
        }),
    });
    const out = join(tmp("stall"), "f.new");
    await expect(download(`http://127.0.0.1:${stall.port}/x`, out, "0".repeat(64), fetch, 1000, 300)).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
    stall.stop(true);
  });

  test("a build that won't run here is never swapped in", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (broken)", 3) });
    const { exe, layout } = linuxInstall();
    const check = await checkForUpdate(baseUrl, layout);
    await expect(stage(baseUrl, check)).rejects.toThrow(/version exited 3/);
    expect(existsSync(stagedPath(exe))).toBe(false);
    expect(readFileSync(exe, "utf8")).toBe(script("1.0.0 (old)"));
    server.stop(true);
  });

  test("commitSwap refuses while another update awaits its heartbeat, and drops the staged files", () => {
    const { exe, dataDir } = linuxInstall();
    writeFileSync(stagedPath(exe), script("2.0.0 (new)"));
    writeUpdateState(dataDir, { id: "busy", state: "swapped", at: 5_000, files: [] });
    const check = { sums: "s", files: [{ artifact: "hub-linux-x64", dest: exe, local: "a", remote: "b" }] };
    const record = (files: UpdateFile[]): UpdateState => ({ id: "n", state: "swapped", at: 6_000, files });
    expect(() => commitSwap(dataDir, check, "n", 6_000, record, "linux")).toThrow(/busy is still waiting/);
    expect(existsSync(stagedPath(exe))).toBe(false);
    expect(readFileSync(exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(readUpdateState(dataDir)?.id).toBe("busy");
  });

  test("windows-style swap renames the old files aside and undoes the first when the second fails", () => {
    const dir = tmp("win");
    const layout = installLayout(join(dir, "hubw.exe"), "win32", "x64") as InstallFile[];
    writeFileSync(join(dir, "hub.exe"), "old cli");
    writeFileSync(join(dir, "hubw.exe"), "old agent");
    writeFileSync(join(dir, "hub.new.exe"), "new cli");
    // hubw.new.exe is missing: the second rename fails.
    const check = { sums: "s", files: layout.map((f) => ({ ...f, local: `old-${f.artifact}`, remote: `new-${f.artifact}` })) };
    expect(() => swap(check, "w1", "win32")).toThrow();
    expect(readFileSync(join(dir, "hub.exe"), "utf8")).toBe("old cli");
    expect(readFileSync(join(dir, "hubw.exe"), "utf8")).toBe("old agent");
    expect(readdirSync(dir).sort()).toEqual(["hub.bad-w1.exe", "hub.exe", "hubw.exe"]);

    writeFileSync(join(dir, "hub.new.exe"), "new cli");
    writeFileSync(join(dir, "hubw.new.exe"), "new agent");
    const files = swap(check, "w2", "win32");
    expect(readFileSync(join(dir, "hubw.exe"), "utf8")).toBe("new agent");
    expect(readFileSync(join(dir, "hubw.old-w2.exe"), "utf8")).toBe("old agent");
    expect(restore(files, "w2", "win32")).toEqual([]);
    expect(readFileSync(join(dir, "hubw.exe"), "utf8")).toBe("old agent");
    expect(readFileSync(join(dir, "hubw.bad-w2.exe"), "utf8")).toBe("new agent");
    expect(readFileSync(join(dir, "hub.exe"), "utf8")).toBe("old cli");
  });
});

describe("confirm and finish", () => {
  function swapped(dataDir: string, exe: string, id = "u2") {
    const files = [{ artifact: "hub-linux-x64", dest: exe, from: sha256Hex("old"), to: sha256Hex(readFileSync(exe)), backup: backupPath(exe, id) }];
    writeUpdateState(dataDir, { id, state: "swapped", at: 1, files, failed: ["f".repeat(64)] });
    return files;
  }

  test("the new agent confirms its own build and clears earlier leftovers, keeping this update's backup", async () => {
    const { dir, exe, dataDir } = linuxInstall(script("2.0.0 (new)"));
    for (const n of ["hub.old-u1", "hub.bad-u1", "hub.new", "hub.old-u2", "hubx.old-u1"]) writeFileSync(join(dir, "bin", n), "x");
    swapped(dataDir, exe);
    expect(await confirmUpdate(dataDir, exe, "linux")).toBe("u2");
    expect(readUpdateState(dataDir)?.state).toBe("ok");
    expect(readUpdateState(dataDir)?.failed).toEqual(["f".repeat(64)]);
    // A fresh .new may be another update's download in progress.
    expect(readdirSync(join(dir, "bin")).sort()).toEqual(["hub", "hub.new", "hub.old-u2", "hubx.old-u1"]);
    const old = (Date.now() - 2 * 3_600_000) / 1000;
    utimesSync(join(dir, "bin", "hub.new"), old, old);
    removeLeftovers(readUpdateState(dataDir)!);
    expect(readdirSync(join(dir, "bin")).sort()).toEqual(["hub", "hub.old-u2", "hubx.old-u1"]);
    expect(await confirmUpdate(dataDir, exe, "linux")).toBeNull(); // already ok
  });

  test("a binary that isn't the update's doesn't confirm it", async () => {
    const { exe, dataDir } = linuxInstall(script("2.0.0 (new)"));
    swapped(dataDir, exe);
    writeFileSync(exe, script("1.0.0 (old, put back)"));
    expect(await confirmUpdate(dataDir, exe, "linux")).toBeNull();
    expect(readUpdateState(dataDir)?.state).toBe("swapped");
  });

  test("a rollback that lands while the new agent hashes its exe wins over the confirm", async () => {
    const { exe, dataDir } = linuxInstall("x".repeat(20 * 1024 * 1024)); // big enough that hashing yields
    swapped(dataDir, exe);
    const confirming = confirmUpdate(dataDir, exe, "linux");
    const rolled = { ...readUpdateState(dataDir)!, state: "rolled_back" as const, failed: ["r".repeat(64)] };
    writeUpdateState(dataDir, rolled);
    expect(await confirming).toBeNull();
    expect(readUpdateState(dataDir)).toEqual(rolled);
  });

  test("confirms against the build this process runs, not whatever is at the path now", async () => {
    const { exe, dataDir } = linuxInstall(script("2.0.0 (new)"));
    swapped(dataDir, exe);
    expect(await confirmUpdate(dataDir, exe, "linux", sha256Hex(script("1.0.0 (old, still running)")))).toBeNull();
    expect(readUpdateState(dataDir)?.state).toBe("swapped");
    expect(await confirmUpdate(dataDir, exe, "linux", sha256Hex(script("2.0.0 (new)")))).toBe("u2");
  });

  test("the update and agent locks: a live pid holds, a dead one or a long-empty file doesn't, a fresh empty one does", () => {
    const dir = tmp("plock");
    const lock = join(dir, "x.lock");
    writeFileSync(lock, String(process.pid));
    expect(acquireLock(lock)).toBe(false);
    writeFileSync(lock, "999999999");
    expect(acquireLock(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    writeFileSync(lock, "");
    expect(acquireLock(lock)).toBe(false); // its creator hasn't written the pid yet
    const old = (Date.now() - 10_000) / 1000;
    utimesSync(lock, old, old);
    expect(acquireLock(lock)).toBe(true);
  });

  test("a stale lock is removed only if it is still the one judged stale, and one taker at a time", () => {
    const dir = tmp("stale");
    const lock = join(dir, "x.lock");
    writeFileSync(lock, "999999999");
    const seen = lockSnapshot(lock)!;
    // Another taker removed it and made its own meanwhile.
    rmSync(lock);
    writeFileSync(lock, String(process.pid));
    removeStaleLock(lock, seen);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    // Still the stale one, but another taker holds the guard.
    writeFileSync(lock, "999999999");
    const stale = lockSnapshot(lock)!;
    writeFileSync(`${lock}.takeover`, "");
    removeStaleLock(lock, stale);
    expect(existsSync(lock)).toBe(true);
    // A guard left by a crash expires; then the stale lock goes.
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(`${lock}.takeover`, old, old);
    removeStaleLock(lock, stale); // clears the old guard
    removeStaleLock(lock, stale);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.takeover`)).toBe(false);
  });

  test("the state lock waits for its holder, and takes over one left by a crash", () => {
    const dataDir = tmp("lock");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "update-state.lock"), "");
    expect(() => withStateLock(dataDir, () => 1, 200)).toThrow(/locked/);
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(join(dataDir, "update-state.lock"), old, old);
    expect(withStateLock(dataDir, () => 2, 200)).toBe(2);
    expect(existsSync(join(dataDir, "update-state.lock"))).toBe(false);
  });

  function fakeDeps(over: Partial<FinishDeps> = {}) {
    let t = 0;
    const calls: string[] = [];
    const deps: FinishDeps = {
      oldAlive: () => false,
      startAgent: () => calls.push("start"),
      restartAgent: () => calls.push("restart"),
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
      log: (m) => calls.push(`log ${m}`),
      ...over,
    };
    return { deps, calls, at: () => t };
  }

  test("waits for the old agent, starts the new one, and stops when it confirms", async () => {
    const { exe, dataDir } = linuxInstall(script("2.0.0 (new)"));
    swapped(dataDir, exe);
    let alive = 3;
    const f = fakeDeps({
      oldAlive: () => alive-- > 0,
      startAgent: () => {
        f.calls.push("start");
        expect(alive).toBeLessThan(0); // only once the old one is gone
        void confirmUpdate(dataDir, exe, "linux");
      },
    });
    expect(await finishUpdate({ dataDir, id: "u2", os: "linux", pollMs: 100 }, f.deps)).toBe(0);
    expect(f.calls.filter((c) => !c.startsWith("log"))).toEqual(["start"]);
  });

  test("rolls back when the new agent never sends a heartbeat, and remembers the build", async () => {
    const { exe, dataDir } = linuxInstall(script("1.0.0 (old)"));
    // Make the real swap: old -> backup, new in place.
    writeFileSync(stagedPath(exe), script("2.0.0 (new)"), { mode: 0o755 });
    const files = swap({ sums: "s", files: [{ artifact: "hub-linux-x64", dest: exe, local: sha256Hex(script("1.0.0 (old)")), remote: sha256Hex(script("2.0.0 (new)")) }] }, "u3", "linux");
    writeUpdateState(dataDir, { id: "u3", state: "swapped", at: 1, files });
    const f = fakeDeps();
    expect(await finishUpdate({ dataDir, id: "u3", os: "linux", confirmMs: 10_000, pollMs: 1000 }, f.deps)).toBe(1);
    expect(f.at()).toBeGreaterThanOrEqual(10_000);
    expect(readFileSync(exe, "utf8")).toBe(script("1.0.0 (old)"));
    const state = readUpdateState(dataDir)!;
    expect(state.state).toBe("rolled_back");
    expect(state.failed).toEqual([sha256Hex(script("2.0.0 (new)"))]);
    expect(f.calls.filter((c) => !c.startsWith("log"))).toEqual(["start", "restart"]);
  });

  test("restarts the agent on the restored files even when the rollback can't be recorded", async () => {
    const { exe, dataDir } = linuxInstall(script("1.0.0 (old)"));
    writeFileSync(stagedPath(exe), script("2.0.0 (new)"), { mode: 0o755 });
    const files = swap({ sums: "s", files: [{ artifact: "hub-linux-x64", dest: exe, local: sha256Hex(script("1.0.0 (old)")), remote: sha256Hex(script("2.0.0 (new)")) }] }, "u4", "linux");
    writeUpdateState(dataDir, { id: "u4", state: "swapped", at: 1, files });
    mkdirSync(join(dataDir, `update-state.json.tmp-${process.pid}`)); // the rollback's write fails
    const f = fakeDeps();
    expect(await finishUpdate({ dataDir, id: "u4", os: "linux", confirmMs: 1000, pollMs: 500 }, f.deps)).toBe(1);
    expect(readFileSync(exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(f.calls.filter((c) => !c.startsWith("log"))).toEqual(["start", "restart"]);
    expect(f.calls.join("\n")).toMatch(/couldn't record the rollback/);
  });

  test("after a rollback, starts the old agent again and logs whether it came up", async () => {
    const { exe, dataDir } = linuxInstall(script("1.0.0 (old)"));
    writeFileSync(stagedPath(exe), script("2.0.0 (new)"), { mode: 0o755 });
    const files = swap({ sums: "s", files: [{ artifact: "hub-linux-x64", dest: exe, local: sha256Hex(script("1.0.0 (old)")), remote: sha256Hex(script("2.0.0 (new)")) }] }, "u5", "linux");
    writeUpdateState(dataDir, { id: "u5", state: "swapped", at: 1, files });
    const f = fakeDeps({
      restartAgent: async () => {
        f.calls.push("restart");
        expect(readFileSync(exe, "utf8")).toBe(script("1.0.0 (old)")); // on the restored files
        return true;
      },
    });
    expect(await finishUpdate({ dataDir, id: "u5", os: "linux", confirmMs: 1000, pollMs: 500 }, f.deps)).toBe(1);
    const log = f.calls.join("\n");
    expect(log).toMatch(/u5: starting the agent again on the old build/);
    expect(log).toMatch(/u5: the old agent is running again/);
  });

  test("says so when the old agent can't be confirmed after a rollback", async () => {
    const { exe, dataDir } = linuxInstall(script("1.0.0 (old)"));
    writeFileSync(stagedPath(exe), script("2.0.0 (new)"), { mode: 0o755 });
    const files = swap({ sums: "s", files: [{ artifact: "hub-linux-x64", dest: exe, local: sha256Hex(script("1.0.0 (old)")), remote: sha256Hex(script("2.0.0 (new)")) }] }, "u6", "linux");
    writeUpdateState(dataDir, { id: "u6", state: "swapped", at: 1, files });
    const f = fakeDeps({ restartAgent: async () => false });
    expect(await finishUpdate({ dataDir, id: "u6", os: "linux", confirmMs: 1000, pollMs: 500 }, f.deps)).toBe(1);
    expect(f.calls.join("\n")).toMatch(/couldn't confirm the old agent is running again/);
  });

  test("leaves a state file that describes another update alone", async () => {
    const { exe, dataDir } = linuxInstall(script("2.0.0 (new)"));
    swapped(dataDir, exe, "other");
    const f = fakeDeps();
    expect(await finishUpdate({ dataDir, id: "u9", os: "linux", pollMs: 100 }, f.deps)).toBe(2);
    expect(readFileSync(exe, "utf8")).toBe(script("2.0.0 (new)"));
    expect(f.calls).not.toContain("restart");
  });
});

describe("auto-updater", () => {
  function updater(baseUrl: string, install: ReturnType<typeof linuxInstall>, over: Partial<Parameters<typeof createAutoUpdater>[0]> = {}) {
    const logs: string[] = [];
    const helpers: string[][] = [];
    const exits: number[] = [];
    let t = 1_000_000;
    const u = createAutoUpdater({
      serverUrl: baseUrl,
      dataDir: install.dataDir,
      execPath: install.exe,
      os: "linux",
      arch: "x64",
      restart: "systemd",
      exit: (c) => exits.push(c),
      log: (level, m) => logs.push(`${level} ${m}`),
      now: () => t,
      launchHelper: async (argv) => {
        helpers.push(argv);
      },
      unit: "hubt-agent.service",
      ...over,
    });
    return { u, logs, helpers, exits, advance: (ms: number) => (t += ms) };
  }

  test("installs a new build, starts the helper from the old binary, and exits for systemd to restart", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    const a = updater(baseUrl, install);
    a.u.offer("sums1");
    await a.u.idle();
    expect(readFileSync(install.exe, "utf8")).toBe(script("2.0.0 (new)"));
    expect(a.exits).toEqual([EXIT_UPDATED]);
    const state = readUpdateState(install.dataDir)!;
    expect(state.state).toBe("swapped");
    const argv = a.helpers[0]!;
    expect(argv[0]).toBe(backupPath(install.exe, state.id));
    expect(readFileSync(argv[0]!, "utf8")).toBe(script("1.0.0 (old)"));
    expect(argv.slice(1)).toEqual(["_update-finish", "--data-dir", install.dataDir, "--id", state.id, "--old-pid", String(process.pid), "--start", "systemd", "--agent-exe", install.exe, "--unit", "hubt-agent.service"]);
    a.u.offer("sums1");
    await a.u.idle();
    expect(a.helpers.length).toBe(1);
    server.stop(true);
  });

  test("nothing to do when this install already matches", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("1.0.0 (old)") });
    const install = linuxInstall();
    let fetches = 0;
    const a = updater(baseUrl, install, { fetchImpl: (url, init) => (fetches++, fetch(url, init)) });
    a.u.offer("same");
    await a.u.idle();
    expect(a.exits).toEqual([]);
    expect(readUpdateState(install.dataDir)).toBeNull();
    // The same build on the next heartbeats: no new fetch or hashing.
    a.u.offer("same");
    await a.u.idle();
    expect(fetches).toBe(1);
    a.u.offer("next");
    await a.u.idle();
    expect(fetches).toBe(2);
    server.stop(true);
  });

  test("never installs again by itself a build that failed its heartbeat here", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    writeUpdateState(install.dataDir, { id: "old", state: "rolled_back", at: 1, files: [], failed: [sha256Hex(script("2.0.0 (new)"))] });
    const a = updater(baseUrl, install);
    a.u.offer("bad");
    await a.u.idle();
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(a.exits).toEqual([]);
    expect(a.logs.join("\n")).toMatch(/failed here before/);
    server.stop(true);
  });

  test("waits while an earlier update waits for its first heartbeat; a stale record doesn't block", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    let fetches = 0;
    const a = updater(baseUrl, install, { fetchImpl: (url, init) => (fetches++, fetch(url, init)) });
    writeUpdateState(install.dataDir, { id: "busy", state: "swapped", at: 1_000_000 - 60_000, files: [] });
    a.u.offer("p");
    await a.u.idle();
    expect(fetches).toBe(1); // SHA256SUMS only, no download
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(a.logs.join("\n")).toMatch(/update busy is still waiting/);
    writeUpdateState(install.dataDir, { id: "busy", state: "swapped", at: 1, files: [] });
    a.advance(5 * 60_000);
    a.u.offer("p");
    await a.u.idle();
    expect(readFileSync(install.exe, "utf8")).toBe(script("2.0.0 (new)"));
    server.stop(true);
  });

  test("a failed download is retried later, not on every heartbeat", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    writeFileSync(join(distDir, "hub-linux-x64"), "truncated");
    const install = linuxInstall();
    let fetches = 0;
    const a = updater(baseUrl, install, { fetchImpl: (url, init) => (fetches++, fetch(url, init)) });
    a.u.offer("s");
    await a.u.idle();
    expect(fetches).toBe(2);
    a.u.offer("s");
    await a.u.idle();
    expect(fetches).toBe(2);
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    a.advance(5 * 60_000);
    a.u.offer("s");
    await a.u.idle();
    expect(readFileSync(install.exe, "utf8")).toBe(script("2.0.0 (new)"));
    server.stop(true);
  });

  test("windows: a helper that won't start puts the old files back and the agent stays", async () => {
    const { server, distDir, baseUrl } = startServer();
    const dir = tmp("winauto");
    writeFileSync(join(dir, "hub.exe"), "old cli");
    writeFileSync(join(dir, "hubw.exe"), "old agent");
    writeDist(distDir, { "hub-windows-x64.exe": "new cli", "hubw-windows-x64.exe": "new agent" });
    const install = { dir, exe: join(dir, "hubw.exe"), layout: [], dataDir: join(dir, "data") };
    const a = updater(baseUrl, install, {
      os: "win32",
      restart: "schtasks",
      smoke: () => {},
      launchHelper: async () => {
        throw new Error("spawn EACCES");
      },
    });
    a.u.offer("w");
    await a.u.idle();
    expect(a.exits).toEqual([]);
    expect(readFileSync(join(dir, "hubw.exe"), "utf8")).toBe("old agent");
    expect(readFileSync(join(dir, "hub.exe"), "utf8")).toBe("old cli");
    expect(readUpdateState(install.dataDir)?.state).toBe("rolled_back");
    // The new files never ran: nothing of them is kept to pile up over retries.
    expect(readdirSync(dir).filter((n) => n.endsWith(".exe")).sort()).toEqual(["hub.exe", "hubw.exe"]);
    server.stop(true);
  });

  test("systemd: a helper that won't start puts the old file back and the agent stays", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    const a = updater(baseUrl, install, {
      launchHelper: async () => {
        throw new Error("systemd-run failed");
      },
    });
    a.u.offer("h");
    await a.u.idle();
    expect(a.exits).toEqual([]);
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(readUpdateState(install.dataDir)?.state).toBe("rolled_back");
    expect(readUpdateState(install.dataDir)?.failed ?? []).toEqual([]); // not the build's fault: retried later
    expect(a.logs.join("\n")).toMatch(/helper didn't start.*next try in 5 min/);
    server.stop(true);
  });

  test("a swap it can't record is undone", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    mkdirSync(join(install.dataDir, "update-state.json"), { recursive: true }); // the write fails
    const a = updater(baseUrl, install);
    a.u.offer("r");
    await a.u.idle();
    expect(a.exits).toEqual([]);
    expect(a.helpers).toEqual([]);
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    server.stop(true);
  });

  test("windows: when only hub.exe changed the agent keeps running", async () => {
    const { server, distDir, baseUrl } = startServer();
    const dir = tmp("wincli");
    writeFileSync(join(dir, "hub.exe"), "old cli");
    writeFileSync(join(dir, "hubw.exe"), "same agent");
    writeFileSync(join(dir, "hub.old-early.exe"), "an earlier update's backup");
    writeFileSync(join(dir, "hubw.old-early.exe"), "may still be running a supervisor");
    writeDist(distDir, { "hub-windows-x64.exe": "new cli", "hubw-windows-x64.exe": "same agent" });
    const install = { dir, exe: join(dir, "hubw.exe"), layout: [], dataDir: join(dir, "data") };
    const a = updater(baseUrl, install, { os: "win32", restart: "schtasks", smoke: () => {} });
    a.u.offer("c");
    await a.u.idle();
    expect(a.exits).toEqual([]);
    expect(a.helpers).toEqual([]);
    expect(readFileSync(join(dir, "hub.exe"), "utf8")).toBe("new cli");
    const state = readUpdateState(install.dataDir)!;
    expect(state.state).toBe("ok");
    // An earlier update's backup goes; this one's stays, and the agent's files aren't touched.
    expect(readdirSync(dir).sort()).toEqual(["data", `hub.old-${state.id}.exe`, "hub.exe", "hubw.exe", "hubw.old-early.exe"].sort());
    server.stop(true);
  });

  test("stop() cancels a download in progress and installs nothing", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    let downloading = false;
    const a = updater(baseUrl, install, {
      fetchImpl: async (url, init) => {
        if (url.endsWith("/SHA256SUMS")) return fetch(url, init);
        downloading = true;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("#!/bin/sh\n"));
            init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")));
          },
        });
        return new Response(body);
      },
    });
    a.u.offer("d");
    for (let i = 0; i < 100 && !downloading; i++) await Bun.sleep(10);
    expect(downloading).toBe(true);
    await a.u.stop();
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(existsSync(stagedPath(install.exe))).toBe(false);
    expect(a.exits).toEqual([]);
    a.u.offer("d2"); // stopped: no new attempts
    await a.u.idle();
    expect(readUpdateState(install.dataDir)).toBeNull();
    server.stop(true);
  });

  test("stop() lets a swap that started finish through the helper's launch", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let launching = false;
    const a = updater(baseUrl, install, {
      launchHelper: async () => {
        launching = true;
        await gate;
      },
    });
    a.u.offer("l");
    for (let i = 0; i < 200 && !launching; i++) await Bun.sleep(10);
    expect(launching).toBe(true);
    let stopped = false;
    const stopping = a.u.stop().then(() => (stopped = true));
    await Bun.sleep(50);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(a.exits).toEqual([EXIT_UPDATED]);
    expect(readUpdateState(install.dataDir)?.state).toBe("swapped");
    server.stop(true);
  });

  test("an agent nothing would restart doesn't update itself", async () => {
    const install = linuxInstall();
    let fetches = 0;
    const a = updater("http://127.0.0.1:1", install, { restart: null, fetchImpl: async () => (fetches++, new Response("")) });
    a.u.offer("x");
    a.u.offer("x");
    await a.u.idle();
    expect(fetches).toBe(0);
    expect(a.logs.filter((l) => l.includes("hub update")).length).toBe(1);
  });
});

describe("server and agent loop", () => {
  test("heartbeats carry dist_sums only for auto_update nodes with a dist", async () => {
    for (const auto of [true, false]) {
      const { server, db, distDir, baseUrl } = startServer(auto);
      const token = await enroll(db, baseUrl);
      const beat = async () =>
        (await (await fetch(`${baseUrl}/v1/heartbeat`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ agent_version: "t", os: "linux", hostname: "h" }) })).json()) as { dist_sums?: string };
      expect((await beat()).dist_sums).toBeUndefined();
      writeDist(distDir, { "hub-linux-x64": "a" });
      expect((await beat()).dist_sums).toBe(auto ? sha256Hex(readFileSync(join(distDir, "SHA256SUMS"))) : undefined);
      server.stop(true);
    }
  });

  test("distDigest follows the file, even a replacement of the same size and mtime", () => {
    const dir = tmp("digest");
    expect(distDigest(dir)).toBeNull();
    const sums = join(dir, "SHA256SUMS");
    const t = Math.floor(Date.now() / 1000) - 100; // whole seconds, so setting it again is exact
    writeDist(dir, { a: "1" });
    utimesSync(sums, t, t);
    const first = distDigest(dir);
    const before = statSync(sums);
    writeDist(dir, { a: "2" });
    utimesSync(sums, t, t);
    expect([statSync(sums).size, statSync(sums).mtimeMs]).toEqual([before.size, before.mtimeMs]);
    expect(distDigest(dir)).not.toBe(first);
  });

  test("the agent installs the build its heartbeat names, then exits for the restart", async () => {
    const { server, db, distDir, baseUrl } = startServer(true);
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const token = await enroll(db, baseUrl);
    const install = linuxInstall();
    const helpers: string[][] = [];
    const code = await runAgent({
      signal: new AbortController().signal,
      serverUrl: baseUrl,
      token,
      dataDir: install.dataDir,
      intervalMs: 50,
      jobs: false,
      ingestPost: async () => ({ ok: true, accepted: 0 }) as never,
      autoUpdate: { execPath: install.exe, os: "linux", arch: "x64", restart: "systemd", launchHelper: async (argv) => void helpers.push(argv) },
    });
    expect(code).toBe(EXIT_UPDATED);
    expect(helpers.length).toBe(1);
    expect(readFileSync(install.exe, "utf8")).toBe(script("2.0.0 (new)"));

    // The restarted agent (same file, now the new build) confirms on its first heartbeat.
    const stop = new AbortController();
    const second = runAgent({
      signal: stop.signal,
      serverUrl: baseUrl,
      token,
      dataDir: install.dataDir,
      intervalMs: 50,
      jobs: false,
      ingestPost: async () => ({ ok: true, accepted: 0 }) as never,
      autoUpdate: { execPath: install.exe, os: "linux", arch: "x64", restart: "systemd", launchHelper: async (argv) => void helpers.push(argv) },
    });
    for (let i = 0; i < 40 && readUpdateState(install.dataDir)?.state !== "ok"; i++) await Bun.sleep(50);
    stop.abort();
    expect(await second).toBe(0);
    expect(readUpdateState(install.dataDir)?.state).toBe("ok");
    expect(helpers.length).toBe(1);
    const node = db.query("SELECT agent_version FROM nodes WHERE name = 'atticpc'").get() as { agent_version: string };
    expect(node.agent_version).toMatch(/^\S+ \(\S+\)$/);
    server.stop(true);
  }, 20_000);

  test("shutdown doesn't wait forever on an ingest POST that hangs", async () => {
    const dir = tmp("stuck");
    const home = join(dir, "claude");
    cpSync(join(import.meta.dir, "fixtures", "claude-2.1.x"), home, { recursive: true });
    const db = openDb(join(dir, "hub.sqlite"));
    migrate(db, MIGRATIONS);
    const cfg: HubConfig = { ...config(false), nodes: { atticpc: { os: "linux", harnesses: { claude: { home } } } }, ingest: { backfill_days: 36500 } } as HubConfig;
    const server = createServer({ db, config: cfg, configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const token = await enroll(db, baseUrl);
    let posting = false;
    const stop = new AbortController();
    const agent = runAgent({
      signal: stop.signal,
      serverUrl: baseUrl,
      token,
      dataDir: join(dir, "data"),
      intervalMs: 50,
      ingestIntervalMs: 50,
      jobs: false,
      shutdownWaitMs: 300,
      ingestPost: () => {
        posting = true;
        return new Promise(() => {}); // never answers
      },
    });
    for (let i = 0; i < 100 && !posting; i++) await Bun.sleep(20);
    expect(posting).toBe(true);
    const t0 = Date.now();
    stop.abort();
    expect(await agent).toBe(0);
    expect(Date.now() - t0).toBeLessThan(3_000);
    server.stop(true);
  }, 20_000);

  test("a confirm that fails is tried again on the next heartbeat", async () => {
    const { server, db, baseUrl } = startServer(false);
    const token = await enroll(db, baseUrl);
    const install = linuxInstall(script("2.0.0 (new)"));
    writeUpdateState(install.dataDir, {
      id: "c1",
      state: "swapped",
      at: 1,
      files: [{ artifact: "hub-linux-x64", dest: install.exe, from: "o", to: sha256Hex(script("2.0.0 (new)")), backup: null }],
    });
    const blocker = join(install.dataDir, `update-state.json.tmp-${process.pid}`);
    mkdirSync(blocker); // the first confirm's write fails
    const stop = new AbortController();
    const agent = runAgent({
      signal: stop.signal,
      serverUrl: baseUrl,
      token,
      dataDir: install.dataDir,
      intervalMs: 50,
      jobs: false,
      ingestPost: async () => ({ ok: true, accepted: 0 }) as never,
      autoUpdate: { execPath: install.exe, os: "linux", arch: "x64", restart: "systemd" },
    });
    await Bun.sleep(200);
    expect(readUpdateState(install.dataDir)?.state).toBe("swapped");
    rmSync(blocker, { recursive: true });
    for (let i = 0; i < 40 && readUpdateState(install.dataDir)?.state !== "ok"; i++) await Bun.sleep(50);
    stop.abort();
    await agent;
    expect(readUpdateState(install.dataDir)?.state).toBe("ok");
    server.stop(true);
  }, 20_000);
});

describe("hub update", () => {
  async function withHubUrl<T>(url: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.HUB_URL;
    process.env.HUB_URL = url;
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.HUB_URL;
      else process.env.HUB_URL = prev;
    }
  }

  test("--check only compares; an install swaps and records it for the next agent start", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    const deps = { execPath: install.exe, os: "linux" as const, arch: "x64", dataDir: install.dataDir };
    await withHubUrl(baseUrl, async () => {
      expect(await updateCli(["--check"], deps)).toBe(0);
      expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
      expect(await updateCli([], deps)).toBe(0);
    });
    expect(readFileSync(install.exe, "utf8")).toBe(script("2.0.0 (new)"));
    const state = readUpdateState(install.dataDir)!;
    expect(state.state).toBe("swapped");
    expect(readFileSync(state.files[0]!.backup!, "utf8")).toBe(script("1.0.0 (old)"));
    await withHubUrl(baseUrl, async () => expect(await updateCli([], deps)).toBe(0)); // up to date
    expect(readUpdateState(install.dataDir)!.id).toBe(state.id);
    server.stop(true);
  });

  test("refuses while another update holds the lock or awaits its heartbeat, and undoes a swap it can't record", async () => {
    const { server, distDir, baseUrl } = startServer();
    writeDist(distDir, { "hub-linux-x64": script("2.0.0 (new)") });
    const install = linuxInstall();
    const deps = { execPath: install.exe, os: "linux" as const, arch: "x64", dataDir: install.dataDir };
    mkdirSync(install.dataDir, { recursive: true });
    writeFileSync(join(install.dataDir, "update.lock"), String(process.pid));
    await withHubUrl(baseUrl, async () => expect(await updateCli([], deps)).toBe(1));
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    rmSync(join(install.dataDir, "update.lock"));
    writeUpdateState(install.dataDir, { id: "busy", state: "swapped", at: Date.now(), files: [] });
    await withHubUrl(baseUrl, async () => expect(await updateCli([], deps)).toBe(1)); // an update awaits its heartbeat
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    rmSync(join(install.dataDir, "update-state.json"));
    mkdirSync(join(install.dataDir, "update-state.json"));
    await withHubUrl(baseUrl, async () => expect(await updateCli([], deps)).toBe(1));
    expect(readFileSync(install.exe, "utf8")).toBe(script("1.0.0 (old)"));
    expect(await updateCli(["--bogus"], deps)).toBe(2);
    server.stop(true);
  });
});
