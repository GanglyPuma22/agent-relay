/**
 * Where a dispatched run works. No repo: a fresh scratch dir. A `readonly`
 * repo: the repo itself (the server forces the read profile). A `worktree`
 * repo: a new git worktree on branch hub/<id>, so the run never touches the
 * checkout the owner works in. A reply reuses its thread's dir (and worktree).
 * A repo run with --base gets its worktree from the preflight instead (preflight.ts).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JobSpec } from "../../shared/api.ts";
import { expandPath } from "./harness.ts";
import { CHECKOUT_TIMEOUT_MS } from "./spool.ts";

export function workRoot(): string {
  return process.env.HUB_WORK_DIR ?? join(homedir(), "hub-work");
}

export class WorkdirError extends Error {}

const RUN_ID = /^r[a-z0-9]{6}$/;

/** `env`: the run's environment (its PATH has run_path), for git and the repo's hooks. */
export function prepareWorkdir(job: JobSpec, root = workRoot(), env?: NodeJS.ProcessEnv): { cwd: string; branch?: string } {
  // A reply works where its thread started (hub/<thread's first run>).
  const dirId = job.resume ? job.resume.workdir_id : job.id;
  if (!RUN_ID.test(dirId)) throw new WorkdirError(`invalid workdir id ${dirId}`);
  if (!job.repo) {
    const cwd = join(root, dirId);
    mkdirSync(cwd, { recursive: true });
    return { cwd };
  }
  if (!job.repo_path) throw new WorkdirError(`repo ${job.repo} has no path on this node`);
  const repoPath = expandPath(job.repo_path);
  if (!existsSync(repoPath)) throw new WorkdirError(`repo ${job.repo}: ${repoPath} does not exist on this node`);
  if (job.repo_policy === "readonly") {
    // The hub never sends this; checked here too since the run would work in the real checkout.
    if (job.profile === "edit") throw new WorkdirError(`repo ${job.repo} is read-only here; refusing a ${job.profile} run`);
    return { cwd: repoPath };
  }

  const cwd = join(root, dirId);
  const branch = `hub/${dirId}`;
  if (existsSync(join(cwd, ".git"))) return { cwd, branch }; // a restarted supervisor, or a reply
  if (job.resume) throw new WorkdirError(`the worktree of thread ${dirId} (${cwd}) is gone; start a new run instead`);
  mkdirSync(root, { recursive: true });
  const res = spawnSync("git", ["-C", repoPath, "worktree", "add", "-b", branch, cwd, "HEAD"], {
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: CHECKOUT_TIMEOUT_MS,
  });
  if (res.status !== 0) {
    const why = (res.stderr || res.error?.message || `exit ${res.status}`).trim().split(/\r?\n/).pop();
    throw new WorkdirError(`git worktree add failed for ${job.repo}: ${why}`);
  }
  return { cwd, branch };
}
