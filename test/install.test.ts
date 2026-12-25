import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeUtf16LeWithBom,
  installLinuxAgent,
  installWindowsAgent,
  renderAgentTaskXml,
} from "../src/agent/install.ts";
import { installLinuxServer } from "../src/server/install.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "hub-install-test-"));
}

describe("agent install (linux)", () => {
  test("renders a systemd unit with the expected ExecStart and restart policy", () => {
    const unitPath = join(tempDir(), "hub-agent.service");
    const result = installLinuxAgent({ execPath: "/opt/hub/hub-linux-x64", unitPath });
    expect(existsSync(unitPath)).toBe(true);
    const contents = readFileSync(unitPath, "utf8");
    expect(contents).toContain("ExecStart=/opt/hub/hub-linux-x64 agent");
    expect(contents).toContain("Restart=on-failure");
    expect(contents).toContain("RestartSec=10");
    expect(contents).toContain("RestartPreventExitStatus=77");
    expect(result.contents).toBe(contents);
  });

  test("--now calls the injected runner with the expected commands, never the real systemctl", () => {
    const unitPath = join(tempDir(), "hub-agent.service");
    const calls: { cmd: string; args: string[] }[] = [];
    installLinuxAgent({
      execPath: "/opt/hub/hub-linux-x64",
      unitPath,
      now: true,
      runner: (cmd, args) => calls.push({ cmd, args }),
    });
    expect(calls).toEqual([
      { cmd: "systemctl", args: ["--user", "daemon-reload"] },
      { cmd: "systemctl", args: ["--user", "enable", "--now", "hub-agent"] },
    ]);
  });

  test("without --now, no runner is invoked", () => {
    const unitPath = join(tempDir(), "hub-agent.service");
    let called = false;
    installLinuxAgent({
      execPath: "/opt/hub/hub-linux-x64",
      unitPath,
      runner: () => {
        called = true;
      },
    });
    expect(called).toBe(false);
  });
});

describe("server install (linux)", () => {
  test("renders hub-server.service", () => {
    const unitPath = join(tempDir(), "hub-server.service");
    installLinuxServer({ execPath: "/opt/hub/hub-linux-x64", unitPath });
    const contents = readFileSync(unitPath, "utf8");
    expect(contents).toContain("ExecStart=/opt/hub/hub-linux-x64 server");
    expect(contents).not.toContain("RestartPreventExitStatus");
  });

  test("--now calls the injected runner for hub-server", () => {
    const unitPath = join(tempDir(), "hub-server.service");
    const calls: { cmd: string; args: string[] }[] = [];
    installLinuxServer({
      execPath: "/opt/hub/hub-linux-x64",
      unitPath,
      now: true,
      runner: (cmd, args) => calls.push({ cmd, args }),
    });
    expect(calls).toEqual([
      { cmd: "systemctl", args: ["--user", "daemon-reload"] },
      { cmd: "systemctl", args: ["--user", "enable", "--now", "hub-server"] },
    ]);
  });
});

describe("agent install (windows)", () => {
  test("Task Scheduler XML contains the required elements and is UTF-16LE with BOM", () => {
    const unitPath = join(tempDir(), "hub-agent-task.xml");
    const result = installWindowsAgent({
      execPath: "C:\\Program Files\\hub\\hub-windows-x64.exe",
      unitPath,
    });
    const raw = readFileSync(unitPath);
    expect(raw[0]).toBe(0xff);
    expect(raw[1]).toBe(0xfe);
    const text = raw.subarray(2).toString("utf16le");
    expect(text).toContain("LeastPrivilege");
    expect(text).toContain("InteractiveToken");
    expect(text).toContain("<Hidden>true</Hidden>");
    expect(text).toContain("hubw.exe");
    expect(text).toContain("<Arguments>agent</Arguments>");
    expect(text).toContain("<Interval>PT1M</Interval>");
    expect(text).toContain("<Count>999</Count>");
    expect(text).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(result.contents).toBe(text);
  });

  test("--now calls the injected runner with the expected schtasks commands", () => {
    const unitPath = join(tempDir(), "hub-agent-task.xml");
    const calls: { cmd: string; args: string[] }[] = [];
    installWindowsAgent({
      execPath: "C:\\hub\\hub-windows-x64.exe",
      unitPath,
      now: true,
      runner: (cmd, args) => calls.push({ cmd, args }),
    });
    expect(calls).toEqual([
      { cmd: "schtasks", args: ["/Create", "/TN", "hub-agent", "/XML", unitPath, "/F"] },
      { cmd: "schtasks", args: ["/Run", "/TN", "hub-agent"] },
    ]);
  });
});

describe("encodeUtf16LeWithBom", () => {
  test("round-trips text", () => {
    const buf = encodeUtf16LeWithBom("hello");
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xfe);
    expect(buf.subarray(2).toString("utf16le")).toBe("hello");
  });
});

describe("renderAgentTaskXml escaping", () => {
  test("escapes XML metacharacters in the user id and path", () => {
    const xml = renderAgentTaskXml({ execPath: "/opt/R&D/hub.exe", userId: "LAPTOP\\a<b>" });
    expect(xml).toContain("R&amp;D");
    expect(xml).toContain("a&lt;b&gt;");
    expect(xml).not.toContain("R&D");
  });
});
