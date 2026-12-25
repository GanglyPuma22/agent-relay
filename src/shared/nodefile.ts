import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { configDir } from "./paths.ts";

/** Contents of <configDir>/node.json: how this node reaches the hub server. */
export interface NodeFile {
  server_url: string;
  node: string;
  token: string;
}

/** Runs a command; injectable so tests never actually invoke icacls. */
export type CommandRunner = (cmd: string, args: string[]) => void;

const defaultRunner: CommandRunner = (cmd, args) => {
  execFileSync(cmd, args, { stdio: "ignore" });
};

export function nodeFilePath(): string {
  return join(configDir(), "node.json");
}

/** Reads node.json, or undefined if it doesn't exist yet. */
export function readNodeFile(): NodeFile | undefined {
  const path = nodeFilePath();
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as NodeFile;
}

/**
 * Writes node.json. Refuses to overwrite an existing file unless
 * `force` is set. On linux the file is chmod 0600; on windows the
 * (injectable) runner is used to lock ACLs down to the current user via
 * `icacls <file> /inheritance:r /grant:r <USERNAME>:F`.
 */
export function writeNodeFile(
  data: NodeFile,
  options: { force?: boolean; runner?: CommandRunner } = {},
): void {
  const path = nodeFilePath();
  if (existsSync(path) && !options.force) {
    throw new Error(`${path} already exists (use --force to overwrite)`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeOwnerOnly(path, JSON.stringify(data, null, 2) + "\n", options.runner);
}

/** Writes a file only its owner can read (see writeNodeFile). It is locked down while still empty: Windows ignores the mode. */
export function writeOwnerOnly(path: string, text: string, runner: CommandRunner = defaultRunner): void {
  const had = existsSync(path);
  if (!had) writeFileSync(path, "", { mode: 0o600 });
  try {
    if (platform() === "win32") {
      const user = process.env.USERNAME || process.env.USER || "";
      runner("icacls", [path, "/inheritance:r", "/grant:r", `${user}:F`]);
    } else {
      chmodSync(path, 0o600);
    }
  } catch (err) {
    if (!had) rmSync(path, { force: true });
    throw err;
  }
  writeFileSync(path, text);
}
