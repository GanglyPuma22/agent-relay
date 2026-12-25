import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "../shared/paths.ts";
import { renderSystemdUnit } from "../shared/systemd.ts";

/** Runs a command; injectable so tests never actually invoke systemctl/schtasks. */
export type CommandRunner = (cmd: string, args: string[]) => void;

const defaultRunner: CommandRunner = (cmd, args) => {
  execFileSync(cmd, args, { stdio: "inherit" });
};

export interface InstallResult {
  /** Path to the rendered unit file (linux) or task XML (windows). */
  path: string;
  contents: string;
  /** The commands that were (or would be) run to activate the install. */
  commands: string[];
}

interface InstallOptions {
  now?: boolean;
  runner?: CommandRunner;
  /** Overrides process.execPath; tests use this instead of the test runner's own path. */
  execPath?: string;
  /**
   * Overrides where the unit/task-XML file is written. Tests MUST set
   * this to a temp path — the default is the real, live location
   * (~/.config/systemd/user/... or <configDir>/hub-agent-task.xml).
   */
  unitPath?: string;
}

/** Renders the `hub-agent.service` systemd user unit. Exit 77 (token revoked) never restarts. */
export function renderAgentUnit(execPath: string): string {
  return renderSystemdUnit({
    description: "hub agent",
    execStart: `${execPath} agent`,
    restart: "on-failure",
    restartSec: 10,
    restartPreventExitStatus: 77,
  });
}

/** Renders + writes the linux systemd unit; with `now`, also enables and starts it. */
export function installLinuxAgent(options: InstallOptions = {}): InstallResult {
  const path = options.unitPath ?? linuxSystemdUnitPath();
  const execPath = options.execPath ?? process.execPath;
  const contents = renderAgentUnit(execPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);

  const commands = ["systemctl --user daemon-reload", "systemctl --user enable --now hub-agent"];
  if (options.now) {
    const runner = options.runner ?? defaultRunner;
    runner("systemctl", ["--user", "daemon-reload"]);
    runner("systemctl", ["--user", "enable", "--now", "hub-agent"]);
  }
  return { path, contents, commands };
}

/** The real path (~/.config/systemd/user/hub-agent.service), independent of HUB_CONFIG_DIR. */
export function linuxSystemdUnitPath(): string {
  const home = process.env.HOME ?? "";
  return join(home, ".config", "systemd", "user", "hub-agent.service");
}

export function windowsTaskXmlPath(): string {
  return join(configDir(), "hub-agent-task.xml");
}

/**
 * Renders the "at log on" Task Scheduler XML: runs hidden, as the
 * current user's interactive token at least privilege, restarting on
 * failure. The action points at `hubw.exe` (the console-less sibling
 * of the current, presumably `hub.exe`, executable).
 */
export function renderAgentTaskXml(options: { execPath: string; userId: string }): string {
  const hubwPath = xmlEscape(join(dirname(options.execPath), "hubw.exe"));
  const userId = xmlEscape(options.userId);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>hub agent</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${userId}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${userId}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${hubwPath}</Command>
      <Arguments>agent</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** UTF-16LE with a leading BOM, since schtasks refuses XML without one. */
export function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

/** Renders + writes the Task Scheduler XML; with `now`, also registers and starts the task. */
export function installWindowsAgent(options: InstallOptions = {}): InstallResult {
  const path = options.unitPath ?? windowsTaskXmlPath();
  const execPath = options.execPath ?? process.execPath;
  const user = process.env.USERNAME ?? process.env.USER ?? "";
  // DOMAIN\user is the form Task Scheduler resolves reliably (local and Microsoft accounts).
  const userId = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  const contents = renderAgentTaskXml({ execPath, userId });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodeUtf16LeWithBom(contents));

  const commands = [
    `schtasks /Create /TN hub-agent /XML ${path} /F`,
    "schtasks /Run /TN hub-agent",
  ];
  if (options.now) {
    const runner = options.runner ?? defaultRunner;
    runner("schtasks", ["/Create", "/TN", "hub-agent", "/XML", path, "/F"]);
    runner("schtasks", ["/Run", "/TN", "hub-agent"]);
  }
  return { path, contents, commands };
}
