import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changesEnd, changesStart, pinnedGit, STATUS_ARGS, type Git } from "../src/agent/exec/changes.ts";
import { Spool } from "../src/agent/exec/spool.ts";
import { supervise } from "../src/agent/exec/supervisor.ts";
import { lookAtFolders, type AsyncGit } from "../src/agent/folders.ts";
import { dmNote, wakeMessage } from "../src/agent/notify.ts";
import { clearRepoCache, inferRepoInfo } from "../src/agent/repo.ts";
import { formatUnfinished } from "../src/cli/unfinished.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimNotify, finishNotify } from "../src/server/notify.ts";
import { refreshPullRequests } from "../src/server/pull-requests.ts";
import { claimRun, createRun, finishRun, getRun, replyRun, startRun } from "../src/server/runs.ts";
import { listUnfinished } from "../src/server/unfinished.ts";
import { foldersToCheck, reportFolders } from "../src/server/work-folders.ts";
import type { Preflight, RunChanges, RunDetail, RunFinishRequest, Scope, UnfinishedResponse } from "../src/shared/api.ts";
import { changesText } from "../src/shared/changes.ts";
import { commonDirOf, repoNameOf } from "../src/shared/worktree.ts";

const T0 = Date.parse("2026-12-21T17:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function config(over: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, openclaw: { notify: { telegram_dm: "123456789" } } } },
      laptop: { os: "linux", harnesses: { claude: {} } },
    },
    targets: { "atticpc:claude": {}, "laptop:claude": {} },
    repos: { game: { paths: { laptop: "~/code/game", atticpc: "~/code/game" }, policy: "worktree" } },
    rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["*"] }, max_runs_per_hour: 1000 },
    ...over,
  });
}

function db(migrations = MIGRATIONS): Database {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-unfinished-")), "hub.sqlite"));
  migrate(d, migrations);
  return d;
}

const LEFT: RunChanges = { in_place: false, commits: 0, pushed: null, branch: "hub/x", uncommitted: 3, uncommitted_before: null, from: null };

let sessions = 0;
let commonDir = "/home/u/code/game/.git";
/** What a node says before an edit run starts. */
const preflight = (body: Record<string, unknown>) => (body.repo ? { preflight: { ok: true, strategy: "worktree", git: { common_dir: commonDir } } } : {});
/** A dispatch taken to its end at `at`. */
function ran(d: Database, c: HubConfig, at: number, body: Record<string, unknown>, finish: Record<string, unknown>, parent?: string): RunDetail {
  const r = parent ? replyRun(d, c, "atticpc", parent, body, at - 2) : createRun(d, c, "atticpc", { to: "laptop:claude", ...body }, at - 2);
  expect(claimRun(d, c, r.target_node, at - 1)?.id).toBe(r.id);
  const native = `7b9d6923-7eb9-4ea9-8b31-${String(++sessions).padStart(12, "0")}`;
  startRun(d, c, r.target_node, r.id, { session_native_id: native, ...preflight(body) }, at - 1);
  return finishRun(d, c, r.target_node, r.id, { session_native_id: native, ...finish }, at);
}

const edit = { profile: "edit", repo: "game" };

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const git: Git = (args, env) => {
  const r = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, ...env } });
  return { ok: r.status === 0, out: r.stdout.trimEnd(), err: r.stderr.trim() };
};
const asyncGit: AsyncGit = async (args, cwd, env) => git(["-C", cwd, ...args], env);

/** origin with three commits on main, and a clone whose checkout is on feat/old, two behind. */
function oldCheckout(): { repo: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "hub-unfinished-git-"));
  const origin = join(dir, "origin.git");
  const repo = join(dir, "game");
  mkdirSync(origin);
  sh(origin, "init", "-q", "--bare", "-b", "main");
  sh(dir, "clone", "-q", origin, repo);
  sh(repo, "checkout", "-q", "-B", "main");
  sh(repo, "commit", "-q", "--allow-empty", "-m", "one");
  sh(repo, "branch", "feat/old");
  sh(repo, "commit", "-q", "--allow-empty", "-m", "two");
  sh(repo, "commit", "-q", "--allow-empty", "-m", "three");
  sh(repo, "push", "-q", "-u", "origin", "main");
  sh(repo, "checkout", "-q", "feat/old");
  return { repo, dir };
}

describe("a worktree's repository", () => {
  test("named from its .git file, whichever slashes; a submodule isn't a worktree", () => {
    expect(commonDirOf("gitdir: /home/u/code/hub/.git/worktrees/hub-notes\n")).toBe("/home/u/code/hub/.git");
    expect(commonDirOf("gitdir: C:/Users/u/src/webstore/.git/worktrees/x")).toBe("C:/Users/u/src/webstore/.git");
    expect(commonDirOf("gitdir: ../.git/modules/addon")).toBeUndefined();
    expect(repoNameOf("C:\\Users\\u\\src\\webstore\\.git")).toBe("webstore");
    expect(repoNameOf("/srv/git/hub.git")).toBe("hub");
    expect(repoNameOf("/.git")).toBeUndefined();
  });

  test("a session in a worktree is filed under the repository, also from a folder inside it", () => {
    const { repo, dir } = oldCheckout();
    const wt = join(dir, "game-ui-workflow");
    sh(repo, "worktree", "add", "-q", "-b", "ui", wt);
    mkdirSync(join(wt, "src"));
    clearRepoCache();
    expect(inferRepoInfo(join(wt, "src"))!.repo).toBe("game");
    expect(inferRepoInfo(repo)!.repo).toBe("game");
    expect(inferRepoInfo(dir)!.repo).toBe(dir.split("/").pop()!);
    // Gone, but the path still says it; any other folder that is gone keeps its own name.
    expect(inferRepoInfo("/gone/webstore/.claude/worktrees/brave-fox/src")!.repo).toBe("webstore");
    expect(inferRepoInfo("/gone/webstore-old")!.repo).toBe("webstore-old");
  });

  test("the migration gives sessions of dispatched runs their repository's name, and survives a bad preflight", () => {
    const before = MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "033_unfinished_work"));
    const d = db(before);
    const run = d.query("INSERT INTO runs (id, requester, target_node, harness, profile, repo, title, prompt, state, created_at, timeout_seconds, preflight_json) VALUES (?, 'atticpc', 'laptop', 'claude', 'edit', ?, 't', 'p', 'succeeded', 1, 60, ?)");
    run.run("raaaaaa", null, JSON.stringify({ git: { common_dir: "/home/u/code/webstore/.git" } }));
    run.run("rbbbbbb", "game", "{not json");
    run.run("rcccccc", null, null);
    const session = d.query("INSERT INTO sessions (id, node, harness, native_id, repo) VALUES (?, ?, 'claude', ?, ?)");
    for (const [id, node, repo] of [["1", "laptop", "raaaaaa"], ["2", "laptop", "rbbbbbb"], ["3", "laptop", "rcccccc"], ["4", "atticpc", "raaaaaa"], ["5", "laptop", "hub"]] as const) session.run(id, node, id, repo);
    migrate(d, MIGRATIONS);
    expect((d.query("SELECT repo FROM sessions ORDER BY id").all() as { repo: string }[]).map((s) => s.repo)).toEqual(["webstore", "game", "rcccccc", "raaaaaa", "hub"]);
  });
});

describe("what an edit run leaves in git", () => {
  const pf = (repo: string, over: Partial<Preflight> = {}) => ({ strategy: "worktree", git: { top: repo, common_dir: join(repo, ".git"), branch: "feat/old" }, base: null, ...over }) as Preflight;

  test("commits, what isn't committed, and an old starting branch", () => {
    const { repo, dir } = oldCheckout();
    const root = join(dir, "hub-work");
    const wt = join(root, "rabc234");
    sh(repo, "worktree", "add", "-q", "-b", "hub/rabc234", wt, "HEAD");
    const start = changesStart(git, wt, pf(repo), { reply: false })!;
    expect(start.from).toMatchObject({ ref: "feat/old", behind: 2, behind_ref: "origin/main" });
    expect(changesText(changesEnd(git, pf(repo), start))).toStartWith("no commits · nothing left uncommitted · started from feat/old ");

    writeFileSync(join(wt, "a.txt"), "a");
    sh(wt, "add", "a.txt");
    sh(wt, "commit", "-q", "-m", "work");
    writeFileSync(join(wt, "a.txt"), "b");
    writeFileSync(join(wt, "new.txt"), "n");
    const end = changesEnd(git, pf(repo), start);
    expect(end).toMatchObject({ in_place: false, commits: 1, pushed: false, branch: "hub/rabc234", uncommitted: 2 });
    expect(changesText(end)).toBe(`1 commit on hub/rabc234 (not pushed) · 2 changes NOT committed · started from feat/old ${start.head.slice(0, 10)}, 2 commits behind origin/main as last fetched`);
    sh(wt, "push", "-q", "origin", "hub/rabc234");
    expect(changesEnd(git, pf(repo), start).pushed).toBe(true);
    // A reply goes on from its thread: what that started from was said the first time.
    expect(changesStart(git, wt, pf(repo), { reply: true })!.from).toBeNull();
    // A named base is told as it was named.
    expect(changesStart(git, wt, pf(repo, { base: { spec: "origin/main", commit: "x", head_ahead: 0, head_behind: 0 } }), { reply: false })!.from!.ref).toBe("origin/main");
  });

  test("in the owner's own checkout, what was there before is told apart; a scratch folder says nothing", () => {
    const { repo, dir } = oldCheckout();
    writeFileSync(join(repo, "mine.txt"), "m");
    mkdirSync(join(repo, "src"));
    const inPlace = pf(repo, { strategy: "in_place" });
    // The run was sent into a folder of the checkout; what it left anywhere in it counts.
    const start = changesStart(git, join(repo, "src"), inPlace, { reply: false })!;
    writeFileSync(join(repo, "its.txt"), "i");
    expect(changesText(changesEnd(git, inPlace, start))).toContain("2 changes NOT committed (1 there before it started)");
    expect(changesStart(git, dir, pf(repo, { strategy: "scratch" }), { reply: false })).toBeNull();
    // It changed the repository's config, which can name commands: git isn't asked any more.
    writeFileSync(join(repo, ".git/config"), "[core]\n\tbare = false\n");
    expect(changesEnd(git, inPlace, start)).toMatchObject({ commits: null, uncommitted: null });
  });

  test("a run can't have git read a config of its making, whichever file it changes", () => {
    const { repo, dir } = oldCheckout();
    const wt = join(dir, "hub-work", "rabc234");
    const common = join(repo, ".git");
    sh(repo, "worktree", "add", "-q", wt, "HEAD");
    writeFileSync(join(wt, "left.txt"), "x");
    const env = () => (pinnedGit(wt, common) as { env: Record<string, string> }).env;
    expect(git(["-C", wt, ...STATUS_ARGS], env()).out).toBe("?? left.txt");

    // The worktree's own part of .git, which a run writes to commit: its `commondir` says where the config is.
    const fake = join(wt, "fake");
    mkdirSync(join(fake, "objects"), { recursive: true });
    mkdirSync(join(fake, "refs"));
    writeFileSync(join(fake, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(fake, "config"), '[core]\n\trepositoryformatversion = 0\n[filter "x"]\n\tclean = touch /tmp/never\n');
    const admin = join(common, "worktrees", "rabc234");
    writeFileSync(join(admin, "commondir"), `${fake}\n`);
    const planted = ["-C", wt, "config", "--get", "filter.x.clean"];
    expect(git(planted, {}).out).toBe("touch /tmp/never"); // what git does when it isn't pinned
    expect(git(planted, env()).out).toBe("");
    expect(git(["-C", wt, ...STATUS_ARGS], env()).out).toBe("?? fake/\n?? left.txt");

    // A sparse checkout's worktree gets a copy of the repository's own: that one is fine, a changed one isn't.
    writeFileSync(join(common, "config.worktree"), "[core]\n\tsparseCheckout = true\n");
    writeFileSync(join(admin, "config.worktree"), "[core]\n\tsparseCheckout = true\n");
    expect(pinnedGit(wt, common)).toHaveProperty("env");
    writeFileSync(join(admin, "config.worktree"), "[core]\n");
    expect(pinnedGit(wt, common)).toEqual({ problem: "it has a git config of its own (config.worktree)" });
    // Its .git file, wherever that points: into the folder, a temp dir, or another repository.
    for (const target of [`${fake}/worktrees/x`, "fake/worktrees/x", join(tmpdir(), "x/worktrees/y"), join(oldCheckout().repo, ".git/worktrees/z")]) {
      writeFileSync(join(wt, ".git"), `gitdir: ${target}\n`);
      expect(pinnedGit(wt, common)).toEqual({ problem: "its .git file doesn't point at the repository it was made from" });
    }
    rmSync(join(wt, ".git"));
    expect(pinnedGit(wt, common)).toEqual({ problem: "not a git folder" });
    // A submodule's .git file names its repository itself.
    const sub = join(dir, "addon");
    mkdirSync(sub);
    writeFileSync(join(sub, ".git"), "gitdir: ../game/.git\n");
    expect(pinnedGit(sub, common)).toHaveProperty("env");
    mkdirSync(join(wt, ".git"));
    expect(pinnedGit(wt, common)).toHaveProperty("problem");
  });

  test.skipIf(process.platform !== "linux").each([null, "src"])("the supervisor reports it with the outcome (--path into %p)", async (sub) => {
    const { repo } = oldCheckout();
    if (sub) {
      mkdirSync(join(repo, sub));
      writeFileSync(join(repo, sub, "a.txt"), "a");
      sh(repo, "add", ".");
      sh(repo, "commit", "-q", "-m", "a folder");
    }
    const bins = mkdtempSync(join(tmpdir(), "hub-unfinished-bin-"));
    const bin = join(bins, "claude.sh");
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\necho left > left.txt\ncat "${join(import.meta.dir, "fixtures/exec/claude-2.1.282-edit-ok.jsonl")}"\n`);
    chmodSync(bin, 0o755);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-unfinished-data-"));
    const workRoot = mkdtempSync(join(tmpdir(), "hub-unfinished-work-"));
    const where = sub
      ? { repo: null, repo_path: null, repo_policy: null, access: { path: join(repo, sub), read_paths: [], authorize_paths: false, base: null, in_place: false, mode: "allowlist", publish: false, allow_commands: [], check: false, path_roots: [repo], task_paths: true, protected_paths: [], claude_sandbox: "off" } }
      : { repo: "game", repo_path: repo, repo_policy: "worktree" };
    const job = { id: "rabc234", requester: "atticpc", harness: "claude", model: null, profile: "edit", title: "t", prompt: "p", timeout_seconds: 60, created_at: 0, ...where };
    new Spool(dataDir, "rabc234").writeAtomic("spec.json", JSON.stringify({ job, claimed_at: 0, harness_config: { bin }, redact_patterns: [] }));
    let finished: RunFinishRequest | undefined;
    const nothing = async () => ({ cancel_requested_at: null }) as RunDetail;
    await supervise({ dataDir, id: "rabc234", workRoot, pollMs: 50, reporter: { start: nothing, progress: nothing, finish: async (_id, body) => ((finished = body), nothing()) } });
    expect(finished!.state).toBe("succeeded");
    expect(finished!.changes).toMatchObject({ commits: 0, uncommitted: 1, branch: "hub/rabc234", from: { ref: "feat/old", behind: 2 } });
  });
});

describe("run folders with edits nobody committed", () => {
  test("listed until a look finds them committed or gone; a clean one isn't looked at again before its next run", () => {
    const d = db();
    const c = config();
    const dirty = ran(d, c, T0, { ...edit, prompt: "a", title: "Fix the date parser" }, { state: "succeeded", final_text: "ok", changes: LEFT });
    const clean = ran(d, c, T0 + 10, { ...edit, prompt: "b" }, { state: "succeeded", final_text: "ok", changes: { ...LEFT, uncommitted: 0 } });
    const silent = ran(d, c, T0 + 20, { ...edit, prompt: "c" }, { state: "crashed" });
    ran(d, c, T0 + 30, { prompt: "scratch", profile: "edit" }, { state: "succeeded" });
    ran(d, c, T0 + 40, { prompt: "read", repo: "game", profile: "read" }, { state: "succeeded" });
    expect(getRun(d, c, dirty.id, T0)!.changes).toEqual({ ...LEFT });
    const toCheck = () => foldersToCheck(d, "laptop").map((f) => f.id);
    expect(foldersToCheck(d, "laptop")).toEqual([{ id: silent.id, common_dir: "/home/u/code/game/.git" }, { id: dirty.id, common_dir: "/home/u/code/game/.git" }]);
    expect(foldersToCheck(d, "atticpc")).toEqual([]);

    const now = T0 + HOUR;
    // The one nobody looked at yet is said to be missing.
    expect(listUnfinished(d, c, now).unchecked_folders).toEqual([{ id: silent.id, node: "laptop", error: null }]);
    const { laptop: _, ...rest } = c.nodes;
    expect(listUnfinished(d, { ...c, nodes: rest }, now).unchecked_folders).toEqual([]); // a machine hub no longer has
    expect(listUnfinished(d, c, now).message).toContain("1 run folder not checked for uncommitted edits (laptop).");
    expect(listUnfinished(d, c, now).items).toMatchObject([{ kind: "uncommitted", id: dirty.id, title: "Fix the date parser", repo: "game", target: "laptop:claude", detail: "3 changes not committed", since: T0 }]);
    // Another machine can't speak for it; what can't be read is counted, not listed.
    expect(reportFolders(d, "atticpc", { folders: [{ id: dirty.id, uncommitted: 0 }] }, now)).toBe(0);
    expect(reportFolders(d, "laptop", { folders: [{ id: silent.id, uncommitted: null, error: "git status failed" }, { id: "nope", uncommitted: 1 }] }, now)).toBe(1);
    expect(listUnfinished(d, c, now)).toMatchObject({ unchecked_folders: [{ id: silent.id, error: "git status failed" }], items: [{ id: dirty.id }] });
    expect(formatUnfinished(listUnfinished(d, c, now)).join("\n")).toContain(`  ${silent.id}  laptop  git status failed`);
    reportFolders(d, "laptop", { folders: [{ id: silent.id, uncommitted: 1 }, { id: dirty.id, uncommitted: 0 }] }, now);
    expect(listUnfinished(d, c, now)).toMatchObject({ unchecked_folders: [], items: [{ id: silent.id, detail: "1 change not committed" }] });
    expect(toCheck()).toEqual([silent.id]);

    // The next run in a folder says again what is there; while it goes, the folder is its business.
    const reply = replyRun(d, c, "atticpc", clean.id, { prompt: "more" }, now);
    claimRun(d, c, "laptop", now);
    expect(toCheck()).toEqual([silent.id]);
    startRun(d, c, "laptop", reply.id, preflight(edit), now);
    finishRun(d, c, "laptop", reply.id, { state: "succeeded", changes: { ...LEFT, uncommitted: 2 } }, now + 5);
    expect(listUnfinished(d, c, now + 6).items.map((i) => [i.id, i.since])).toEqual([[clean.id, now + 5], [silent.id, T0 + 20]]);
    // hub runs clean took the folder away.
    d.query("UPDATE runs SET workdir_removed_at = 1 WHERE id = ?").run(clean.id);
    expect(listUnfinished(d, c, now + 6).items.map((i) => i.id)).toEqual([silent.id]);
  });

  test("a node's report is only taken as far as it is well-formed", () => {
    const d = db();
    const c = config();
    const odd = ran(d, c, T0, { ...edit, prompt: "a" }, { state: "succeeded", changes: { commits: -1, uncommitted: "many", branch: 5, from: { ref: "x" } } });
    expect(getRun(d, c, odd.id, T0)!.changes).toEqual({ in_place: false, commits: null, pushed: null, branch: null, uncommitted: null, uncommitted_before: null, from: null });
    expect(() => reportFolders(d, "laptop", { folders: "all" }, T0)).toThrow();
    // In the owner's own checkout: said in the run's result, never listed as a leftover.
    const own = ran(d, c, T0 + 1, { ...edit, prompt: "b" }, { state: "succeeded", changes: { ...LEFT, in_place: true } });
    expect(d.query("SELECT 1 FROM work_folders WHERE run_id = ?").get(own.id)).toBeNull();
  });

  test("the agent looks at the folders the hub names, over HTTP, and changes nothing in them", async () => {
    const { repo, dir } = oldCheckout();
    const root = join(dir, "hub-work");
    const d = db();
    const c = config();
    commonDir = join(repo, ".git");
    const ids = ["a", "b", "c"].map((prompt, i) => ran(d, c, Date.now() - 1000 + i, { ...edit, prompt }, { state: "crashed" }).id);
    commonDir = "/home/u/code/game/.git";
    for (const id of ids.slice(0, 2)) sh(repo, "worktree", "add", "-q", "-b", `hub/${id}`, join(root, id), "HEAD");
    writeFileSync(join(root, ids[0]!, "left.txt"), "x");
    const server = createServer({ db: d, config: c, configVersion: "1", distDir: root, port: 0 });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const enroll = async (scopes: Scope[]) => {
        const code = createEnrollCode(d, "laptop", scopes, 10, Date.now()).code;
        return ((await (await fetch(`${url}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux" }) })).json()) as { token: string }).token;
      };
      const token = await enroll(["claim", "search"]);
      const o = { signal: new AbortController().signal, serverUrl: url, token, dataDir: dir, log: () => {}, git: asyncGit };
      expect(await lookAtFolders({ ...o, root })).toBe(3);
      const list = (await (await fetch(`${url}/v1/unfinished`, { headers: { authorization: `Bearer ${token}` } })).json()) as UnfinishedResponse;
      expect(list.items.map((i) => [i.kind, i.id, i.detail])).toEqual([["uncommitted", ids[0]!, "1 change not committed"]]);
      expect(git(["-C", join(root, ids[0]!), "status", "--porcelain"], {}).out).toBe("?? left.txt");
      // A drive that isn't there says nothing about the folders on it.
      await lookAtFolders({ ...o, root: join(dir, "no-such-drive") });
      expect(d.query("SELECT uncommitted FROM work_folders WHERE run_id = ?").get(ids[0]!)).toEqual({ uncommitted: null });
      const claimOnly = await enroll(["claim"]);
      expect((await fetch(`${url}/v1/unfinished`, { headers: { authorization: `Bearer ${claimOnly}` } })).status).toBe(403);
    } finally {
      server.stop(true);
    }
  });
});

describe("open pull requests", () => {
  const pr = (number: number, body: string, over: Record<string, unknown> = {}) => ({ repository_url: "https://api.github.com/repos/me/hub", number, title: `PR ${number}`, draft: false, created_at: new Date(T0).toISOString(), body, ...over });
  const CLOUD = "x\n_Generated by [Claude Code](https://claude.ai/code)_";
  const LOCAL = "x\nGenerated with [Claude Code](https://claude.com/claude-code)";
  const answer = (items: unknown[], status = 200) => async () => new Response(JSON.stringify({ total_count: items.length, incomplete_results: false, items }), { status });

  test("cloud agents' are listed and the rest counted; a failed look keeps the last answer and says so", async () => {
    const d = db();
    const c = config({ github: { owner: "me" } });
    const asked: string[] = [];
    const first = async (url: string, init?: RequestInit) => {
      asked.push(url);
      expect((init!.headers as Record<string, string>).authorization).toBe("Bearer tok");
      return answer([pr(11, CLOUD), pr(12, CLOUD, { draft: true, title: "key ghp_abcdefghijklmnopqrstuvwx" }), pr(7, LOCAL), { number: 1 }])();
    };
    await refreshPullRequests(d, c, () => "tok", T0 + HOUR, first);
    expect(decodeURIComponent(asked[0]!)).toContain("is:pr+is:open+archived:false+user:me");
    const list = listUnfinished(d, c, T0 + HOUR);
    expect(list.items).toMatchObject([
      { kind: "pull_request", id: "me/hub#11", repo: "hub", target: null, url: "https://github.com/me/hub/pull/11", since: T0 },
      { id: "me/hub#12", draft: true },
    ]);
    expect(list.items[1]!.title).not.toContain("ghp_");
    expect(list.pull_requests).toEqual({ configured: true, checked_at: T0 + HOUR, error: null, others: 1 });
    expect(formatUnfinished(list).join("\n")).toContain("1 more open pull request(s) aren't from a cloud agent");

    await refreshPullRequests(d, c, () => "tok", T0 + HOUR + 60_000, first);
    expect(asked).toHaveLength(1); // fresh enough
    await refreshPullRequests(d, c, () => "tok", T0 + 2 * HOUR, answer([], 401));
    const stale = listUnfinished(d, c, T0 + 2 * HOUR);
    expect(stale.items).toHaveLength(2);
    expect(stale.pull_requests).toMatchObject({ checked_at: T0 + HOUR, error: "GitHub refused the token (401)" });
    expect(stale.message).toContain("Pull requests couldn't be checked since Dec 21: GitHub refused the token (401).");
    // A failure is tried again at once; merged ones are gone from the next answer.
    await refreshPullRequests(d, c, () => "tok", T0 + 2 * HOUR + 1, answer([pr(12, CLOUD)]));
    expect(listUnfinished(d, c, T0 + 2 * HOUR).items.map((i) => i.id)).toEqual(["me/hub#12"]);
    // Taken out of hub.yaml: not listed, whatever is still stored.
    expect(listUnfinished(d, config(), T0 + 2 * HOUR).items).toEqual([]);
  });

  test("every page is read; without the secret nothing is asked", async () => {
    const d = db();
    const c = config({ github: { owner: "me", token_env: "GH_READ" } });
    await refreshPullRequests(d, c, () => undefined, T0, async () => { throw new Error("asked"); });
    expect(listUnfinished(d, c, T0).pull_requests.error).toBe("the secret GH_READ isn't set");
    const all = Array.from({ length: 130 }, (_, i) => pr(i + 1, CLOUD));
    await refreshPullRequests(d, c, () => "tok", T0, async (url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      return answer(all.slice((page - 1) * 100, page * 100))();
    });
    expect(listUnfinished(d, c, T0).items).toHaveLength(130);
  });
});

describe("the list and the weekly message", () => {
  /** One weekly review run, delivered; what its note carried. */
  function monday(d: Database, c: HubConfig, at: number, ok = true): string {
    const r = ran(d, c, at, { prompt: `review ${at}`, to: "atticpc:claude", notify: "telegram:dm", tags: ["review", "weekly"] }, ok ? { state: "succeeded", final_text: "Win\nFriction\nFirst" } : { state: "failed", error: "limit" });
    const spec = claimNotify(d, "atticpc", at + 1, c)!;
    expect(spec.run_id).toBe(r.id);
    finishNotify(d, "atticpc", r.id, { ok: true }, at + 2);
    expect(dmNote(spec)).toEndWith(`\n\n${spec.unfinished}`);
    // The list is for a person: no agent is woken with it.
    expect(wakeMessage(spec)).not.toContain("Unfinished work");
    return spec.unfinished!;
  }

  test("urgent first; new until a weekly message told it, and then only counted", () => {
    const d = db();
    const c = config();
    ran(d, c, T0 - 9 * DAY, { prompt: "old", title: "Cut the video" }, { state: "blocked", question: "no ffmpeg on PATH" });
    const agent = ran(d, c, T0 - 2 * DAY, { prompt: "q1", title: "Rename the flag" }, { state: "needs_input", question: "which name?" });
    const blocked = ran(d, c, T0 - DAY, { ...edit, prompt: "b", title: "Port the exporter" }, { state: "blocked", question: "pandoc is missing", changes: LEFT });
    const mine = ran(d, c, T0 - 3 * DAY, { prompt: "q2", title: "Old deploy script", by_person: true }, { state: "needs_input", question: "Delete it?" });
    ran(d, c, T0 - HOUR, { prompt: "t", tags: ["test"] }, { state: "blocked", question: "a test" });
    const list = listUnfinished(d, c, T0);
    expect(list.items.map((i) => [i.title, i.is_new])).toEqual([["Old deploy script", true], ["Port the exporter", true], ["Cut the video", false], ["Rename the flag", true]]);
    // One piece of work, one line, with its leftovers beside what it is missing.
    expect(list.items[1]!).toMatchObject({ kind: "blocked", detail: "pandoc is missing (3 changes not committed)" });

    expect(monday(d, c, T0)).toBe(
      [
        "Unfinished work: 4 open, 3 new since Dec 14.",
        "",
        "New",
        "• Question for you: Old deploy script. Delete it? (laptop)",
        "• Blocked: Port the exporter. pandoc is missing (3 changes not committed) (game, laptop)",
        "• Question: Rename the flag. which name? (laptop)",
        "",
        "Still open from before",
        "• 1 blocked",
        "",
        "All of it: hub unfinished",
      ].join("\n"),
    );

    // A week later: nothing changed but one answer, one new stop, and one that ran out of time.
    ran(d, c, T0 + DAY, { prompt: "that one" }, { state: "succeeded", final_text: "done" }, agent.id);
    ran(d, c, T0 + 2 * DAY, { prompt: "n", title: "Train the model" }, { state: "blocked", question: "GPU is busy" });
    const next = monday(d, c, T0 + 7 * DAY, false); // the review itself failed: the list still goes out
    expect(next).toStartWith("Unfinished work: 3 open, 1 new since Dec 21.\n\nNew\n• Blocked: Train the model. GPU is busy (laptop)\n\nStill open from before\n• Question for you: Old deploy script. Delete it? (laptop), since Dec 18\n• and 1 blocked\n");
    expect(next).toContain("1 question ran out of time unanswered and left the list.");
    expect([blocked.id, mine.id].every((id) => listUnfinished(d, c, T0 + 7 * DAY).items.some((i) => i.id === id && !i.is_new))).toBe(true);
  });

  test("a question whose reply crashed or failed is open again, with the edits known from before", () => {
    const d = db();
    const c = config();
    const q = ran(d, c, T0, { ...edit, prompt: "a", title: "Port the exporter" }, { state: "blocked", question: "need a key", changes: LEFT });
    const crashed = ran(d, c, T0 + HOUR, { prompt: "here" }, { state: "crashed", error: "x" }, q.id);
    expect(listUnfinished(d, c, T0 + 2 * HOUR).items).toMatchObject([{ kind: "blocked", id: q.id, since: T0 + HOUR, detail: "need a key (the reply to it crashed) (3 changes not committed)" }]);
    // A second try that fails too leaves it open.
    const failed = ran(d, c, T0 + HOUR + 1000, { prompt: "here, again" }, { state: "failed", error: "limit" }, crashed.id);
    expect(listUnfinished(d, c, T0 + 2 * HOUR).items).toMatchObject([{ kind: "blocked", id: q.id, since: T0 + HOUR + 1000, detail: "need a key (the reply to it failed) (3 changes not committed)" }]);
    // Another run in the thread takes it from there.
    const going = replyRun(d, c, "atticpc", failed.id, { prompt: "again" }, T0 + 2 * HOUR);
    expect(listUnfinished(d, c, T0 + 2 * HOUR).items).toEqual([]);
    claimRun(d, c, "laptop", T0 + 2 * HOUR);
    startRun(d, c, "laptop", going.id, preflight(edit), T0 + 2 * HOUR);
    finishRun(d, c, "laptop", going.id, { state: "succeeded", changes: { ...LEFT, uncommitted: 0, commits: 1 } }, T0 + 3 * HOUR);
    expect(listUnfinished(d, c, T0 + 4 * HOUR).items).toEqual([]);

    // It runs out of time like any other, and that is said.
    const old = ran(d, c, T0 + DAY, { prompt: "b" }, { state: "needs_input", question: "which?" });
    ran(d, c, T0 + DAY + HOUR, { prompt: "this" }, { state: "failed", error: "x" }, old.id);
    expect(listUnfinished(d, c, T0 + 15 * DAY).items.map((i) => i.id)).toEqual([old.id]);
    expect(listUnfinished(d, c, T0 + 16 * DAY)).toMatchObject({ items: [], expired: 1 });
  });

  test("what hub only heard of after the last message is new in the next one, however old it is", async () => {
    const d = db();
    const c = config({ github: { owner: "me" } });
    const silent = ran(d, c, T0 - 20 * DAY, { ...edit, prompt: "a" }, { state: "crashed" });
    const pr = (n: number, days: number) => ({ repository_url: "https://api.github.com/repos/me/hub", number: n, title: "t", created_at: new Date(T0 - days * DAY).toISOString(), body: "https://claude.ai/code" });
    const github = (items: unknown[]) => async () => new Response(JSON.stringify({ items }));
    await refreshPullRequests(d, c, () => "t", T0 - HOUR, github([pr(1, 30)]));
    reportFolders(d, "laptop", { folders: [{ id: silent.id, uncommitted: 2 }] }, T0 - HOUR);
    // The first message goes by age: not everything is new because hub has only just begun to look.
    expect(monday(d, c, T0)).toStartWith("Unfinished work: 2 open, none new since Dec 14.");
    await refreshPullRequests(d, c, () => "t", T0 + 6 * DAY, github([pr(1, 30), pr(2, 0.01)]));
    const list = listUnfinished(d, c, T0 + 7 * DAY);
    expect(list.items.map((i) => [i.id, i.is_new])).toEqual([[silent.id, false], ["me/hub#2", true], ["me/hub#1", false]]);
  });

  test("a big week stays short, and what isn't named is counted", async () => {
    const d = db();
    const c = config({ github: { owner: "me" } });
    for (let i = 0; i < 40; i++) ran(d, c, T0 - HOUR - i, { prompt: `p${i}`, title: `Job ${i} ${"🚀".repeat(90)}` }, { state: i % 4 ? "blocked" : "needs_input", question: "z".repeat(900) });
    const items = Array.from({ length: 70 }, (_, i) => ({ repository_url: `https://api.github.com/repos/me/repo${i % 7}`, number: i, title: "t", created_at: new Date(T0 - (i < 20 ? HOUR : 30 * DAY)).toISOString(), body: "https://claude.ai/code" }));
    await refreshPullRequests(d, c, () => "t", T0, async () => new Response(JSON.stringify({ items })));
    const text = listUnfinished(d, c, T0).message;
    expect(text).toStartWith("Unfinished work: 110 open, 60 new since Dec 14.");
    expect(text).toContain("• and 34 more: 10 questions, 24 blocked");
    expect(text).toMatch(/• 20 pull requests from cloud agents: repo0 3, repo1 3, repo2 3, repo3 3, elsewhere 8/);
    expect(text).toContain("Still open from before\n• 50 pull requests");
    expect(text.length).toBeLessThan(2000);
    expect(text.isWellFormed()).toBe(true);
  });

  test("nothing open says so; only the weekly review carries the list", () => {
    const d = db();
    const c = config();
    expect(monday(d, c, T0)).toBe("Unfinished work: nothing on the list.\n\nAll of it: hub unfinished");
    const other = ran(d, c, T0 + 10, { prompt: "r", to: "atticpc:claude", notify: "telegram:dm", tags: ["review"] }, { state: "succeeded", final_text: "a" });
    const spec = claimNotify(d, "atticpc", T0 + 11, c)!;
    expect(spec).toMatchObject({ run_id: other.id, unfinished: null });
    expect(dmNote(spec)).not.toContain("Unfinished");
    expect(formatUnfinished(listUnfinished(d, c, T0 + 12))).toEqual(["nothing unfinished on the list", "", "pull requests aren't listed: hub.yaml has no github: block"]);
  });

  test("looking changes no run but questions whose time is up", () => {
    const d = db();
    const c = config();
    ran(d, c, T0, { ...edit, prompt: "a" }, { state: "blocked", question: "x", changes: LEFT });
    const all = () => JSON.stringify([d.query("SELECT * FROM runs ORDER BY id").all(), d.query("SELECT * FROM work_folders").all()]);
    const before = all();
    listUnfinished(d, c, T0 + DAY);
    expect(all()).toBe(before);
  });
});
