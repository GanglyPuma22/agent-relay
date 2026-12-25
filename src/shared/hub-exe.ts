import { existsSync } from "node:fs";
import { basename, dirname, win32 } from "node:path";

/**
 * The hub CLI executable this process belongs to, or undefined when running from source under bun
 * (`bun src/main.ts`: there is no single hub binary to point at). On Windows the agent runs as
 * hubw.exe (no console); the console build hub.exe next to it is the one agents should call.
 */
export function hubExecutable(execPath: string = process.execPath, os: NodeJS.Platform = process.platform, exists: (p: string) => boolean = existsSync): string | undefined {
  const name = os === "win32" ? win32.basename(execPath) : basename(execPath);
  if (/^bun(\.exe)?$/i.test(name)) return undefined;
  if (os === "win32" && /^hubw\.exe$/i.test(name)) {
    const cli = win32.join(win32.dirname(execPath), "hub.exe");
    return exists(cli) ? cli : execPath;
  }
  return execPath;
}

/** The folder holding the hub executable (see hubExecutable), for a child's PATH. */
export function hubExecutableDir(execPath: string = process.execPath, os: NodeJS.Platform = process.platform): string | undefined {
  const exe = hubExecutable(execPath, os, () => true);
  if (!exe) return undefined;
  return os === "win32" ? win32.dirname(exe) : dirname(exe);
}
