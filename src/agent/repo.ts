/**
 * Repo inference: from a session's cwd, walk up to find `.git` on THIS
 * node's disk; repo = basename of that directory, or for a git worktree the
 * basename of the repository it belongs to. If cwd doesn't exist on
 * this machine (e.g. it was recorded on a different node, or was deleted),
 * fall back to basename(cwd). Cached per exact cwd string.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { commonDirOf, repoNameOf } from "../shared/worktree.ts";

export interface RepoInfo {
  repo: string;
  cwd_norm: string;
}

const cache = new Map<string, RepoInfo>();

function findGitRoot(cwd: string): string | undefined {
  let dir = resolve(cwd);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (existsSync(`${dir}/.git`)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The repository's name: a worktree's `.git` is a file that names the repository it was made from. */
function repoName(root: string): string {
  try {
    const dotGit = join(root, ".git");
    if (statSync(dotGit).isFile()) {
      const common = commonDirOf(readFileSync(dotGit, "utf8"));
      const name = common && repoNameOf(resolve(root, common));
      if (name) return name;
    }
  } catch {
    // Unreadable: the folder's own name, as for any other checkout.
  }
  return basename(root);
}

/** A folder that is gone: Claude Code keeps its worktrees in <repo>/.claude/worktrees/<name>, so that path still says which repo. */
function goneRepoName(cwd: string): string {
  return /([^\\/]+)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+/.exec(cwd)?.[1] ?? basename(cwd);
}

/** Lowercases just the drive letter and normalizes backslashes to forward slashes. */
export function normalizeCwd(cwd: string): string {
  let s = cwd.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\//.exec(s);
  if (drive) s = drive[1]!.toLowerCase() + s.slice(1);
  return s;
}

export function inferRepoInfo(cwd: string | undefined): RepoInfo | undefined {
  if (!cwd) return undefined;
  const cached = cache.get(cwd);
  if (cached) return cached;

  const root = existsSync(cwd) ? findGitRoot(cwd) : undefined;
  const repo = root ? repoName(root) : goneRepoName(cwd);
  const info: RepoInfo = { repo, cwd_norm: normalizeCwd(cwd) };
  cache.set(cwd, info);
  return info;
}

/** Test-only: clears the per-cwd cache between fixtures that reuse the same path. */
export function clearRepoCache(): void {
  cache.clear();
}
