/**
 * Directory listing for the claude and codex adapters' discover().
 *
 * Plain node:fs readdir, not Bun.Glob: discover() runs for the whole life
 * of the agent, and Glob.scanSync leaked memory on every call up to Bun
 * 1.3.12. On Windows that was about 0.45 MB of commit per scan. The build now
 * requires a Bun without that leak, and this stays as the cheaper listing.
 *
 * The rules match what the globs did: regular files and real directories
 * only (a symlink is neither followed nor listed), and names starting with
 * "." are skipped.
 */
import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";

function entries(dir: string, onError?: (dir: string, err: NodeJS.ErrnoException) => void): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    onError?.(dir, err as NodeJS.ErrnoException);
    return []; // gone or unreadable since the caller saw it: nothing to list
  }
}

/** Paths of the sub-directories of `dir`. */
export function listDirs(dir: string): string[] {
  const out: string[] = [];
  for (const e of entries(dir)) {
    if (e.isDirectory() && !e.name.startsWith(".")) out.push(join(dir, e.name));
  }
  return out;
}

/** Paths of the files in `dir` whose name passes `match`. */
export function listFiles(dir: string, match: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const e of entries(dir)) {
    if (e.isFile() && !e.name.startsWith(".") && match(e.name)) out.push(join(dir, e.name));
  }
  return out;
}

/**
 * Paths of the files under `root`, at any depth down to `maxDepth` directories, whose name passes `match`.
 * `onError` hears of each folder that couldn't be listed, whose files are therefore missing from the result.
 */
export function walkFiles(
  root: string,
  match: (name: string) => boolean,
  maxDepth = 8,
  skipDir?: (name: string) => boolean,
  onError?: (dir: string, err: NodeJS.ErrnoException) => void,
): string[] {
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    for (const e of entries(dir, onError)) {
      if (e.name.startsWith(".")) continue;
      if (e.isFile()) {
        if (match(e.name)) out.push(join(dir, e.name));
      } else if (e.isDirectory() && depth < maxDepth && !skipDir?.(e.name)) {
        visit(join(dir, e.name), depth + 1);
      }
    }
  };
  visit(root, 0);
  return out;
}
