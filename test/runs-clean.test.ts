import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { preparePreflight } from "../src/agent/exec/preflight.ts";
import { SYSTEMD_ENV_KEYS } from "../src/agent/exec/procs.ts";
import { cleanCmd, executePlan, parseAge, PLAN_TTL_MS, savePlan, scan, shellArg, type CleanDeps } from "../src/cli/clean.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimRun, closeThread, createRun, finishRun, getThreads, releaseThread, replyRun, reserveThread, RunError, startRun, WORKDIR_RESERVE_MS } from "../src/server/runs.ts";
import type { ThreadInfo } from "../src/shared/api.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

const DAY = 24 * 3600_000;
const NOW = Date.parse("2026-10-01T12:00:00Z");
/** Real mounts need a mount namespace of their own (no privileges); where that's not allowed, those tests are skipped. */
const CAN_MOUNT = spawnSync("unshare", ["-rm", "true"]).status === 0;
const CLEAN_TS = join(import.meta.dir, "..", "src", "cli", "clean.ts");

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function realGit(args: string[]) {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr ?? "").trim() };
}

const planOf = (f: ReturnType<typeof fixture>, folders: Awaited<ReturnType<typeof scan>>["folders"]) =>
  savePlan({ created_at: NOW, node: "atticpc", root: f.root, older_than_ms: 7 * DAY, folders }, f.deps);

/** A worktree whose git-ignored `dir/` holds files git status doesn't show. */
function ignoring(wt: string, dir: string) {
  writeFileSync(join(wt, ".gitignore"), `${dir}/\n`);
  git(wt, "add", ".gitignore");
  git(wt, "commit", "-q", "-m", `ignore ${dir}`);
  mkdirSync(join(wt, dir));
}

function thread(id: string, over: Partial<ThreadInfo> = {}): ThreadInfo {
  const t = { id, target_node: "atticpc", harness: "claude" as const, title: `t ${id}`, repo: null, runs: 1, active: false, last_run_id: id, last_state: "succeeded" as const, last_activity: NOW - 10 * DAY, workdir_removed_at: null, ...over };
  return { idle_ms: NOW - t.last_activity, ...t };
}

/** A work root with one folder per case, and the hub's view of each thread. */
function fixture(repoName = "repo") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hub-clean-")));
  const root = join(base, "hub-work");
  const repo = join(base, repoName);
  mkdirSync(root);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const scratch = (id: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, id, name, ".."), { recursive: true });
      writeFileSync(join(root, id, name), text);
    }
  };
  const worktree = (id: string) => git(repo, "worktree", "add", "-q", "-b", `hub/${id}`, join(root, id));
  scratch("rold001", { "a.txt": "aaaa", "sub/b.txt": "bb" });
  scratch("rnew002", { "x.txt": "x" });
  scratch("ract003", { "x.txt": "x" });
  scratch("runk004", { "x.txt": "x" });
  worktree("rwt0005");
  writeFileSync(join(root, "rwt0005", "f.txt"), "committed\n");
  git(join(root, "rwt0005"), "add", "f.txt");
  git(join(root, "rwt0005"), "commit", "-q", "-m", "work");
  worktree("rdty006");
  writeFileSync(join(root, "rdty006", "wip.txt"), "uncommitted\n");
  scratch("roth007", { "x.txt": "x" });
  scratch("rchg009", { "x.txt": "x" });
  mkdirSync(join(root, "notes"));
  mkdirSync(join(base, "elsewhere"));
  symlinkSync(join(base, "elsewhere"), join(root, "rlnk008"));
  const threads: Record<string, ThreadInfo | null> = {
    rold001: thread("rold001"),
    rnew002: thread("rnew002", { last_activity: NOW - 2 * DAY }),
    ract003: thread("ract003", { active: true, last_run_id: "rrep003", last_state: "running" }),
    runk004: null,
    rwt0005: thread("rwt0005", { last_state: "needs_input", repo: "app" }),
    rdty006: thread("rdty006"),
    roth007: thread("roth007", { target_node: "laptop" }),
    rlnk008: thread("rlnk008"),
    rchg009: thread("rchg009"),
  };
  let now = NOW;
  // [thread, whether the release asked to undo a close]; `reopened`: the ones that did.
  const released: [string, boolean][] = [];
  const reopened: string[] = [];
  const closed: string[] = [];
  const closeTokens: Record<string, string> = {};
  const deps: CleanDeps = {
    root,
    dataDir: join(base, "data"),
    node: "atticpc",
    now: () => now,
    threads: async (ids) => Object.fromEntries(ids.map((id) => [id, threads[id] ?? null])),
    // Like the hub: refused while the thread is going.
    reserve: async (id) => {
      const t = threads[id];
      if (!t) throw new Error(`run_not_found: no thread starts with ${id}`);
      if (t.active) throw new Error(`thread_active: its thread is still going (${t.last_run_id} ${t.last_state})`);
      return t;
    },
    close: async (id, lastRunId, token) => {
      if (threads[id]?.active) throw new Error("thread_active");
      if (threads[id]?.last_run_id !== lastRunId) throw new Error("thread_changed");
      closed.push(id);
      closeTokens[id] = token;
    },
    // Like the hub: a close is undone only by the token that made it, if it's still the latest.
    release: async (id, reopenToken) => {
      released.push([id, reopenToken !== undefined]);
      if (reopenToken === undefined || closeTokens[id] !== reopenToken) return false;
      delete closeTokens[id];
      reopened.push(id);
      return true;
    },
  };
  return { base, root, repo, threads, deps, released, reopened, closed, closeTokens, setNow: (t: number) => (now = t) };
}

describe("hub runs clean", () => {
  test("listing names what can go and why the rest stays, and deletes nothing", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    expect(found.folders.map((x) => [x.run, x.kind])).toEqual([
      ["rchg009", "scratch"],
      ["rold001", "scratch"],
      ["rwt0005", "worktree"],
    ]);
    expect(found.folders.find((x) => x.run === "rold001")).toMatchObject({ bytes: 6, files: 2, title: "t rold001" });
    expect(found.folders.find((x) => x.run === "rwt0005")).toMatchObject({ branch: "hub/rwt0005", files: 1, last_state: "needs_input" });
    const reasons = Object.fromEntries(found.kept.map((k) => [k.name, k.reason]));
    expect(reasons).toEqual({
      notes: "not a run folder (left alone)",
      rnew002: "last active 2d ago",
      ract003: "its thread is still going (rrep003 running)",
      runk004: "no thread on this hub starts with this run (left alone)",
      rdty006: "1 uncommitted change",
      roth007: "a laptop run, not this machine's",
      rlnk008: "not a folder (left alone)",
    });

    const out: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      expect(await cleanCmd([], f.deps)).toBe(0);
    } finally {
      console.log = log;
    }
    const text = out.join("\n");
    expect(text).toContain("can go: 3");
    expect(text).toContain("Nothing was deleted");
    expect(text).toMatch(/hub runs clean --delete [a-z0-9]{6}/);
    expect(text).toContain("one can't continue here"); // the needs_input thread
    for (const id of ["rold001", "rwt0005", "rchg009", "rdty006"]) expect(existsSync(join(f.root, id))).toBe(true);
  });

  test("--delete removes only what the plan listed and still may go, logging each removal first", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    writeFileSync(join(f.root, "rchg009", "new.txt"), "added after the plan");
    const { removals, log } = await executePlan(plan.id, f.deps);
    expect(removals.map((x) => [x.run, x.status])).toEqual([
      ["rchg009", "skipped"],
      ["rold001", "removed"],
      ["rwt0005", "removed"],
    ]);
    expect(removals[0]!.reason).toBe("changed since the plan was made");
    expect(existsSync(join(f.root, "rold001"))).toBe(false);
    expect(existsSync(join(f.root, "rwt0005"))).toBe(false);
    expect(readdirSync(f.root).filter((n) => n.startsWith(".removing-"))).toEqual([]);
    // The worktree's branch and its commit stay in the repo.
    expect(git(f.repo, "log", "--format=%s", "-1", "hub/rwt0005")).toBe("work");
    for (const id of ["rchg009", "rnew002", "ract003", "runk004", "rdty006", "roth007", "notes"]) expect(existsSync(join(f.root, id))).toBe(true);
    expect(existsSync(join(f.base, "elsewhere"))).toBe(true);

    const recs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(recs.map((x) => [x.run, x.status])).toEqual([
      ["rchg009", "skipped"],
      ["rold001", "removing"],
      ["rold001", "removed"],
      ["rwt0005", "removing"],
      ["rwt0005", "removed"],
    ]);
    expect(recs[1]).toMatchObject({ plan: plan.id, kind: "scratch", bytes: 6, files: 2, title: "t rold001", note: "deleted for good" });
    expect(recs[1].files_listed.map((x: [string, number]) => x[0]).sort()).toEqual(["a.txt", join("sub", "b.txt")]);
    expect(recs[3]).toMatchObject({ kind: "worktree", branch: "hub/rwt0005", note: "the branch and its commits stay in the repo" });
    expect(recs[3].restore).toContain("worktree add");

    // The hub closed each thread before its folder went (replies refused from then on); the skipped one was let go.
    expect(f.closed).toEqual(["rold001", "rwt0005"]);
    expect(f.released).toEqual([["rchg009", false]]);
    // A plan is carried out once.
    await expect(executePlan(plan.id, f.deps)).rejects.toThrow("already carried out");
  });

  test("a read run's worktree (--base) goes like any other, and its branch stays", async () => {
    const f = fixture();
    git(f.repo, "remote", "add", "origin", f.repo);
    const access = { path: null, read_paths: [], authorize_paths: false, base: "main", in_place: false, mode: "allowlist" as const, publish: false, allow_commands: [], check: false, path_roots: [], protected_paths: [], task_paths: true, claude_sandbox: "auto" as const, sandbox_domains: [] };
    const job = { id: "rread10", requester: "atticpc", harness: "claude" as const, model: null, profile: "read" as const, title: "t", prompt: "p", timeout_seconds: 60, repo: "app", repo_path: f.repo, repo_policy: "worktree" as const, created_at: 0, resume: null, access };
    const made = preparePreflight(job, { workRoot: f.root, harnessBin: "/bin/true" });
    expect(made.cwd).toBe(join(f.root, "rread10"));
    f.threads.rread10 = thread("rread10");
    const { folders } = await scan(7 * DAY, f.deps);
    const mine = folders.filter((x) => x.run === "rread10");
    expect(mine).toMatchObject([{ kind: "worktree", branch: "hub/rread10" }]);
    expect((await executePlan(planOf(f, mine).id, f.deps)).removals).toMatchObject([{ run: "rread10", status: "removed" }]);
    expect(existsSync(made.cwd!)).toBe(false);
    expect(git(f.repo, "rev-parse", "hub/rread10")).toBe(git(f.repo, "rev-parse", "main"));
  });

  test("each folder is re-checked against the hub right before it goes", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    f.threads.rold001 = thread("rold001", { active: true, last_run_id: "rnext01", last_state: "queued" }); // a reply came in
    const { removals } = await executePlan(plan.id, f.deps);
    expect(removals.find((x) => x.run === "rold001")).toMatchObject({
      status: "skipped",
      reason: "the hub wouldn't hold its thread (thread_active: its thread is still going (rnext01 queued))",
    });
    expect(existsSync(join(f.root, "rold001"))).toBe(true);
  });

  test("a change that keeps the size and file count (an edit, a rename) still counts as a change", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    writeFileSync(join(f.root, "rold001", "a.txt"), "zzzz"); // same size
    renameSync(join(f.root, "rchg009", "x.txt"), join(f.root, "rchg009", "y.txt"));
    const { removals } = await executePlan(plan.id, f.deps);
    expect(removals.filter((x) => x.status === "skipped").map((x) => [x.run, x.reason])).toEqual([
      ["rchg009", "changed since the plan was made"],
      ["rold001", "changed since the plan was made"],
    ]);
    expect(existsSync(join(f.root, "rold001", "a.txt"))).toBe(true);
  });

  test("a folder with too many entries to take stock of is left alone", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, { ...f.deps, maxEntries: 2 });
    expect(found.kept.find((k) => k.name === "rold001")?.reason).toBe("over 2 entries, too many to take stock of (left alone)"); // a.txt, sub, sub/b.txt
    expect(found.folders.map((x) => x.run)).toEqual(["rchg009", "rwt0005"]);
  });

  test("idle time is the hub's: a machine whose clock runs ahead doesn't make a fresh thread look old", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, { ...f.deps, now: () => NOW + 30 * DAY });
    expect(found.kept.find((k) => k.name === "rnew002")?.reason).toBe("last active 2d ago");
  });

  test("a thread that had a run between the hold and the close isn't removed", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    // The hold lapsed during a slow check; a quick read-only reply came and went (the folder is unchanged).
    const reserve = f.deps.reserve!;
    const { removals } = await executePlan(plan.id, {
      ...f.deps,
      reserve: async (id) => {
        const t = await reserve(id);
        f.threads[id] = { ...t, last_run_id: "rquick1", runs: 2 };
        return t;
      },
    });
    expect(removals.find((x) => x.run === "rold001")).toMatchObject({ status: "skipped", reason: "the hub wouldn't close its thread (thread_changed)" });
    expect(existsSync(join(f.root, "rold001", "a.txt"))).toBe(true);
  });

  test("a folder with a part that can't be read is left alone", async () => {
    const f = fixture();
    mkdirSync(join(f.root, "rold001", "locked"));
    chmodSync(join(f.root, "rold001", "locked"), 0o000);
    try {
      const found = await scan(7 * DAY, f.deps);
      expect(found.kept.find((k) => k.name === "rold001")?.reason).toBe("couldn't read all of it (locked: EACCES) (left alone)");
    } finally {
      chmodSync(join(f.root, "rold001", "locked"), 0o755);
    }
  });

  test("a thread the hub won't close isn't touched, and is let go (undoing a close whose answer was lost)", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const close = f.deps.close!;
    const { removals, log } = await executePlan(plan.id, {
      ...f.deps,
      // The hub closes it, but the answer never arrives.
      close: async (id, lastRunId, token) => {
        await close(id, lastRunId, token);
        throw new Error("hub server unreachable");
      },
    });
    expect(removals.find((x) => x.run === "rold001")).toMatchObject({ status: "skipped", reason: "the hub wouldn't close its thread (hub server unreachable)" });
    expect(f.reopened).toContain("rold001");
    expect(existsSync(join(f.root, "rold001", "a.txt"))).toBe(true);
    // Logged before the hub was asked; the outcome follows it.
    const recs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.run === "rold001");
    expect(recs.map((x) => x.status)).toEqual(["removing", "skipped"]);
  });

  test("a clean can't reopen a thread another clean has closed since", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const close = f.deps.close!;
    const { removals } = await executePlan(plan.id, {
      ...f.deps,
      close: async (id, lastRunId, token) => {
        await close(id, lastRunId, token);
        if (id === "rold001") await close(id, lastRunId, "b".repeat(32)); // another clean closes it too
        throw new Error("hub server unreachable");
      },
    });
    expect(removals.find((x) => x.run === "rold001")?.status).toBe("skipped");
    expect(f.released).toContainEqual(["rold001", true]);
    expect(f.reopened).not.toContain("rold001");
    expect(f.closeTokens.rold001).toBe("b".repeat(32));
  });

  test("a log that can't be written stops the clean before anything is closed or deleted", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    mkdirSync(join(f.base, "data", "clean", "log.jsonl")); // appending to it fails
    await expect(executePlan(plan.id, f.deps)).rejects.toThrow("EISDIR");
    expect(f.closed).toEqual([]);
    expect(f.released).toEqual([["rchg009", false]]);
    for (const x of found.folders) expect(existsSync(x.path)).toBe(true);
  });

  test("a worktree whose repo moved since the plan isn't removed", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const file = join(f.base, "data", "clean", `plan-${plan.id}.json`);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.folders.find((x: { run: string }) => x.run === "rwt0005").git_common_dir = join(f.base, "elsewhere", ".git");
    writeFileSync(file, JSON.stringify(saved));
    const { removals } = await executePlan(plan.id, f.deps);
    expect(removals.find((x) => x.run === "rwt0005")).toMatchObject({ status: "skipped", reason: "changed since the plan was made" });
    expect(existsSync(join(f.root, "rwt0005", "f.txt"))).toBe(true);
  });

  test("a scratch folder is set aside and checked once more before it's deleted", async () => {
    // Changed between the check and the move: put back, nothing deleted, the thread reopens.
    let f = fixture();
    let found = await scan(7 * DAY, f.deps);
    let plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const close = f.deps.close!;
    let res = await executePlan(plan.id, {
      ...f.deps,
      close: async (id, lastRunId, token) => {
        await close(id, lastRunId, token);
        if (id === "rold001") writeFileSync(join(f.root, id, "late.txt"), "written as it was closed");
      },
    });
    expect(res.removals.find((x) => x.run === "rold001")).toMatchObject({ status: "failed", reason: "it changed right before it was deleted; nothing was deleted, so its thread is open to replies again" });
    expect(readFileSync(join(f.root, "rold001", "late.txt"), "utf8")).toBe("written as it was closed");
    expect(f.reopened).toContain("rold001");

    // A deletion that fails partway: what's left stays aside, and the thread stays closed.
    f = fixture();
    {
      found = await scan(7 * DAY, f.deps);
      plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
      res = await executePlan(plan.id, {
        ...f.deps,
        remove: (path) => {
          if (!path.endsWith(".removing-rold001")) return rmSync(path, { recursive: true });
          unlinkSync(join(path, "a.txt"));
          throw new Error("EACCES: permission denied");
        },
      });
      const aside = join(f.root, ".removing-rold001");
      expect(res.removals.find((x) => x.run === "rold001")?.status).toBe("failed");
      expect(existsSync(join(aside, "sub", "b.txt"))).toBe(true);
      expect(existsSync(join(f.root, "rold001"))).toBe(false);
      expect(f.reopened).not.toContain("rold001");
      const rec = readFileSync(res.log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.run === "rold001" && x.status === "failed");
      expect(rec).toMatchObject({ left_at: aside });
      expect(rec.thread).toStartWith("its thread stays closed to replies; what's left of its folder is in");

      // The leftover is named in the next listing, and is in the way of removing that run again.
      const again = await scan(7 * DAY, f.deps);
      expect(again.kept.find((k) => k.name === ".removing-rold001")?.reason).toBe("what's left of rold001 after a removal that didn't finish (hub runs clean --history)");
      mkdirSync(join(f.root, "rold001"));
      writeFileSync(join(f.root, "rold001", "x"), "x");
      const p2 = savePlan({ created_at: NOW, node: "atticpc", root: again.root, older_than_ms: 7 * DAY, folders: (await scan(7 * DAY, f.deps)).folders }, f.deps);
      const r2 = await executePlan(p2.id, f.deps);
      expect(r2.removals.find((x) => x.run === "rold001")).toMatchObject({ status: "skipped", reason: `${aside} is in the way (left from a removal that didn't finish)` });
      expect(existsSync(join(f.root, "rold001", "x"))).toBe(true);
    }

    // A deletion that fails before deleting anything: put back, and the thread reopens.
    f = fixture();
    chmodSync(join(f.root, "rchg009"), 0o555); // x.txt can't be deleted
    try {
      found = await scan(7 * DAY, f.deps);
      plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
      res = await executePlan(plan.id, f.deps);
      expect(res.removals.find((x) => x.run === "rchg009")?.status).toBe("failed");
      expect(existsSync(join(f.root, "rchg009", "x.txt"))).toBe(true);
      expect(f.reopened).toContain("rchg009");
    } finally {
      chmodSync(join(f.root, "rchg009"), 0o755);
    }
  });

  test.skipIf(!CAN_MOUNT)("never into another filesystem mounted in a run folder, or a run folder that is one", async () => {
    const f = fixture();
    mkdirSync(join(f.root, "rold001", "sub", "mnt"));
    const script = join(f.base, "scan.ts");
    writeFileSync(
      script,
      `import { scan } from ${JSON.stringify(CLEAN_TS)};
const threads = ${JSON.stringify(Object.fromEntries(Object.entries(f.threads)))};
const found = await scan(${7 * DAY}, { root: ${JSON.stringify(f.root)}, dataDir: ${JSON.stringify(join(f.base, "data"))}, node: "atticpc", now: () => ${NOW}, threads: async (ids) => Object.fromEntries(ids.map((id) => [id, threads[id] ?? null])) });
console.log(JSON.stringify(Object.fromEntries(found.kept.map((k) => [k.name, k.reason]))));`,
    );
    const r = spawnSync(
      "unshare",
      ["-rm", "sh", "-c", `mount -t tmpfs none "$1" && mount -t tmpfs none "$2" && exec "$3" "$4"`, "sh", join(f.root, "rold001", "sub", "mnt"), join(f.root, "rchg009"), process.execPath, script],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(0);
    const reasons = JSON.parse(r.stdout);
    expect(reasons.rold001).toBe(`${join("sub", "mnt")} is a mount point (left alone)`);
    expect(reasons.rchg009).toBe("it's a mount point (left alone)");
  });

  test.skipIf(!CAN_MOUNT)("never into a bind mount of the same filesystem, whose files stay untouched", async () => {
    const f = fixture();
    // Each mounted folder holds a file that must survive; on the same filesystem, so st.dev can't tell.
    const outside = (name: string) => {
      mkdirSync(join(f.base, name));
      writeFileSync(join(f.base, name, "keep.txt"), name);
      return join(f.base, name);
    };
    mkdirSync(join(f.root, "rold001", "sub", "my mnt")); // the mount table writes the space as \\040
    // A worktree's git-ignored cache: git status doesn't show what's mounted there, and git worktree remove deletes it.
    const wt = join(f.root, "rwt0005");
    writeFileSync(join(wt, ".gitignore"), "cache/\n");
    git(wt, "add", ".gitignore");
    git(wt, "commit", "-q", "-m", "ignore cache");
    mkdirSync(join(wt, "cache"));
    const mounts = [
      [outside("inner"), join(f.root, "rold001", "sub", "my mnt")],
      [outside("whole"), join(f.root, "rchg009")],
      [outside("cache"), join(wt, "cache")],
    ];
    const script = join(f.base, "clean.ts");
    writeFileSync(
      script,
      `import { spawnSync } from "node:child_process";
import { executePlan, savePlan, scan } from ${JSON.stringify(CLEAN_TS)};
const threads = ${JSON.stringify(f.threads)};
const deps = {
  root: ${JSON.stringify(f.root)},
  dataDir: ${JSON.stringify(join(f.base, "data"))},
  node: "atticpc",
  now: () => ${NOW},
  threads: async (ids) => Object.fromEntries(ids.map((id) => [id, threads[id] ?? null])),
  reserve: async (id) => threads[id],
  close: async () => {},
  release: async () => false,
};
const plan = (folders) => savePlan({ created_at: ${NOW}, node: "atticpc", root: deps.root, older_than_ms: ${7 * DAY}, folders }, deps);
// A plan made before the mounts appeared, then the mounts.
const before = plan((await scan(${7 * DAY}, deps)).folders);
for (const [src, dst] of ${JSON.stringify(mounts)}) {
  const m = spawnSync("mount", ["--bind", src, dst], { encoding: "utf8" });
  if (m.status !== 0) throw new Error("mount: " + m.stderr);
}
// Listed while mounted (and whatever that listing offers, carried out), then the earlier plan carried out.
const during = await scan(${7 * DAY}, deps);
const fromDuring = during.folders.length ? (await executePlan(plan(during.folders).id, deps)).removals : [];
const fromBefore = (await executePlan(before.id, deps)).removals;
console.log(JSON.stringify({ listed: during.folders.map((x) => x.run), kept: Object.fromEntries(during.kept.map((k) => [k.name, k.reason])), fromDuring, fromBefore }));`,
    );
    const r = spawnSync("unshare", ["-rm", process.execPath, script], { encoding: "utf8" });
    // What was mounted is untouched, and so are the folders it was mounted in.
    for (const name of ["inner", "whole", "cache"]) expect(readFileSync(join(f.base, name, "keep.txt"), "utf8")).toBe(name);
    expect(readFileSync(join(f.root, "rold001", "a.txt"), "utf8")).toBe("aaaa");
    expect(readFileSync(join(f.root, "rchg009", "x.txt"), "utf8")).toBe("x");
    expect(readFileSync(join(wt, "f.txt"), "utf8")).toBe("committed\n");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.listed).toEqual([]);
    expect(out.fromDuring).toEqual([]);
    expect(out.kept).toMatchObject({
      rold001: `${join("sub", "my mnt")} is a mount point (left alone)`,
      rchg009: "it's a mount point (left alone)",
      rwt0005: "cache is a mount point (left alone)",
    });
    expect(out.fromBefore.map((x: { run: string; status: string; reason: string }) => [x.run, x.status, x.reason])).toEqual([
      ["rchg009", "skipped", "no longer goes: it's a mount point (left alone)"],
      ["rold001", "skipped", `no longer goes: ${join("sub", "my mnt")} is a mount point (left alone)`],
      ["rwt0005", "skipped", "no longer goes: cache is a mount point (left alone)"],
    ]);
  });

  test.skipIf(!CAN_MOUNT)("a mount that appears after the last check stops the deletion", async () => {
    const f = fixture();
    // Empty folders mounted on empty folders: the fingerprints still match, so only the mount check can tell.
    mkdirSync(join(f.root, "rold001", "sub", "mnt"));
    const wt = join(f.root, "rwt0005");
    writeFileSync(join(wt, ".gitignore"), "cache/\n");
    git(wt, "add", ".gitignore");
    git(wt, "commit", "-q", "-m", "ignore cache");
    mkdirSync(join(wt, "cache"));
    mkdirSync(join(f.base, "empty"));
    const at = { rold001: join(f.root, "rold001", "sub", "mnt"), rwt0005: join(wt, "cache") };
    const script = join(f.base, "clean.ts");
    writeFileSync(
      script,
      `import { spawnSync } from "node:child_process";
import { executePlan, savePlan, scan } from ${JSON.stringify(CLEAN_TS)};
const threads = ${JSON.stringify(f.threads)};
const at = ${JSON.stringify(at)};
const deps = {
  root: ${JSON.stringify(f.root)},
  dataDir: ${JSON.stringify(join(f.base, "data"))},
  node: "atticpc",
  now: () => ${NOW},
  threads: async (ids) => Object.fromEntries(ids.map((id) => [id, threads[id] ?? null])),
  reserve: async (id) => threads[id],
  // The mount appears as the hub closes the thread: after the re-check, before the deletion.
  close: async (id) => {
    if (!at[id]) return;
    const m = spawnSync("mount", ["--bind", ${JSON.stringify(join(f.base, "empty"))}, at[id]], { encoding: "utf8" });
    if (m.status !== 0) throw new Error("mount: " + m.stderr);
  },
  release: async () => true,
};
const found = await scan(${7 * DAY}, deps);
const plan = savePlan({ created_at: ${NOW}, node: "atticpc", root: deps.root, older_than_ms: ${7 * DAY}, folders: found.folders }, deps);
console.log(JSON.stringify((await executePlan(plan.id, deps)).removals));`,
    );
    const r = spawnSync("unshare", ["-rm", process.execPath, script], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    const removals = JSON.parse(r.stdout) as { run: string; status: string; reason?: string }[];
    expect(removals.map((x) => [x.run, x.status, x.reason])).toEqual([
      ["rchg009", "removed", undefined],
      ["rold001", "failed", `a mount appeared right before it was deleted (${join("sub", "mnt")}); nothing was deleted, so its thread is open to replies again`],
      ["rwt0005", "failed", "a mount appeared right before it was deleted (cache); nothing was deleted, so its thread is open to replies again"],
    ]);
    // Put back where it was, whole.
    expect(readFileSync(join(f.root, "rold001", "a.txt"), "utf8")).toBe("aaaa");
    expect(existsSync(join(f.root, ".removing-rold001"))).toBe(false);
    expect(readFileSync(join(wt, "f.txt"), "utf8")).toBe("committed\n");
  });

  test("a link inside a run folder goes, never what it points at", async () => {
    const f = fixture();
    writeFileSync(join(f.base, "elsewhere", "keep.txt"), "keep");
    symlinkSync(join(f.base, "elsewhere"), join(f.root, "rold001", "to-elsewhere"));
    symlinkSync(join(f.base, "elsewhere", "keep.txt"), join(f.root, "rold001", "sub", "to-keep.txt"));
    const found = await scan(7 * DAY, f.deps);
    expect(found.folders.find((x) => x.run === "rold001")?.files).toBe(4); // two files, two links (not followed)
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const { removals } = await executePlan(plan.id, f.deps);
    expect(removals.find((x) => x.run === "rold001")?.status).toBe("removed");
    expect(existsSync(join(f.root, "rold001"))).toBe(false);
    expect(readFileSync(join(f.base, "elsewhere", "keep.txt"), "utf8")).toBe("keep");
  });

  test("a failed removal reopens the thread only when nothing was deleted; a partial one leaves it closed", async () => {
    const real = (args: string[]) => {
      const r = spawnSync("git", args, { encoding: "utf8" });
      return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr ?? "").trim() };
    };
    for (const partial of [false, true, "git-link"] as const) {
      const f = fixture();
      const found = await scan(7 * DAY, f.deps);
      const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
      const git = (args: string[]) => {
        if (!args.includes("remove")) return real(args);
        if (partial === true) unlinkSync(join(f.root, "rwt0005", "f.txt"));
        if (partial === "git-link") unlinkSync(join(f.root, "rwt0005", ".git")); // the files all still there
        return { ok: false, out: "", err: "error: failed to delete" };
      };
      const { removals, log } = await executePlan(plan.id, { ...f.deps, git });
      const failed = removals.find((x) => x.run === "rwt0005")!;
      expect(failed.status).toBe("failed");
      const rec = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.run === "rwt0005" && x.status === "failed");
      if (partial) {
        expect(f.released.find(([id]) => id === "rwt0005")).toBeUndefined();
        expect(rec.thread).toStartWith("its thread stays closed to replies");
      } else {
        expect(f.reopened).toContain("rwt0005");
        expect(rec.thread).toBe("nothing was deleted, so its thread is open to replies again");
      }
    }
  });

  test("the logged restore line is quoted for the shell, and works", async () => {
    const f = fixture(`re'po $(touch pwned) "x"`);
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const { log } = await executePlan(plan.id, f.deps);
    const rec = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.run === "rwt0005" && x.status === "removing");
    expect(rec.restore_argv).toEqual(["git", "--git-dir", join(f.repo, ".git"), "worktree", "add", join(f.root, "rwt0005"), "hub/rwt0005"]);
    const r = spawnSync("sh", ["-c", rec.restore], { cwd: f.base, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(existsSync(join(f.root, "rwt0005", "f.txt"))).toBe(true);
    expect(existsSync(join(f.base, "pwned"))).toBe(false);
  });

  test("untracked files count as changes even when the repo's config hides them", async () => {
    const f = fixture();
    git(f.repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(f.root, "rwt0005", "untracked.txt"), "x");
    const found = await scan(7 * DAY, f.deps);
    expect(found.kept.find((k) => k.name === "rwt0005")?.reason).toBe("1 uncommitted change");
  });

  test("a detached worktree's commit gets a ref before the worktree goes", async () => {
    const f = fixture();
    const wt = join(f.root, "rwt0005");
    git(wt, "checkout", "-q", "--detach");
    writeFileSync(join(wt, "g.txt"), "detached work\n");
    git(wt, "add", "g.txt");
    git(wt, "commit", "-q", "-m", "detached");
    const head = git(wt, "rev-parse", "HEAD");
    git(f.repo, "branch", "-q", "-D", "hub/rwt0005");
    const found = await scan(7 * DAY, f.deps);
    expect(found.folders.find((x) => x.run === "rwt0005")?.branch).toBeUndefined();
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const { removals, log } = await executePlan(plan.id, f.deps);
    expect(removals.find((x) => x.run === "rwt0005")?.status).toBe("removed");
    expect(git(f.repo, "rev-parse", "refs/hub/kept/rwt0005")).toBe(head);
    const rec = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.run === "rwt0005" && x.status === "removing");
    expect(rec).toMatchObject({ kept_ref: "refs/hub/kept/rwt0005" });
    expect(rec.restore).toEndWith("refs/hub/kept/rwt0005");
  });

  test("a worktree whose git-ignored files can't be listed isn't removed", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const plan = savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const real = (args: string[]) => {
      const r = spawnSync("git", args, { encoding: "utf8" });
      return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr ?? "").trim() };
    };
    const git = (args: string[]) => (args.includes("--ignored") ? { ok: false, out: "!! partial", err: "fatal: output too big" } : real(args));
    const { removals } = await executePlan(plan.id, { ...f.deps, git });
    expect(removals.find((x) => x.run === "rwt0005")).toMatchObject({ status: "skipped", reason: "couldn't list its git-ignored files (fatal: output too big)" });
    expect(existsSync(join(f.root, "rwt0005"))).toBe(true);
    expect(f.released.find(([id]) => id === "rwt0005")).toEqual(["rwt0005", false]);
  });

  test("a stale plan, another work root or machine, or an unknown id deletes nothing", async () => {
    const f = fixture();
    const found = await scan(7 * DAY, f.deps);
    const make = () => savePlan({ created_at: NOW, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    const stale = make();
    f.setNow(NOW + PLAN_TTL_MS + 1);
    await expect(executePlan(stale.id, f.deps)).rejects.toThrow("over a day old");
    // The next listing drops the expired plan.
    savePlan({ created_at: NOW + PLAN_TTL_MS + 1, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, f.deps);
    await expect(executePlan(stale.id, f.deps)).rejects.toThrow(`no plan ${stale.id}`);
    f.setNow(NOW);
    await expect(executePlan(make().id, { ...f.deps, root: join(f.base, "other") })).rejects.toThrow("work root is now");
    await expect(executePlan(make().id, { ...f.deps, node: "laptop" })).rejects.toThrow("was made by atticpc");
    await expect(executePlan("zzzzzz", f.deps)).rejects.toThrow("no plan zzzzzz");
    await expect(executePlan("../x", f.deps)).rejects.toThrow("invalid plan id");
    for (const x of found.folders) expect(existsSync(x.path)).toBe(true);
  });

  test("never a drive root, a home folder or a folder holding one as the work root, even through a link; an unenrolled machine can't list", async () => {
    const none = async () => ({});
    for (const root of [homedir(), "/", join(homedir(), "..")]) {
      await expect(scan(DAY, { root, node: "atticpc", threads: none })).rejects.toThrow("can't be a drive root, a home folder or a folder holding one");
    }
    const link = join(mkdtempSync(join(tmpdir(), "hub-clean-")), "work");
    symlinkSync(homedir(), link);
    await expect(scan(DAY, { root: link, node: "atticpc", threads: none })).rejects.toThrow(`refusing to clean ${realpathSync(homedir())}`);
    await expect(scan(DAY, { root: mkdtempSync(join(tmpdir(), "hub-clean-")), node: undefined, dataDir: tmpdir(), threads: async () => ({}) })).rejects.toThrow(
      "isn't enrolled",
    );
  });

  test("ages", () => {
    expect([parseAge("12h"), parseAge("7d"), parseAge("30m"), parseAge("7"), parseAge("-1d"), parseAge("1w")]).toEqual([12 * 3600_000, 7 * DAY, 30 * 60_000, undefined, undefined, undefined]);
  });
});

describe("POST /v1/runs/threads (getThreads)", () => {
  test("a thread is its first run and the replies: active while one is, last activity across them", () => {
    const d = openDb(":memory:");
    migrate(d, MIGRATIONS);
    const c = hubConfigSchema.parse({
      version: 1,
      services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
      auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
      nodes: { atticpc: { os: "linux", harnesses: { claude: {} } } },
      targets: { "atticpc:claude": {} },
      rules: { dispatch_matrix: { atticpc: ["*"] } },
    });
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, NOW);
    claimRun(d, c, "atticpc", NOW);
    startRun(d, c, "atticpc", first.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, NOW);
    finishRun(d, c, "atticpc", first.id, { state: "needs_input", question: "?" }, NOW + 1000);
    expect(getThreads(d, [first.id], NOW)[first.id]).toMatchObject({ runs: 1, active: false, last_state: "needs_input", last_activity: NOW + 1000 });
    const reply = replyRun(d, c, "atticpc", first.id, { prompt: "b" }, NOW + 5000);
    const t = getThreads(d, [first.id, reply.id, "rzzzzzz"], NOW + 6000);
    expect(t[first.id]).toMatchObject({ runs: 2, active: true, last_run_id: reply.id, last_state: "queued", last_activity: NOW + 5000, idle_ms: 1000, target_node: "atticpc" });
    expect(t[reply.id]).toBeNull(); // a reply's id names no workdir
    expect(t.rzzzzzz).toBeNull();
    for (const bad of [undefined, "r123456", ["../etc"], Array.from({ length: 501 }, () => first.id)]) {
      expect(() => getThreads(d, bad, NOW)).toThrow(RunError);
    }
  });

  test("reserve holds a finished thread (replies wait), release marks its folder removed (replies refused)", () => {
    const d = openDb(":memory:");
    migrate(d, MIGRATIONS);
    const c = hubConfigSchema.parse({
      version: 1,
      services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
      auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
      nodes: { atticpc: { os: "linux", harnesses: { claude: {} } }, laptop: { os: "windows", harnesses: { codex: {} } } },
      targets: { "atticpc:claude": {}, "laptop:codex": {} },
      rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["*"] } },
    });
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        if (e instanceof RunError) return e.code;
        throw e;
      }
      return "ok";
    };
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, NOW);
    expect(code(() => reserveThread(d, "atticpc", { id: first.id }, NOW))).toBe("thread_active"); // queued
    claimRun(d, c, "atticpc", NOW);
    startRun(d, c, "atticpc", first.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, NOW);
    finishRun(d, c, "atticpc", first.id, { state: "succeeded" }, NOW + 1000);
    expect(code(() => reserveThread(d, "laptop", { id: first.id }, NOW))).toBe("not_your_thread");
    expect(reserveThread(d, "atticpc", { id: first.id }, NOW + 2000).id).toBe(first.id);
    expect(code(() => replyRun(d, c, "atticpc", first.id, { prompt: "b" }, NOW + 3000))).toBe("thread_cleaning");
    // Released without removing (skipped): replies go through again.
    releaseThread(d, "atticpc", { id: first.id }, NOW + 4000);
    const reply = replyRun(d, c, "atticpc", first.id, { prompt: "b" }, NOW + 5000);
    claimRun(d, c, "atticpc", NOW + 5000);
    startRun(d, c, "atticpc", reply.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, NOW + 5000);
    finishRun(d, c, "atticpc", reply.id, { state: "succeeded" }, NOW + 6000);
    // A hold lapses on its own (a clean that died midway).
    reserveThread(d, "atticpc", { id: first.id }, NOW + 7000);
    expect(code(() => replyRun(d, c, "atticpc", reply.id, { prompt: "c" }, NOW + 7000 + WORKDIR_RESERVE_MS + 1))).toBe("ok");
    const third = getThreads(d, [first.id], NOW)[first.id]!.last_run_id;
    claimRun(d, c, "atticpc", NOW + 7000 + WORKDIR_RESERVE_MS + 1);
    startRun(d, c, "atticpc", third, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, NOW + 7000 + WORKDIR_RESERVE_MS + 1);
    finishRun(d, c, "atticpc", third, { state: "succeeded" }, NOW + 7000 + WORKDIR_RESERVE_MS + 2);
    // Closed before its folder goes: replies to any run of the thread are refused, with no lease to lapse.
    reserveThread(d, "atticpc", { id: first.id }, NOW + 8000 + WORKDIR_RESERVE_MS);
    // Bound to the thread as it was reserved: its last run then.
    const tokA = "a".repeat(32);
    const tokB = "b".repeat(32);
    expect(code(() => closeThread(d, "atticpc", { id: first.id, last_run_id: reply.id, close_token: tokA }, NOW + 9000 + WORKDIR_RESERVE_MS))).toBe("thread_changed");
    expect(code(() => closeThread(d, "atticpc", { id: first.id, last_run_id: third }, NOW + 9000 + WORKDIR_RESERVE_MS))).toBe("invalid_request"); // no token
    expect(closeThread(d, "atticpc", { id: first.id, last_run_id: third, close_token: tokA }, NOW + 9000 + WORKDIR_RESERVE_MS).workdir_removed_at).toBe(NOW + 9000 + WORKDIR_RESERVE_MS);
    expect(code(() => replyRun(d, c, "atticpc", reply.id, { prompt: "d" }, NOW + 9000 + 10 * WORKDIR_RESERVE_MS))).toBe("workdir_removed");
    // A plain release leaves it closed.
    expect(releaseThread(d, "atticpc", { id: first.id }, NOW + 9001 + WORKDIR_RESERVE_MS).reopened).toBe(false);
    expect(code(() => replyRun(d, c, "atticpc", reply.id, { prompt: "d" }, NOW + 9002 + WORKDIR_RESERVE_MS))).toBe("workdir_removed");
    // Another clean closes it as well (its answer to the first was lost): the first can't reopen it any more.
    closeThread(d, "atticpc", { id: first.id, last_run_id: third, close_token: tokB }, NOW + 9002 + WORKDIR_RESERVE_MS);
    expect(releaseThread(d, "atticpc", { id: first.id, close_token: tokA }, NOW + 9003 + WORKDIR_RESERVE_MS).reopened).toBe(false);
    expect(code(() => replyRun(d, c, "atticpc", reply.id, { prompt: "d" }, NOW + 9003 + WORKDIR_RESERVE_MS))).toBe("workdir_removed");
    expect(code(() => releaseThread(d, "atticpc", { id: first.id, close_token: "../x" }, NOW + 9003 + WORKDIR_RESERVE_MS))).toBe("invalid_request");
    // The latest close's own token reopens it (nothing was deleted after all): replies get in again.
    expect(releaseThread(d, "atticpc", { id: first.id, close_token: tokB }, NOW + 9003 + WORKDIR_RESERVE_MS).reopened).toBe(true);
    expect(code(() => replyRun(d, c, "atticpc", reply.id, { prompt: "d" }, NOW + 9004 + WORKDIR_RESERVE_MS))).toBe("ok");
    // close is refused while a run in the thread is going (that reply is queued now).
    expect(code(() => closeThread(d, "atticpc", { id: first.id, last_run_id: third, close_token: tokA }, NOW + 9005 + WORKDIR_RESERVE_MS))).toBe("thread_active");
  });
});

/** Each review finding on the cleanup, with the case only its safeguard catches. */
describe("hub runs clean: what each safeguard alone catches", () => {
  test("a worktree whose commit, branch or ignored files changed since the plan isn't removed", async () => {
    for (const change of ["commit", "branch", "ignored"] as const) {
      const f = fixture();
      const wt = join(f.root, "rwt0005");
      ignoring(wt, "build");
      writeFileSync(join(wt, "build", "out.bin"), "1");
      const plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
      if (change === "commit") git(wt, "commit", "-q", "--allow-empty", "-m", "more"); // the files are the same
      if (change === "branch") git(wt, "switch", "-q", "-c", "hub/other"); // the same commit
      if (change === "ignored") writeFileSync(join(wt, "build", "out.bin"), "2"); // git status stays clean
      const { removals } = await executePlan(plan.id, f.deps);
      expect([change, removals.find((x) => x.run === "rwt0005")?.reason]).toEqual([change, "changed since the plan was made"]);
      expect(existsSync(join(wt, "f.txt"))).toBe(true);
    }
  });

  test("a file whose size changed but whose modified time was put back counts as a change", async () => {
    const f = fixture();
    const file = join(f.root, "rold001", "a.txt");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
    writeFileSync(file, "aaaaaaaa");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const { removals } = await executePlan(plan.id, f.deps);
    expect(removals.find((x) => x.run === "rold001")?.reason).toBe("changed since the plan was made");
  });

  test("a plan isn't carried out in a home folder, even one it names, directly or through a link", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hub-clean-"));
    mkdirSync(join(dataDir, "clean"));
    const home = realpathSync(homedir());
    const link = join(mkdtempSync(join(tmpdir(), "hub-clean-")), "work");
    symlinkSync(homedir(), link);
    for (const [id, root] of [["hhhhh1", homedir()], ["hhhhh2", link]] as const) {
      // Nothing listed in it, so even a missing guard would delete nothing here.
      writeFileSync(join(dataDir, "clean", `plan-${id}.json`), JSON.stringify({ id, created_at: NOW, node: "atticpc", root: home, older_than_ms: DAY, folders: [] }));
      await expect(executePlan(id, { root, dataDir, node: "atticpc", now: () => NOW })).rejects.toThrow("can't be a drive root, a home folder or a folder holding one");
      expect(existsSync(join(dataDir, "clean", `plan-${id}.json`))).toBe(true); // not used up
    }
  });

  test("a worktree with too many entries, or a part that can't be read, is left alone", async () => {
    const f = fixture();
    const wt = join(f.root, "rwt0005");
    ignoring(wt, "build");
    for (const n of ["1", "2", "3"]) writeFileSync(join(wt, "build", n), n);
    // .gitignore, f.txt, build and its 3 files: 6 entries (rold001 has 3).
    let found = await scan(7 * DAY, { ...f.deps, maxEntries: 4 });
    expect(found.kept.find((k) => k.name === "rwt0005")?.reason).toBe("over 4 entries, too many to take stock of (left alone)");
    expect(found.folders.map((x) => x.run)).toContain("rold001");
    chmodSync(join(wt, "build"), 0o000);
    try {
      found = await scan(7 * DAY, f.deps);
      expect(found.kept.find((k) => k.name === "rwt0005")?.reason).toBe("couldn't read all of it (build: EACCES) (left alone)");
    } finally {
      chmodSync(join(wt, "build"), 0o755);
    }
  });

  test("a worktree whose git status fails is left alone", async () => {
    const f = fixture();
    const git = (args: string[]) => (args.includes("status") ? { ok: false, out: "", err: "error: bad index\nfatal: index file corrupt" } : realGit(args));
    const found = await scan(7 * DAY, { ...f.deps, git });
    expect(found.kept.find((k) => k.name === "rwt0005")?.reason).toBe("git status failed (fatal: index file corrupt)");
  });

  test("a thread used again after the plan was made isn't removed, even with its folder unchanged", async () => {
    const f = fixture();
    const plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
    // A read-only reply came and went before the clean: same files, but just active.
    f.threads.rold001 = thread("rold001", { last_run_id: "rlater1", runs: 2, last_activity: NOW - 3600_000 });
    const { removals } = await executePlan(plan.id, f.deps);
    expect(removals.find((x) => x.run === "rold001")).toMatchObject({ status: "skipped", reason: "no longer goes: last active 1h ago" });
    expect(existsSync(join(f.root, "rold001", "a.txt"))).toBe(true);
  });

  test("a thread an earlier clean closed is never reopened by this one", async () => {
    // Its removal fails with nothing deleted: the folder may be what an earlier clean left half removed.
    let f = fixture();
    f.threads.rold001 = thread("rold001", { workdir_removed_at: NOW - 3600_000 });
    let plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
    const { removals, log } = await executePlan(plan.id, {
      ...f.deps,
      remove: (path) => {
        if (path.endsWith(".removing-rold001")) throw new Error("EIO: injected");
        rmSync(path, { recursive: true });
      },
    });
    expect(removals.find((x) => x.run === "rold001")?.status).toBe("failed");
    expect(existsSync(join(f.root, "rold001", "a.txt"))).toBe(true); // put back
    expect(f.reopened).not.toContain("rold001");
    const rec = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.run === "rold001" && x.status === "failed");
    expect(rec.thread).toStartWith("its thread stays closed to replies");

    // Its close answered with an error (it may have gone through): let go without undoing anything.
    f = fixture();
    f.threads.rold001 = thread("rold001", { workdir_removed_at: NOW - 3600_000 });
    plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
    const close = f.deps.close!;
    await executePlan(plan.id, {
      ...f.deps,
      close: async (id, lastRunId, token) => {
        await close(id, lastRunId, token);
        throw new Error("hub server unreachable");
      },
    });
    expect(f.released).toContainEqual(["rold001", false]);
    expect(f.reopened).not.toContain("rold001");
  });

  test("a failed worktree removal that left its commit or branch changed keeps the thread closed", async () => {
    for (const drift of ["head", "branch"] as const) {
      const f = fixture();
      const wt = join(f.root, "rwt0005");
      const plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
      const git = (args: string[]) => {
        if (!args.includes("remove")) return realGit(args);
        // The files and the .git link stay as they were.
        realGit(drift === "head" ? ["-C", wt, "commit", "-q", "--allow-empty", "-m", "x"] : ["-C", wt, "switch", "-q", "-c", "hub/elsewhere"]);
        return { ok: false, out: "", err: "error: failed to delete" };
      };
      const { removals, log } = await executePlan(plan.id, { ...f.deps, git });
      expect([drift, removals.find((x) => x.run === "rwt0005")?.status]).toEqual([drift, "failed"]);
      expect(f.reopened).not.toContain("rwt0005");
      const rec = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.run === "rwt0005" && x.status === "failed");
      expect(rec.thread).toStartWith("its thread stays closed to replies");
    }
  });

  test("a detached worktree whose commit can't be kept under a ref isn't removed", async () => {
    const f = fixture();
    const wt = join(f.root, "rwt0005");
    git(wt, "checkout", "-q", "--detach");
    const plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
    const git2 = (args: string[]) => (args.includes("update-ref") ? { ok: false, out: "", err: "fatal: cannot lock ref" } : realGit(args));
    const { removals } = await executePlan(plan.id, { ...f.deps, git: git2 });
    expect(removals.find((x) => x.run === "rwt0005")).toMatchObject({
      status: "skipped",
      reason: "couldn't keep its detached commit under refs/hub/kept/rwt0005 (fatal: cannot lock ref)",
    });
    expect(f.closed).not.toContain("rwt0005");
    expect(existsSync(join(wt, "f.txt"))).toBe(true);
  });

  test("a scratch folder that can't be set aside isn't deleted, and its thread reopens", async () => {
    const f = fixture();
    const plan = planOf(f, (await scan(7 * DAY, f.deps)).folders);
    chmodSync(f.root, 0o555); // nothing in the work root can be renamed
    let removals;
    try {
      ({ removals } = await executePlan(plan.id, f.deps));
    } finally {
      chmodSync(f.root, 0o755);
    }
    expect(removals.find((x) => x.run === "rold001")).toMatchObject({
      status: "failed",
      reason: "couldn't move it aside to delete it (EACCES); nothing was deleted, so its thread is open to replies again",
    });
    expect(readFileSync(join(f.root, "rold001", "a.txt"), "utf8")).toBe("aaaa");
    expect(f.reopened).toContain("rold001");
  });

  test("restore lines are quoted for sh and for PowerShell", () => {
    expect(shellArg("hub/rwt0005", "sh")).toBe("hub/rwt0005");
    expect(shellArg(`/w/re'po $(touch p) "x"`, "sh")).toBe(`'/w/re'\\''po $(touch p) "x"'`);
    expect(shellArg(`C:\\Users\\u\\re'po $(x) "y"`, "PowerShell")).toBe(`'C:\\Users\\u\\re''po $(x) "y"'`);
  });

  test("detached supervisors under systemd keep every hub dir, the work dir included", () => {
    // systemd-run starts a unit with a clean environment: a dir left out is the default one there.
    for (const k of ["HUB_URL", "HUB_CONFIG_DIR", "HUB_DATA_DIR", "HUB_WORK_DIR"]) expect(SYSTEMD_ENV_KEYS).toContain(k);
  });
});

describe("hub runs clean against a hub over HTTP", () => {
  test("listing, holding, closing and reopening go through the hub's API, on the hub's clock", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "hub-clean-http-")));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const c = hubConfigSchema.parse({
      version: 1,
      services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
      auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
      nodes: { atticpc: { os: "linux", harnesses: { claude: {} } }, laptop: { os: "windows", harnesses: { codex: {} } } },
      targets: { "atticpc:claude": {} },
      rules: { dispatch_matrix: { atticpc: ["*"] } },
    });
    // Far from this machine's clock either way, so idle time can only come out right from the hub's.
    const T0 = Date.now() + 365 * DAY;
    let hubNow = Date.now(); // for enrolling; then 10 days after the threads finished
    const server = createServer({ db: d, config: c, configVersion: "v1", distDir: join(dir, "dist"), port: 0, now: () => hubNow });
    const base = `http://127.0.0.1:${server.port}`;
    const enroll = async (node: string, scopes: string[]) => {
      const { code } = createEnrollCode(d, node, scopes as never, 10);
      const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
      return ((await res.json()) as { token: string }).token;
    };
    const token = await enroll("atticpc", ["claim", "search"]);
    const reader = await enroll("laptop", ["search"]);
    hubNow = T0 + 10 * DAY;
    const saved = { config: process.env.HUB_CONFIG_DIR, url: process.env.HUB_URL };
    process.env.HUB_CONFIG_DIR = join(dir, "config");
    process.env.HUB_URL = base;
    writeNodeFile({ server_url: base, node: "atticpc", token });
    const replyCode = (id: string) => {
      try {
        replyRun(d, c, "atticpc", id, { prompt: "b" }, T0 + 10 * DAY);
        return "ok";
      } catch (e) {
        if (e instanceof RunError) return e.code;
        throw e;
      }
    };
    try {
      const finished = () => {
        const r = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
        claimRun(d, c, "atticpc", T0);
        startRun(d, c, "atticpc", r.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0);
        finishRun(d, c, "atticpc", r.id, { state: "succeeded" }, T0 + 1000);
        return r.id;
      };
      const gone = finished();
      const stuck = finished();
      const root = join(dir, "work");
      for (const id of [gone, stuck]) {
        mkdirSync(join(root, id), { recursive: true });
        writeFileSync(join(root, id, "a.txt"), "a");
      }
      // The real hub client throughout: only this machine's clock and one failing deletion are set.
      const deps: CleanDeps = {
        root,
        dataDir: join(dir, "data"),
        node: "atticpc",
        now: () => T0,
        remove: (path) => {
          if (path.endsWith(`.removing-${stuck}`)) throw new Error("EIO: injected");
          rmSync(path, { recursive: true });
        },
      };
      const found = await scan(7 * DAY, deps);
      expect(found.folders.map((x) => x.run).sort()).toEqual([gone, stuck].sort());
      const plan = savePlan({ created_at: T0, node: "atticpc", root: found.root, older_than_ms: 7 * DAY, folders: found.folders }, deps);
      const { removals } = await executePlan(plan.id, deps);
      expect(removals.find((x) => x.run === gone)?.status).toBe("removed");
      expect(removals.find((x) => x.run === stuck)?.reason).toBe("EIO: injected; nothing was deleted, so its thread is open to replies again");
      // The hub closed the removed one to replies, and reopened the other with this clean's own close.
      expect(replyCode(gone)).toBe("workdir_removed");
      expect(replyCode(stuck)).toBe("ok");
      // Holding a thread needs the claim scope.
      const held = await fetch(`${base}/v1/runs/threads/reserve`, { method: "POST", headers: { authorization: `Bearer ${reader}` }, body: JSON.stringify({ id: gone }) });
      expect([held.status, ((await held.json()) as { error: string }).error]).toEqual([403, "missing_scope"]);
    } finally {
      process.env.HUB_CONFIG_DIR = saved.config;
      process.env.HUB_URL = saved.url;
      if (saved.config === undefined) delete process.env.HUB_CONFIG_DIR;
      if (saved.url === undefined) delete process.env.HUB_URL;
      server.stop(true);
    }
  });
});
