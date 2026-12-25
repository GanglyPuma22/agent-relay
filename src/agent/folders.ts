/**
 * Looks at this machine's run folders for edits nobody committed, for `hub unfinished`. The hub names the
 * folders (work-folders.ts): the ones it never heard about, and the ones that had edits the last time, so a
 * machine with hundreds of clean ones isn't read over and over. Only `git status`, one folder at a time and
 * outside this process; nothing is committed, moved or deleted.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkFoldersReport, WorkFoldersResponse } from "../shared/api.ts";
import { takeClaudeToken } from "../shared/claude-token.ts";
import { api, HubClientError } from "../shared/client.ts";
import { countStatus, pinnedGit, STATUS_ARGS, type GitResult } from "./exec/changes.ts";
import { runEnv } from "./exec/harness.ts";
import { workRoot } from "./exec/workdir.ts";

/** A few minutes after the start, so it doesn't add to a boot, then four times a day. */
const FIRST_LOOK_MS = 5 * 60_000;
const LOOK_EVERY_MS = 6 * 60 * 60_000;
/** A machine with a long history of folders nobody looked at gets through them in one go, but not without end. */
const MAX_PASSES = 10;
const GIT_TIMEOUT_MS = 60_000;

export type AsyncGit = (args: string[], cwd: string, env: Record<string, string>) => Promise<GitResult>;
type Folder = WorkFoldersReport["folders"][number];

const RUN_ID = /^r[a-z0-9]{6}$/;

/** One folder. Gone counts as nothing left, unless every folder is (a drive that isn't there). */
export async function lookAtFolder(id: string, commonDir: string, root: string, git: AsyncGit): Promise<Folder> {
  const dir = join(root, id);
  if (!existsSync(root)) return { id, uncommitted: null, error: `${root} isn't there` };
  if (!existsSync(dir)) return { id, uncommitted: 0 };
  const pinned = pinnedGit(dir, commonDir);
  if ("problem" in pinned) return { id, uncommitted: null, error: pinned.problem };
  const s = await git(STATUS_ARGS, dir, pinned.env);
  return s.ok ? { id, uncommitted: countStatus(s.out) } : { id, uncommitted: null, error: `git status failed: ${s.err.split(/\r?\n/).pop() || "no reason given"}` };
}

export interface FoldersOptions {
  signal: AbortSignal;
  serverUrl: string;
  token: string;
  dataDir: string;
  log: (level: "info" | "error", msg: string) => void;
  /** Tests replace these. */
  root?: string;
  git?: AsyncGit;
  firstLookMs?: number;
}

function defaultGit(dataDir: string, signal: AbortSignal): AsyncGit {
  let path: string[] = [];
  try {
    path = (JSON.parse(readFileSync(join(dataDir, "config-cache.json"), "utf8")) as { node?: { run_path?: string[] } }).node?.run_path ?? [];
  } catch {
    // No cache yet: the agent's own PATH.
  }
  const env = runEnv(path);
  takeClaudeToken(env);
  return (args, cwd, pinned) =>
    new Promise((resolve) => {
      execFile("git", args, { cwd, env: { ...env, ...pinned } as NodeJS.ProcessEnv, encoding: "utf8", windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, signal }, (err, out, stderr) =>
        resolve({ ok: !err, out: String(out).trimEnd(), err: (String(stderr) || err?.message || "").trim() }),
      );
    });
}

/** One look at everything the hub wants looked at. Returns how many folders it reported. */
export async function lookAtFolders(o: FoldersOptions): Promise<number> {
  const root = o.root ?? workRoot();
  const git = o.git ?? defaultGit(o.dataDir, o.signal);
  const connection = { serverUrl: o.serverUrl, token: o.token };
  const seen = new Set<string>();
  for (let pass = 0; pass < MAX_PASSES && !o.signal.aborted; pass++) {
    const { folders: asked } = await api<WorkFoldersResponse>("GET", "/v1/work/folders", undefined, connection);
    const todo = asked.filter((f) => RUN_ID.test(f.id) && !seen.has(f.id));
    if (!todo.length) break;
    const folders: Folder[] = [];
    for (const { id, common_dir } of todo) {
      seen.add(id);
      const f = await lookAtFolder(id, common_dir, root, git);
      // Cut off by the shutdown: that says nothing about the folder.
      if (o.signal.aborted) break;
      folders.push(f);
    }
    if (folders.length) await api("POST", "/v1/work/folders", { folders } satisfies WorkFoldersReport, connection);
  }
  return seen.size;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function runFoldersLoop(o: FoldersOptions): Promise<void> {
  await sleep(o.firstLookMs ?? FIRST_LOOK_MS, o.signal);
  while (!o.signal.aborted) {
    try {
      const n = await lookAtFolders(o);
      if (n) o.log("info", `looked at ${n} run folder${n === 1 ? "" : "s"} for uncommitted edits`);
    } catch (err) {
      // A server from before this answers 404; anything else is tried again next time too.
      if (!(err instanceof HubClientError && err.status === 404)) o.log("error", (err as Error).message);
    }
    await sleep(LOOK_EVERY_MS, o.signal);
  }
}
