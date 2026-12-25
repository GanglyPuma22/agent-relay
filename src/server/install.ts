import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renderSystemdUnit } from "../shared/systemd.ts";

/** Runs a command; injectable so tests never actually invoke systemctl. */
export type CommandRunner = (cmd: string, args: string[]) => void;

const defaultRunner: CommandRunner = (cmd, args) => {
  execFileSync(cmd, args, { stdio: "inherit" });
};

export interface InstallResult {
  path: string;
  contents: string;
  commands: string[];
}

interface InstallOptions {
  now?: boolean;
  runner?: CommandRunner;
  /** Overrides process.execPath; tests use this instead of the test runner's own path. */
  execPath?: string;
  /** Overrides where the unit file is written. Tests MUST set this to a temp path. */
  unitPath?: string;
}

/** The real path: ~/.config/systemd/user/hub-server.service. */
export function linuxSystemdUnitPath(): string {
  const home = process.env.HOME ?? "";
  return join(home, ".config", "systemd", "user", "hub-server.service");
}

/** Renders the `hub-server.service` systemd user unit. */
export function renderServerUnit(execPath: string): string {
  return renderSystemdUnit({
    description: "hub server",
    execStart: `${execPath} server`,
    restart: "on-failure",
    restartSec: 10,
  });
}

/**
 * Linux only: the server doesn't run on Windows. Renders + writes the systemd unit; with `now`, also
 * enables and starts it.
 */
export function installLinuxServer(options: InstallOptions = {}): InstallResult {
  const path = options.unitPath ?? linuxSystemdUnitPath();
  const execPath = options.execPath ?? process.execPath;
  const contents = renderServerUnit(execPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);

  const commands = ["systemctl --user daemon-reload", "systemctl --user enable --now hub-server"];
  if (options.now) {
    const runner = options.runner ?? defaultRunner;
    runner("systemctl", ["--user", "daemon-reload"]);
    runner("systemctl", ["--user", "enable", "--now", "hub-server"]);
  }
  return { path, contents, commands };
}
