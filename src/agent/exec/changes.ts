/**
 * What an edit run leaves behind in git: its commits, what it didn't commit, and what it started from.
 * Read-only, and without fetching: "behind" is against the last fetched copy of origin's default branch.
 *
 * The run could write its folder and the worktree's own part of `.git`, and a git config names commands that
 * git runs. So the folder never says which repository it is: git is pointed at the one hub knew before the run.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import type { Preflight, RunChanges } from "../../shared/api.ts";
import { commonDirOf } from "../../shared/worktree.ts";

export type GitResult = { ok: boolean; out: string; err: string };
/** `env`: added to the environment git runs in. */
export type Git = (args: string[], env: Record<string, string>) => GitResult;

/** Nothing here may write (no index refresh) or start a file system monitor. */
const READ_ONLY_GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
export const STATUS_ARGS = [...READ_ONLY_GIT, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"];

function real(path: string): string {
  let p = resolve(path);
  try {
    p = realpathSync.native(p);
  } catch {
    // Gone: compared as it is written.
  }
  return platform() === "win32" ? p.toLowerCase() : p;
}

function textOf(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The environment that pins git to the checkout `top` of the repository at `commonDir`, whatever the files a
 * run could write say (GIT_COMMON_DIR wins over a worktree's `commondir`), or why git isn't asked.
 */
export function pinnedGit(top: string, commonDir: string): { env: Record<string, string> } | { problem: string } {
  const dotGit = join(top, ".git");
  let gitDir = dotGit;
  try {
    if (statSync(dotGit).isFile()) {
      const text = readFileSync(dotGit, "utf8");
      // A worktree names its own part of the repository; a submodule names the repository itself.
      gitDir = resolve(top, /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(text)?.[1] ?? "");
      const common = commonDirOf(text);
      if (real(gitDir) !== real(commonDir) && (!common || real(resolve(top, common)) !== real(commonDir))) return { problem: "its .git file doesn't point at the repository it was made from" };
    } else if (real(dotGit) !== real(commonDir)) return { problem: "its .git isn't the repository it was made from" };
  } catch {
    return { problem: "not a git folder" };
  }
  // A config of the worktree's own, in the part a run can write. git worktree add copies the repository's (sparse checkouts have one).
  const own = textOf(join(gitDir, "config.worktree"));
  if (own !== null && own !== textOf(join(commonDir, "config.worktree"))) return { problem: "it has a git config of its own (config.worktree)" };
  return { env: { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, GIT_WORK_TREE: top } };
}

/** How many entries `git status --porcelain` lists. */
export function countStatus(out: string): number {
  return out.split(/\r?\n/).filter(Boolean).length;
}

export interface ChangesStart {
  /** The checkout's top folder and its repository, as they were before the run. */
  top: string;
  common_dir: string;
  config: string;
  head: string;
  uncommitted: number | null;
  from: RunChanges["from"];
}

function configOf(commonDir: string): string {
  return JSON.stringify([textOf(join(commonDir, "config")), textOf(join(commonDir, "config.worktree"))]);
}

function asker(git: Git, top: string, commonDir: string): ((...args: string[]) => GitResult) | null {
  const pinned = pinnedGit(top, commonDir);
  return "problem" in pinned ? null : (...args) => git([...READ_ONLY_GIT, "-C", top, ...args], pinned.env);
}

function uncommitted(ask: (...args: string[]) => GitResult): number | null {
  const s = ask(...STATUS_ARGS.slice(READ_ONLY_GIT.length));
  return s.ok ? countStatus(s.out) : null;
}

/**
 * Taken right before the model starts. Null: not a git folder the run may edit, so there is nothing to say later.
 * `worktree`: the run's own worktree, if it has one; its working folder can be anywhere inside.
 */
export function changesStart(git: Git, worktree: string, pf: Preflight, o: { reply: boolean }): ChangesStart | null {
  if (!pf.git || (pf.strategy !== "worktree" && pf.strategy !== "in_place")) return null;
  const top = pf.strategy === "worktree" ? worktree : pf.git.top;
  const ask = asker(git, top, pf.git.common_dir);
  const head = ask?.("rev-parse", "--verify", "HEAD^{commit}");
  if (!ask || !head?.ok) return null;
  const commit = head.out.trim();
  let from: RunChanges["from"] = null;
  // A reply goes on from where its thread is; only the thread's first run started from somewhere.
  if (!o.reply) {
    const spec = pf.base?.spec;
    const ref = spec && spec !== "HEAD" ? spec : (pf.git.branch ?? "a detached HEAD");
    const named = ask("symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD");
    const main = [named.ok ? named.out.trim() : "", "origin/main", "origin/master"].find((b) => b && ask("rev-parse", "--verify", "-q", `refs/remotes/${b}^{commit}`).ok);
    const behind = main ? ask("rev-list", "--count", `${commit}..refs/remotes/${main}`) : null;
    from = { ref, commit, behind: behind?.ok ? Number(behind.out) : null, behind_ref: main ?? null };
  }
  return { top, common_dir: pf.git.common_dir, config: configOf(pf.git.common_dir), head: commit, uncommitted: pf.strategy === "in_place" ? uncommitted(ask) : null, from };
}

/** Taken once the model and all it started are gone. */
export function changesEnd(git: Git, pf: Preflight, start: ChangesStart): RunChanges {
  // In place the run may have been able to write the repository's config too: then it isn't used.
  const ask = configOf(start.common_dir) === start.config ? asker(git, start.top, start.common_dir) : null;
  const branch = ask?.("symbolic-ref", "--short", "-q", "HEAD");
  const count = ask?.("rev-list", "--count", `${start.head}..HEAD`);
  const commits = count?.ok ? Number(count.out) : null;
  const on = commits ? ask!("for-each-ref", "--count=1", "--contains", "HEAD", "--format=%(refname)", "refs/remotes") : null;
  return {
    in_place: pf.strategy === "in_place",
    commits,
    pushed: on?.ok ? on.out.trim() !== "" : null,
    branch: (branch?.ok && branch.out.trim()) || null,
    uncommitted: ask ? uncommitted(ask) : null,
    uncommitted_before: start.uncommitted,
    from: start.from,
  };
}
