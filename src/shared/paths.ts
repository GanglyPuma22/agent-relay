import { chmodSync, mkdirSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

/**
 * Directory for hub's own config (hub.yaml, node.json, secrets.env).
 * Overridable via HUB_CONFIG_DIR (tests use this instead of touching
 * the real ~/.config/hub or %APPDATA%\hub).
 */
export function configDir(): string {
  if (process.env.HUB_CONFIG_DIR) return process.env.HUB_CONFIG_DIR;
  if (platform() === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "hub");
  }
  return join(homedir(), ".config", "hub");
}

/**
 * Directory for hub's mutable data (sqlite db, dist artifacts, lock/log
 * files). Overridable via HUB_DATA_DIR (tests use this).
 */
export function dataDir(): string {
  if (process.env.HUB_DATA_DIR) return process.env.HUB_DATA_DIR;
  if (platform() === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(localAppData, "hub");
  }
  return join(homedir(), ".local", "share", "hub");
}

/**
 * Makes hub's data folder and closes it to this machine's other users: every session's text is in it, and
 * SQLite and the logs create their files with the user's ordinary mode. A folder of someone else's stays as
 * it is. On Windows it lies in the user's own profile, which others can't read.
 */
export function privateDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform() === "win32") return;
  try {
    const mode = statSync(dir).mode & 0o777;
    if (mode & 0o077) chmodSync(dir, mode & 0o700);
  } catch (err) {
    console.error(`hub: other users of this machine may be able to read ${dir}: ${(err as Error).message}`);
  }
}
