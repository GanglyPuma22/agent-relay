/**
 * `hub runs clean`: this machine's run folders (<work root>/<thread>, kept after a run so a reply can
 * continue in them) that can go. Listing never deletes anything: it saves what it found as a plan.
 * Only `--delete <plan>` removes, and only what that plan listed, each re-checked just before; every
 * removal is logged before it happens (what it was, its size and contents) to <data>/clean/log.jsonl.
 *
 * A worktree goes with `git worktree remove` (no --force: git refuses one with changes) and its
 * hub/<thread> branch stays in the repo, so its commits do too (a detached HEAD gets a ref first).
 * A scratch folder is deleted outright. While a folder goes, the hub holds its thread so no reply
 * can start in it, and afterwards refuses replies to it.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { isAbsolute, join, parse, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { workRoot } from "../agent/exec/workdir.ts";
import type { ThreadInfo, ThreadsResponse } from "../shared/api.ts";
import { api } from "../shared/client.ts";
import { readNodeFile } from "../shared/nodefile.ts";
import { dataDir } from "../shared/paths.ts";
import { formatLocalTime } from "./search.ts";

export const CLEAN_USAGE =
  "usage: hub runs clean [--older-than <age>] [--json]\n" +
  "       hub runs clean --delete <plan> [--json]\n" +
  "       hub runs clean --history [--json]\n" +
  "  Lists this machine's run folders whose thread finished more than --older-than ago (default 7d; e.g. 12h, 30d)\n" +
  "  and saves them as a plan; nothing is deleted. --delete <plan> removes exactly what that plan listed (re-checked\n" +
  "  first), logging each removal before it happens. Worktree branches stay in their repo. --history shows the log.";

const RUN_ID = /^r[a-z0-9]{6}$/;
const PLAN_ID = /^[a-z0-9]{6}$/;
/** Where a scratch folder is moved to be deleted: `.removing-<run>` in the work root. */
const ASIDE = /^\.removing-(r[a-z0-9]{6})$/;
const DEFAULT_OLDER_THAN_MS = 7 * 24 * 3600_000;
/** A plan is a decision about what was there when it was made; after a day, list again. */
export const PLAN_TTL_MS = 24 * 3600_000;
/** How many of a scratch folder's files the log names (all of them are counted). */
const LOG_MAX_FILES = 1000;
const WALK_MAX_ENTRIES = 200_000;

export type GitRunner = (args: string[], cwd?: string) => { ok: boolean; out: string; err: string };

export interface CleanDeps {
  root?: string;
  dataDir?: string;
  node?: string;
  now?: () => number;
  threads?: (ids: string[]) => Promise<Record<string, ThreadInfo | null>>;
  /** Holds the thread on the hub while its folder is checked (no reply can start); throws when it can't be held. */
  reserve?: (id: string) => Promise<ThreadInfo>;
  /** Right before deleting: the hub marks the folder removed (replies refused for good), if the thread's last
   * run is still `lastRunId`; throws when it won't. `token` names this close. */
  close?: (id: string, lastRunId: string, token: string) => Promise<void>;
  /** Ends a hold; with `reopenToken`, also undoes that close (nothing was deleted after all) if no other has
   * closed the thread since. Resolves to whether it reopened. */
  release?: (id: string, reopenToken?: string) => Promise<boolean>;
  git?: GitRunner;
  /** Deletes a scratch folder (tests make it fail partway). */
  remove?: (path: string) => void;
  /** Entries a folder may have and still be taken stock of (tests lower it). */
  maxEntries?: number;
}

export interface Folder {
  run: string;
  path: string;
  kind: "scratch" | "worktree";
  bytes: number;
  files: number;
  /** Every path's type, size and modified time, hashed: a folder that changed after the plan isn't removed. */
  fingerprint: string;
  /** A scratch folder holding its own git repository (its history goes with it). */
  own_repo?: boolean;
  branch?: string;
  head?: string;
  git_common_dir?: string;
  title?: string;
  repo?: string | null;
  last_state?: string;
  last_activity?: number;
  /** Idle for this long, by the hub's clock. */
  idle_ms?: number;
}

export interface Kept {
  name: string;
  path: string;
  reason: string;
}

export interface Plan {
  id: string;
  created_at: number;
  node: string;
  root: string;
  older_than_ms: number;
  folders: Folder[];
}

function defaultGit(args: string[], cwd?: string): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr || r.error?.message || "").trim() };
}

async function defaultThreads(ids: string[]): Promise<Record<string, ThreadInfo | null>> {
  const out: Record<string, ThreadInfo | null> = {};
  for (let i = 0; i < ids.length; i += 500) {
    Object.assign(out, (await api<ThreadsResponse>("POST", "/v1/runs/threads", { ids: ids.slice(i, i + 500) })).threads);
  }
  return out;
}

function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

function resolved(deps: CleanDeps) {
  return {
    // The real path: a symlinked work root is judged (and cleaned) as what it points at.
    root: realPath(resolve(deps.root ?? workRoot())),
    data: join(deps.dataDir ?? dataDir(), "clean"),
    node: "node" in deps ? deps.node : readNodeFile()?.node,
    now: deps.now ?? Date.now,
    threads: deps.threads ?? defaultThreads,
    reserve: deps.reserve ?? ((id: string) => api<ThreadInfo>("POST", "/v1/runs/threads/reserve", { id })),
    close:
      deps.close ??
      (async (id: string, lastRunId: string, token: string) => void (await api("POST", "/v1/runs/threads/close", { id, last_run_id: lastRunId, close_token: token }))),
    release:
      deps.release ??
      (async (id: string, reopenToken?: string) =>
        (await api<ThreadInfo & { reopened: boolean }>("POST", "/v1/runs/threads/release", { id, ...(reopenToken ? { close_token: reopenToken } : {}) })).reopened),
    git: deps.git ?? defaultGit,
    remove: deps.remove ?? ((path: string) => rmSync(path, { recursive: true, maxRetries: 3 })),
    maxEntries: deps.maxEntries ?? WALK_MAX_ENTRIES,
  };
}

/** "12h" / "7d" / "30m" in ms, or undefined. */
export function parseAge(s: string): number | undefined {
  const m = /^(\d{1,5})(m|h|d)$/.exec(s.trim());
  if (!m) return undefined;
  return Number(m[1]) * { m: 60_000, h: 3600_000, d: 24 * 3600_000 }[m[2] as "m" | "h" | "d"];
}

function samePath(a: string, b: string): boolean {
  return platform() === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Never clean a drive root, a home folder or a folder holding one, whatever HUB_WORK_DIR says (or links to). */
function checkRoot(root: string): void {
  const rel = relative(root, realPath(resolve(homedir())));
  const holdsHome = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (holdsHome || samePath(root, parse(root).root)) {
    throw new Error(`refusing to clean ${root}: the work root can't be a drive root, a home folder or a folder holding one`);
  }
}

/**
 * Files and bytes under `dir` (symlinks counted, never followed), a fingerprint of every path's type,
 * size and modified time, and with `list` the first files' paths and sizes. `truncated`: too many
 * entries to take stock of; `error`: a part couldn't be read; `mount`: a part (or `dir` itself, ".")
 * is a mount point (in each case the counts are partial).
 */
function measure(
  dir: string,
  opts: { skip?: string; list?: boolean; max?: number } = {},
): { bytes: number; files: number; listed: [string, number][]; truncated: boolean; error?: string; mount?: string; fingerprint: string } {
  const out: { bytes: number; files: number; listed: [string, number][]; truncated: boolean; error?: string; mount?: string; fingerprint: string } = {
    bytes: 0,
    files: 0,
    listed: [],
    truncated: false,
    fingerprint: "",
  };
  let dev;
  try {
    dev = lstatSync(dir).dev;
  } catch (err) {
    out.error = `.: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`;
    return out;
  }
  const mounted = mountUnder(dir);
  if (mounted.error) {
    out.error = mounted.error;
    return out;
  }
  if (mounted.at) {
    out.mount = mounted.at;
    return out;
  }
  const lines: string[] = [];
  const stack = [dir];
  let seen = 0;
  while (stack.length) {
    const d = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(d);
    } catch (err) {
      // A part that can't be listed can't be accounted for: the folder isn't taken stock of.
      out.error = `${relative(dir, d) || "."}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`;
      return out;
    }
    for (const name of names) {
      if (d === dir && name === opts.skip) continue;
      if (++seen > (opts.max ?? WALK_MAX_ENTRIES)) {
        out.truncated = true;
        return out;
      }
      const p = join(d, name);
      let st;
      try {
        st = lstatSync(p);
      } catch (err) {
        out.error = `${relative(dir, p)}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`;
        return out;
      }
      const rel = relative(dir, p);
      if (st.dev !== dev) {
        // Never into another filesystem: it isn't the run's to delete (where there's no mount table to ask).
        out.mount = rel;
        return out;
      }
      if (st.isDirectory()) {
        lines.push(`d\0${rel}`);
        stack.push(p);
        continue;
      }
      out.files++;
      out.bytes += st.size;
      lines.push(`${st.isSymbolicLink() ? "l" : "f"}\0${rel}\0${st.size}\0${st.mtimeMs}`);
      if (opts.list && out.listed.length < LOG_MAX_FILES) out.listed.push([rel, st.size]);
    }
  }
  out.fingerprint = createHash("sha256").update(lines.sort().join("\n")).digest("hex");
  return out;
}

/**
 * The first mount point at or under `dir` ("." for `dir` itself), relative to it. Linux reads its mount
 * table, which shows bind mounts of the same filesystem too (their st.dev is the same); a table that
 * can't be read is an error, so nothing is deleted without it. Elsewhere, st.dev is all there is.
 */
function mountUnder(dir: string): { at?: string; error?: string } {
  if (platform() !== "linux") return {};
  let table: string;
  try {
    table = readFileSync("/proc/self/mountinfo", "utf8");
  } catch (err) {
    return { error: `the mount table: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}` };
  }
  for (const line of table.split("\n")) {
    const field = line.split(" ")[4];
    if (!field) continue;
    // Spaces, tabs, newlines and backslashes in a mount point are octal escapes (\040 ...).
    const point = field.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    if (point === dir) return { at: "." };
    if (point.startsWith(`${dir}/`)) return { at: relative(dir, point) };
  }
  return {};
}

function mountReason(at: string): string {
  return at === "." ? "it's a mount point (left alone)" : `${at} is a mount point (left alone)`;
}

/** Whether a run folder may go, and what it is. Re-run just before a removal. */
function inspect(
  r: ReturnType<typeof resolved>,
  run: string,
  thread: ThreadInfo | null | undefined,
  olderThanMs: number,
): Folder | { reason: string } {
  const path = join(r.root, run);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return { reason: "gone" };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { reason: "not a folder (left alone)" };
  if (st.dev !== lstatSync(r.root).dev) return { reason: mountReason(".") };
  if (!thread) return { reason: "no thread on this hub starts with this run (left alone)" };
  if (thread.target_node !== r.node) return { reason: `a ${thread.target_node} run, not this machine's` };
  if (thread.active) return { reason: `its thread is still going (${thread.last_run_id} ${thread.last_state})` };
  // The hub's clock, not this machine's: a clock running ahead mustn't make a fresh thread look old.
  if (thread.idle_ms < olderThanMs) return { reason: `last active ${formatAge(thread.idle_ms)} ago` };
  const meta = { title: thread.title, repo: thread.repo, last_state: thread.last_state, last_activity: thread.last_activity, idle_ms: thread.idle_ms };
  let dotGit;
  try {
    dotGit = lstatSync(join(path, ".git"));
  } catch {
    dotGit = null;
  }
  const tooMany = { reason: `over ${r.maxEntries.toLocaleString("en-US")} entries, too many to take stock of (left alone)` };
  if (dotGit?.isFile()) {
    // Untracked files spelled out, whatever the repo's status.showUntrackedFiles says.
    const status = r.git(["-C", path, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
    if (!status.ok) return { reason: `git status failed (${status.err.split(/\r?\n/).pop()})` };
    const changes = status.out.split(/\r?\n/).filter(Boolean).length;
    if (changes) return { reason: `${changes} uncommitted change${changes === 1 ? "" : "s"}` };
    const common = r.git(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const head = r.git(["-C", path, "rev-parse", "HEAD"]);
    if (!common.ok || !head.ok) return { reason: "couldn't read its git state" };
    const branch = r.git(["-C", path, "symbolic-ref", "--short", "-q", "HEAD"]);
    const m = measure(path, { skip: ".git", max: r.maxEntries });
    if (m.truncated) return tooMany;
    if (m.error) return { reason: `couldn't read all of it (${m.error}) (left alone)` };
    if (m.mount) return { reason: mountReason(m.mount) };
    return {
      run,
      path,
      kind: "worktree",
      bytes: m.bytes,
      files: m.files,
      fingerprint: m.fingerprint,
      branch: branch.ok && branch.out ? branch.out : undefined,
      head: head.out,
      git_common_dir: common.out,
      ...meta,
    };
  }
  const m = measure(path, { max: r.maxEntries });
  if (m.truncated) return tooMany;
  if (m.error) return { reason: `couldn't read all of it (${m.error}) (left alone)` };
  if (m.mount) return { reason: mountReason(m.mount) };
  return { run, path, kind: "scratch", bytes: m.bytes, files: m.files, fingerprint: m.fingerprint, ...(dotGit?.isDirectory() ? { own_repo: true } : {}), ...meta };
}

/** What can go and what stays (and why), without touching anything. */
export async function scan(olderThanMs: number, deps: CleanDeps = {}): Promise<{ root: string; node: string; folders: Folder[]; kept: Kept[] }> {
  const r = resolved(deps);
  if (!r.node) throw new Error("this machine isn't enrolled (no node.json), so it can't tell which runs are its own");
  checkRoot(r.root);
  const folders: Folder[] = [];
  const kept: Kept[] = [];
  const node = r.node;
  if (!existsSync(r.root)) return { root: r.root, node, folders, kept };
  const names = readdirSync(r.root).sort();
  const runs = names.filter((n) => RUN_ID.test(n));
  for (const n of names.filter((n) => !RUN_ID.test(n))) {
    const aside = ASIDE.exec(n);
    kept.push({
      name: n,
      path: join(r.root, n),
      reason: aside ? `what's left of ${aside[1]} after a removal that didn't finish (hub runs clean --history)` : "not a run folder (left alone)",
    });
  }
  const threads = runs.length ? await r.threads(runs) : {};
  for (const run of runs) {
    const f = inspect(r, run, threads[run], olderThanMs);
    if ("reason" in f) kept.push({ name: run, path: join(r.root, run), reason: f.reason });
    else folders.push(f);
  }
  return { root: r.root, node, folders, kept };
}

export function savePlan(p: Omit<Plan, "id">, deps: CleanDeps = {}): Plan {
  const dir = resolved(deps).data;
  mkdirSync(dir, { recursive: true });
  // Plans nobody carried out expire after a day: drop those (carried-out ones stay, as plan-<id>.done.json).
  for (const name of readdirSync(dir)) {
    if (!/^plan-[a-z0-9]{6}\.json$/.test(name)) continue;
    try {
      const old = JSON.parse(readFileSync(join(dir, name), "utf8")) as Plan;
      if (p.created_at - old.created_at > PLAN_TTL_MS) rmSync(join(dir, name));
    } catch {
      // unreadable: leave it
    }
  }
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const id = [...randomBytes(6)].map((b) => alphabet[b % alphabet.length]).join("");
  const plan = { id, ...p };
  writeFileSync(join(dir, `plan-${id}.json`), JSON.stringify(plan, null, 2));
  return plan;
}

export interface Removal {
  run: string;
  path: string;
  status: "removed" | "failed" | "skipped";
  reason?: string;
  bytes: number;
}

/** Removes what plan `id` listed and still may go; logs each removal (before it happens) first. */
export async function executePlan(id: string, deps: CleanDeps = {}): Promise<{ plan: Plan; log: string; removals: Removal[] }> {
  const r = resolved(deps);
  if (!PLAN_ID.test(id)) throw new Error(`invalid plan id "${id}"`);
  const file = join(r.data, `plan-${id}.json`);
  if (!existsSync(file)) {
    throw new Error(existsSync(join(r.data, `plan-${id}.done.json`)) ? `plan ${id} was already carried out` : `no plan ${id} on this machine`);
  }
  const plan = JSON.parse(readFileSync(file, "utf8")) as Plan;
  const now = r.now();
  if (now - plan.created_at > PLAN_TTL_MS) throw new Error(`plan ${id} is over a day old; list again (hub runs clean) and decide on a fresh plan`);
  if (!samePath(resolve(plan.root), r.root)) throw new Error(`plan ${id} is for ${plan.root}, but this machine's work root is now ${r.root}`);
  if (plan.node !== r.node) throw new Error(`plan ${id} was made by ${plan.node}, not ${r.node ?? "this machine"}`);
  checkRoot(r.root);
  // Used up as soon as it's carried out, so it can't run twice.
  renameSync(file, join(r.data, `plan-${id}.done.json`));
  const log = join(r.data, "log.jsonl");
  const write = (rec: Record<string, unknown>) => appendFileSync(log, `${JSON.stringify({ ts: new Date(r.now()).toISOString(), plan: id, node: plan.node, ...rec })}\n`);
  const removals: Removal[] = [];
  for (const planned of plan.folders) {
    const skip = (reason: string) => {
      removals.push({ run: planned.run, path: planned.path, status: "skipped", reason, bytes: 0 });
      write({ run: planned.run, path: planned.path, status: "skipped", reason });
    };
    // The hub holds the thread first (refused while a run in it is going), so no reply can start in the
    // folder while it's checked.
    let thread: ThreadInfo;
    try {
      thread = await r.reserve(planned.run);
    } catch (err) {
      skip(`the hub wouldn't hold its thread (${(err as Error).message})`);
      continue;
    }
    // Ours to reopen only if it was open: a thread an earlier clean closed may have a partly removed folder.
    const wasOpen = thread.workdir_removed_at === null;
    // Names this clean's close, so it can be undone even if the hub's answer to it got lost.
    const token = randomBytes(16).toString("hex");
    let closeTried = false;
    let closed = false;
    try {
      const f = inspect(r, planned.run, thread, plan.older_than_ms);
      if ("reason" in f) {
        skip(`no longer goes: ${f.reason}`);
        continue;
      }
      if (
        f.kind !== planned.kind ||
        f.head !== planned.head ||
        f.branch !== planned.branch ||
        f.git_common_dir !== planned.git_common_dir ||
        f.fingerprint !== planned.fingerprint
      ) {
        skip("changed since the plan was made");
        continue;
      }
      const aside = join(r.root, `.removing-${f.run}`);
      if (f.kind === "scratch" && existsSync(aside)) {
        skip(`${aside} is in the way (left from a removal that didn't finish)`);
        continue;
      }
      let contents: Record<string, unknown>;
      let keptRef: string | undefined;
      if (f.kind === "worktree") {
        const ignored = r.git(["-C", f.path, "status", "--porcelain", "--ignored", "--untracked-files=all"]);
        if (!ignored.ok) {
          skip(`couldn't list its git-ignored files (${ignored.err.split(/\r?\n/).pop()})`);
          continue;
        }
        contents = { not_in_git: ignored.out.split(/\r?\n/).filter((l) => l.startsWith("!! ")).map((l) => l.slice(3)) };
        if (!f.branch) {
          // A detached HEAD: its commits would have no ref left once the worktree goes.
          keptRef = `refs/hub/kept/${f.run}`;
          const kept = r.git(["--git-dir", f.git_common_dir!, "update-ref", keptRef, f.head!]);
          if (!kept.ok) {
            skip(`couldn't keep its detached commit under ${keptRef} (${kept.err.split(/\r?\n/).pop()})`);
            continue;
          }
        }
      } else {
        // An own repository's .git internals are counted, not listed.
        const m = measure(f.path, { list: true, skip: f.own_repo ? ".git" : undefined });
        contents = { files_listed: m.listed, files_unlisted: Math.max(0, f.files - m.listed.length) };
      }
      const restoreArgv = f.kind === "worktree" ? ["git", "--git-dir", f.git_common_dir!, "worktree", "add", f.path, (f.branch ?? keptRef)!] : undefined;
      // Logged before the hub is told: a log that can't be written stops here, with nothing closed or deleted.
      write({
        status: "removing",
        ...f,
        ...contents,
        ...(restoreArgv
          ? {
              ...(keptRef ? { kept_ref: keptRef } : {}),
              restore_argv: restoreArgv,
              restore: restoreArgv.map((a) => shellArg(a)).join(" "),
              restore_shell: platform() === "win32" ? "PowerShell" : "sh",
              note: keptRef ? `its detached commit is kept under ${keptRef}` : "the branch and its commits stay in the repo",
            }
          : { note: f.own_repo ? "deleted for good, its own git repository included" : "deleted for good" }),
      });
      // Closed on the hub before anything is deleted: replies are refused from here on, whatever happens next.
      closeTried = true;
      try {
        await r.close(planned.run, thread.last_run_id, token);
        closed = true;
      } catch (err) {
        skip(`the hub wouldn't close its thread (${(err as Error).message})`);
        continue;
      }
      let error: string | undefined;
      let deleting = false;
      let at = f.path;
      if (f.kind === "worktree") {
        // git deletes whatever is in it, mounted or not: one last look for a mount, right before.
        const mounted = mountUnder(f.path);
        if (mounted.error || mounted.at) {
          error = mounted.error ? `couldn't look for mounts right before deleting it (${mounted.error})` : `a mount appeared right before it was deleted (${mounted.at})`;
        } else {
          deleting = true;
          const res = r.git(["--git-dir", f.git_common_dir!, "worktree", "remove", f.path]);
          if (!res.ok) error = res.err.split(/\r?\n/).pop() || "git worktree remove failed";
        }
      } else {
        // Moved aside first (one step), then checked once more there: what's deleted is exactly what was
        // checked and logged, and nothing can reach it by its old path meanwhile.
        try {
          renameSync(f.path, aside);
          at = aside;
        } catch (err) {
          error = `couldn't move it aside to delete it (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`;
        }
        if (at === aside) {
          const m = measure(aside, { max: r.maxEntries });
          if (m.truncated || m.error || m.mount || m.fingerprint !== f.fingerprint) {
            error = m.mount ? `a mount appeared right before it was deleted (${m.mount})` : "it changed right before it was deleted";
          } else {
            deleting = true;
            try {
              r.remove(aside);
            } catch (err) {
              error = (err as Error).message;
            }
          }
        }
      }
      if (!error) {
        write({ run: f.run, path: f.path, status: "removed" });
        removals.push({ run: f.run, path: f.path, status: "removed", bytes: f.bytes });
        continue;
      }
      // Failed. A folder set aside goes back if nothing in it was deleted.
      if (at === aside) {
        const after = measure(aside, { max: r.maxEntries });
        if (!deleting || (!after.truncated && !after.error && !after.mount && after.fingerprint === f.fingerprint)) {
          try {
            renameSync(aside, f.path);
            at = f.path;
          } catch {
            // stays aside
          }
        }
      }
      // The thread reopens only if the folder is back where it was and provably untouched by this clean (a
      // worktree's git link and HEAD included); otherwise it stays closed to replies.
      const untouched = () => {
        const after = measure(f.path, { skip: f.kind === "worktree" ? ".git" : undefined, max: r.maxEntries });
        if (after.truncated || after.error || after.mount || after.fingerprint !== f.fingerprint) return false;
        if (f.kind !== "worktree") return true;
        let dotGit;
        try {
          dotGit = lstatSync(join(f.path, ".git"));
        } catch {
          return false;
        }
        const head = r.git(["-C", f.path, "rev-parse", "HEAD"]);
        const common = r.git(["-C", f.path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
        const branch = r.git(["-C", f.path, "symbolic-ref", "--short", "-q", "HEAD"]);
        return dotGit.isFile() && head.ok && head.out === f.head && common.ok && common.out === f.git_common_dir && (branch.out || undefined) === f.branch;
      };
      const intact = wasOpen && at === f.path && existsSync(f.path) && (!deleting || untouched());
      let thread_state =
        at === aside
          ? `its thread stays closed to replies; what's left of its folder is in ${aside}: start a new run instead`
          : "its thread stays closed to replies (its folder may be partly gone): start a new run instead";
      if (intact) {
        try {
          thread_state = (await r.release(planned.run, token))
            ? "nothing was deleted, so its thread is open to replies again"
            : "nothing was deleted, but another clean has closed its thread since, so it stays closed to replies";
        } catch (err) {
          thread_state = `nothing was deleted, but the hub couldn't be told (${(err as Error).message}), so its thread stays closed to replies`;
        }
      }
      write({ run: f.run, path: f.path, status: "failed", error, thread: thread_state, ...(at === aside ? { left_at: aside } : {}) });
      removals.push({ run: f.run, path: f.path, status: "failed", reason: `${error}; ${thread_state}`, bytes: 0 });
    } finally {
      if (!closed) {
        try {
          // Nothing was deleted. A close whose answer got lost is undone too, unless the thread was closed
          // already or another clean has closed it since.
          await r.release(planned.run, closeTried && wasOpen ? token : undefined);
        } catch (err) {
          write({ run: planned.run, path: planned.path, status: "warning", reason: `couldn't tell the hub (${(err as Error).message}); its hold on the thread lapses in 10 minutes` });
        }
      }
    }
  }
  return { plan, log, removals };
}

/** One argument as the platform's usual shell reads it literally (sh, or PowerShell on Windows). */
export function shellArg(a: string, shell: "sh" | "PowerShell" = platform() === "win32" ? "PowerShell" : "sh"): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(a)) return a;
  return shell === "PowerShell" ? `'${a.replace(/'/g, "''")}'` : `'${a.replace(/'/g, `'\\''`)}'`;
}

export function readHistory(deps: CleanDeps = {}): Record<string, unknown>[] {
  const log = join(resolved(deps).data, "log.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function formatAge(ms: number): string {
  const h = Math.floor(ms / 3600_000);
  if (h < 1) return `${Math.max(0, Math.floor(ms / 60_000))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function describe(f: Folder, now: number): string {
  const what = f.kind === "worktree" ? `worktree ${f.branch ?? "(detached)"} @ ${f.head?.slice(0, 7)}` : f.own_repo ? "scratch, with its own git repo" : "scratch";
  const idle = f.idle_ms === undefined ? "" : `  ${formatAge(f.idle_ms)} idle`;
  const waiting = f.last_state === "needs_input" || f.last_state === "blocked" ? "  (was waiting on a reply: one can't continue here after this)" : "";
  return `  ${f.run}  ${formatBytes(f.bytes).padStart(7)}  ${f.last_state ?? ""}${idle}  ${what}  "${f.title ?? ""}"${waiting}`;
}

/** `hub runs clean ...` */
export async function cleanCmd(args: string[], deps: CleanDeps = {}): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { "older-than": { type: "string" }, delete: { type: "string" }, history: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: false,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${CLEAN_USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(CLEAN_USAGE);
    return 0;
  }
  if ([values.delete !== undefined, values.history, values["older-than"] !== undefined].filter(Boolean).length > 1) {
    console.error(`use one of --older-than, --delete and --history\n${CLEAN_USAGE}`);
    return 2;
  }
  const now = (deps.now ?? Date.now)();
  try {
    if (values.history) {
      const recs = readHistory(deps);
      if (values.json) {
        console.log(JSON.stringify(recs, null, 2));
        return 0;
      }
      const removing = new Map(recs.filter((x) => x.status === "removing").map((x) => [`${x.plan}:${x.run}`, x]));
      const ends = recs.filter((x) => x.status === "removed" || x.status === "failed" || x.status === "skipped" || x.status === "warning");
      if (!ends.length) console.log("nothing removed yet");
      for (const x of ends) {
        const what = removing.get(`${x.plan}:${x.run}`);
        const size = what && typeof what.bytes === "number" ? formatBytes(what.bytes) : "";
        const detail = x.status === "removed" ? `${what?.kind ?? ""} ${size}  "${what?.title ?? ""}"` : String(x.reason ?? x.error ?? "");
        const when = Number.isNaN(Date.parse(String(x.ts))) ? String(x.ts) : formatLocalTime(Date.parse(String(x.ts)));
        console.log(`${when}  ${String(x.status).padEnd(7)}  ${x.run}  ${detail}`);
      }
      return 0;
    }
    if (values.delete !== undefined) {
      const { plan, log, removals } = await executePlan(values.delete, deps);
      if (values.json) {
        console.log(JSON.stringify({ plan: plan.id, log, removals }, null, 2));
      } else {
        for (const x of removals) console.log(`${x.status.padEnd(7)}  ${x.run}  ${x.status === "removed" ? formatBytes(x.bytes) : (x.reason ?? "")}`);
        const done = removals.filter((x) => x.status === "removed");
        console.log(`\nremoved ${done.length} of ${plan.folders.length} (${formatBytes(done.reduce((s, x) => s + x.bytes, 0))}); log: ${log}`);
      }
      return removals.some((x) => x.status === "failed") ? 1 : 0;
    }
    const olderThan = values["older-than"] === undefined ? DEFAULT_OLDER_THAN_MS : parseAge(values["older-than"]);
    if (olderThan === undefined) {
      console.error(`--older-than takes an age like 12h, 7d or 30m\n${CLEAN_USAGE}`);
      return 2;
    }
    const found = await scan(olderThan, deps);
    const plan = found.folders.length ? savePlan({ created_at: now, node: found.node, root: found.root, older_than_ms: olderThan, folders: found.folders }, deps) : undefined;
    if (values.json) {
      console.log(JSON.stringify({ root: found.root, plan: plan?.id ?? null, folders: found.folders, kept: found.kept }, null, 2));
      return 0;
    }
    console.log(`run folders in ${found.root}`);
    if (found.folders.length) {
      const total = found.folders.reduce((s, f) => s + f.bytes, 0);
      console.log(`\ncan go: ${found.folders.length} (${formatBytes(total)}), their threads finished over ${formatAge(olderThan)} ago`);
      for (const f of found.folders) console.log(describe(f, now));
    } else {
      console.log("\nnothing can go");
    }
    if (found.kept.length) {
      console.log(`\nstaying: ${found.kept.length}`);
      for (const k of found.kept) console.log(`  ${k.name}  ${k.reason}`);
    }
    if (plan) {
      console.log(`\nNothing was deleted. Saved as plan ${plan.id} (good for a day). To remove exactly the ${plan.folders.length} above:`);
      console.log(`  hub runs clean --delete ${plan.id}`);
      console.log("Worktrees go with git worktree remove and their branches stay; scratch folders are deleted for good.");
      console.log(`Each removal is logged first (what it was, its size and files): hub runs clean --history`);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
