import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeRulePath, codexHooksProblem, preparePreflight, within } from "../src/agent/exec/preflight.ts";
import type { JobAccess, JobSpec } from "../src/shared/api.ts";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A code root holding a repo with a commit, a second branch, and uncommitted work of every kind. */
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hub-pf-")));
  const root = join(base, "code");
  const repo = join(root, "app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "calc.py"), "def add(a, b):\n    return a - b\n");
  writeFileSync(join(repo, "notes.txt"), "v1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const mainHead = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-qb", "feature");
  writeFileSync(join(repo, "feature.txt"), "feature\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "feature");
  const featureHead = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  // Uncommitted work the run must never touch: staged, unstaged, untracked.
  writeFileSync(join(repo, "staged.txt"), "staged\n");
  git(repo, "add", "staged.txt");
  writeFileSync(join(repo, "notes.txt"), "v2 (unstaged)\n");
  writeFileSync(join(repo, "untracked.txt"), "wip\n");
  const secrets = join(base, "secrets");
  mkdirSync(secrets);
  writeFileSync(join(secrets, "fake.env"), "FAKE_KEY=sk-or-FAKE-not-real\n");
  const outside = join(base, "elsewhere");
  mkdirSync(outside);
  const work = join(base, "hub-work");
  return { base, root, repo, secrets, outside, work, mainHead, featureHead };
}

/** What a commit on hub/<id> writes in the repo's .git (and nothing it shares with the original). */
function commitRoots(repo: string, id = "rpf0001"): string[] {
  const g = join(repo, ".git");
  return [join(g, "objects"), join(g, "refs", "heads", "hub"), join(g, "logs", "refs", "heads", "hub"), join(g, "worktrees", id)];
}

function job(over: Partial<JobSpec> = {}, access: Partial<JobAccess> = {}): JobSpec {
  return {
    id: "rpf0001",
    requester: "atticpc",
    harness: "claude",
    model: null,
    profile: "edit",
    title: "t",
    prompt: "p",
    timeout_seconds: 60,
    repo: null,
    repo_path: null,
    repo_policy: null,
    created_at: 0,
    resume: null,
    access: {
      path: null,
      read_paths: [],
      authorize_paths: false,
      base: null,
      in_place: false,
      mode: "allowlist",
      publish: false,
      allow_commands: [],
      check: false,
      path_roots: [],
      protected_paths: [],
      task_paths: true,
      claude_sandbox: "auto",
      sandbox_domains: ["github.com"],
      ...access,
    },
    ...over,
  };
}

const noSandbox = () => false;
const withSandbox = () => true;

describe("preflight: --path on a git repo", () => {
  test("a fresh worktree from HEAD; the original checkout and its uncommitted work are untouched", () => {
    const f = fixture();
    const before = git(f.repo, "status", "--porcelain=v1");
    const r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root], protected_paths: [f.secrets] }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: noSandbox,
    });
    expect(r.preflight.problems).toEqual([]);
    expect(r.preflight.strategy).toBe("worktree");
    expect(r.cwd).toBe(join(f.work, "rpf0001"));
    expect(r.branch).toBe("hub/rpf0001");
    expect(git(r.cwd!, "rev-parse", "HEAD")).toBe(f.mainHead);
    expect(git(r.cwd!, "status", "--porcelain=v1")).toBe(""); // none of the original's uncommitted work
    expect(existsSync(join(r.cwd!, "untracked.txt"))).toBe(false);
    // The original: same branch, same HEAD, same uncommitted state.
    expect(git(f.repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(f.mainHead);
    expect(git(f.repo, "status", "--porcelain=v1")).toBe(before);
    expect(r.preflight.git).toMatchObject({ top: f.repo, branch: "main", head: f.mainHead, staged: 1, unstaged: 1, untracked: 1, upstream: null });
    expect(r.preflight.target).toMatchObject({ real_path: f.repo, kind: "git", root: f.root, task_authorized: false });
    expect(r.preflight.base).toMatchObject({ spec: "HEAD", commit: f.mainHead, head_ahead: 0, head_behind: 0 });
    // It may write its worktree and the repo's .git (where its commits land), and read the original.
    expect(r.preflight.access.write).toEqual([join(f.work, "rpf0001"), ...commitRoots(f.repo)]);
    for (const w of r.preflight.access.write) expect(existsSync(w)).toBe(true);
    // A commit in the worktree works within those roots.
    writeFileSync(join(r.cwd!, "calc.py"), "def add(a, b):\n    return a + b\n");
    git(r.cwd!, "commit", "-qam", "fix");
    expect(git(f.repo, "log", "-1", "--format=%s", "hub/rpf0001")).toBe("fix");
    expect(r.preflight.access.read).toEqual([f.repo]);
    expect(r.plan.addDirs).toEqual([f.repo]);
    expect(r.plan.deny).toContain(`Edit(/${f.repo}/**)`);
    expect(r.plan.deny).toContain(`Read(/${f.secrets}/**)`);
  });

  test("--base picks the starting commit: a branch, or pr:<n> fetched from origin", () => {
    const f = fixture();
    let r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root], base: "feature" }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.problems).toEqual([]);
    expect(git(r.cwd!, "rev-parse", "HEAD")).toBe(f.featureHead);
    expect(r.preflight.base).toMatchObject({ spec: "feature", commit: f.featureHead, head_ahead: 0, head_behind: 1 });

    // A bare "origin" carrying a GitHub-style PR ref.
    const origin = join(f.base, "origin.git");
    git(f.base, "init", "-q", "--bare", origin);
    git(f.repo, "remote", "add", "origin", origin);
    git(f.repo, "push", "-q", origin, `${f.featureHead}:refs/pull/41/head`);
    r = preparePreflight(job({ id: "rpf0002" }, { path: f.repo, path_roots: [f.root], base: "pr:41" }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: noSandbox,
    });
    expect(r.preflight.problems).toEqual([]);
    expect(r.preflight.base?.commit).toBe(f.featureHead);
    expect(git(r.cwd!, "rev-parse", "HEAD")).toBe(f.featureHead);

    // origin/<branch> is fetched first, so a stale tracking ref doesn't set the start.
    git(f.repo, "fetch", "-q", origin, "+refs/pull/41/head:refs/remotes/origin/feature");
    git(f.repo, "update-ref", "refs/remotes/origin/feature", f.mainHead); // pretend the last fetch is old
    git(f.repo, "push", "-q", origin, `${f.featureHead}:refs/heads/feature`);
    r = preparePreflight(job({ id: "rpf0004" }, { path: f.repo, path_roots: [f.root], base: "origin/feature" }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: noSandbox,
    });
    expect(r.preflight.base).toMatchObject({ spec: "origin/feature", commit: f.featureHead });

    r = preparePreflight(job({ id: "rpf0003" }, { path: f.repo, path_roots: [f.root], base: "pr:99" }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.ok).toBe(false);
    expect(r.preflight.problems[0]!.code).toBe("base_unresolved");
    expect(existsSync(join(f.work, "rpf0003"))).toBe(false);
  });

  test("a path inside the repo keeps its place inside the worktree", () => {
    const f = fixture();
    mkdirSync(join(f.repo, "pkg"));
    writeFileSync(join(f.repo, "pkg", "x.py"), "x = 1\n");
    git(f.repo, "add", "pkg");
    git(f.repo, "commit", "-qm", "pkg");
    const r = preparePreflight(job({}, { path: join(f.repo, "pkg"), path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.cwd).toBe(join(f.work, "rpf0001", "pkg"));
    expect(readFileSync(join(r.cwd!, "x.py"), "utf8")).toBe("x = 1\n");
  });

  test("--check resolves everything and creates nothing", () => {
    const f = fixture();
    const r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root], check: true }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.ok).toBe(true);
    expect(r.preflight.base?.commit).toBe(f.mainHead);
    expect(r.cwd).toBeUndefined();
    expect(existsSync(join(f.work, "rpf0001"))).toBe(false);
    expect(git(f.repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("a read run reads the checkout in place and may write nothing", () => {
    const f = fixture();
    const r = preparePreflight(job({ profile: "read" }, { path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox });
    expect(r.preflight.strategy).toBe("read_in_place");
    expect(r.cwd).toBe(f.repo);
    expect(r.preflight.access.write).toEqual([]);
    expect(r.plan.permissionMode).toBe("manual");
    expect(r.plan.sandbox).toBeNull();
    expect(r.plan.allow.some((a) => a.startsWith("Bash(git commit"))).toBe(false);
  });
});

describe("preflight: --base from origin (--repo, and read runs)", () => {
  /** The fixture's repo as a clone that is behind: origin's main has moved on, and it has a PR. */
  function behind() {
    const f = fixture();
    const origin = join(f.base, "origin.git");
    git(f.base, "init", "-q", "--bare", "-b", "main", origin);
    git(f.repo, "remote", "add", "origin", origin);
    git(f.repo, "push", "-q", "origin", "main", "feature");
    const other = join(f.base, "other");
    git(f.base, "clone", "-q", origin, other);
    const commit = (name: string) => {
      writeFileSync(join(other, name), `${name}\n`);
      git(other, "add", ".");
      git(other, "commit", "-qm", name);
      return git(other, "rev-parse", "HEAD");
    };
    const fresh = commit("fresh.txt");
    git(other, "push", "-q", "origin", "main");
    const pr = commit("pr.txt");
    git(other, "push", "-q", "origin", "HEAD:refs/pull/7/head");
    return { ...f, origin, other, fresh, pr };
  }
  type F = ReturnType<typeof behind>;
  const repoJob = (f: F, over: Partial<JobSpec>, base: string | null, access: Partial<JobAccess> = {}) =>
    job({ repo: "app", repo_path: f.repo, repo_policy: "worktree", ...over }, { base, ...access });
  const opts = (f: F) => ({ workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });

  test("--repo: origin's branch as it is now, not the checkout's; the checkout is left as it was", () => {
    const f = behind();
    const before = git(f.repo, "status", "--porcelain");
    let n = 1;
    for (const [base, spec, commit] of [
      ["main", "origin/main", f.fresh],
      ["origin/main", "origin/main", f.fresh],
      ["origin/HEAD", "origin/HEAD", f.fresh],
      ["pr:7", "pr:7", f.pr],
      [f.featureHead.slice(0, 10), f.featureHead.slice(0, 10), f.featureHead],
      [f.pr, f.pr, f.pr],
    ] as const) {
      const r = preparePreflight(repoJob(f, { id: `rpf000${n++}` }, base), opts(f));
      expect(r.preflight.problems).toEqual([]);
      expect(r.preflight).toMatchObject({ strategy: "worktree", cwd: r.cwd, base: { spec, commit } });
      expect(r.branch).toBe(`hub/${r.cwd!.slice(-7)}`);
      expect(git(r.cwd!, "rev-parse", "HEAD")).toBe(commit);
      expect(git(r.cwd!, "branch", "--show-current")).toBe(r.branch!);
    }
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(f.mainHead);
    expect(git(f.repo, "status", "--porcelain")).toBe(before);
    expect(git(f.repo, "for-each-ref", "refs/hub")).toBe(""); // the fetch leaves nothing of its own behind
  });

  test("--repo: a name that is no branch on origin is the checkout's own, and says so", () => {
    const f = behind();
    git(f.repo, "tag", "v1", f.featureHead);
    git(f.repo, "branch", "local-only", f.featureHead);
    git(f.repo, "push", "-q", "origin", "v1");
    for (const [id, base] of [["rpf0001", "v1"], ["rpf0002", "local-only"]] as const) {
      const r = preparePreflight(repoJob(f, { id }, base), opts(f));
      expect(r.preflight.base).toMatchObject({ spec: `${base} (not a branch on origin; this checkout's own)`, commit: f.featureHead });
    }
    // A tag only origin has.
    git(f.other, "tag", "v2", f.fresh);
    git(f.other, "push", "-q", "origin", "v2");
    expect(preparePreflight(repoJob(f, { id: "rpf0003" }, "v2"), opts(f)).preflight.base).toMatchObject({ spec: "v2", commit: f.fresh });
    // Gone from origin: the copy of the last fetch isn't passed off as the branch.
    git(f.repo, "push", "-q", "origin", ":feature");
    git(f.repo, "update-ref", "refs/remotes/origin/feature", f.featureHead);
    git(f.repo, "branch", "-qD", "feature");
    const gone = preparePreflight(repoJob(f, { id: "rpf0004" }, "feature"), opts(f));
    expect(gone.preflight.problems).toMatchObject([{ code: "base_unresolved", message: 'no commit "feature" here or on origin' }]);
  });

  test("origin out of reach: a branch starts from the last fetched copy and says so; a PR fails", () => {
    const f = behind();
    git(f.repo, "remote", "set-url", "origin", join(f.base, "nowhere.git"));
    for (const [id, base] of [["rpf0001", "main"], ["rpf0002", "origin/main"]] as const) {
      const r = preparePreflight(repoJob(f, { id }, base), opts(f));
      expect(r.preflight.base).toMatchObject({ spec: "origin/main (fetch failed; last fetched copy)", commit: f.mainHead });
    }
    for (const base of ["pr:7", "never-seen"]) {
      const r = preparePreflight(repoJob(f, { id: "rpf0003" }, base), opts(f));
      expect(r.preflight.problems[0]).toMatchObject({ code: "base_unresolved", message: expect.stringContaining("couldn't fetch") });
      expect(existsSync(join(f.work, "rpf0003"))).toBe(false);
    }
  });

  test("another run fetching in the same repo at the same moment doesn't swap the commit, or make it an old one", () => {
    const f = behind();
    // It holds the lock on origin/main, so this run's fetch ends in an error.
    writeFileSync(join(f.repo, ".git", "refs", "remotes", "origin", "main.lock"), "");
    expect(preparePreflight(repoJob(f, { id: "rpf0002" }, "main"), opts(f)).preflight.base).toMatchObject({ spec: "origin/main", commit: f.fresh });
    // A fetch that brings nothing, of a branch that is there: not taken for one origin doesn't have.
    const broken = (args: string[], cwd?: string) => {
      const r = args.includes("fetch") ? { status: 1, stdout: "", stderr: "early EOF" } : spawnSync("git", args, { cwd, encoding: "utf8" });
      return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr ?? "").trim() };
    };
    expect(preparePreflight(repoJob(f, { id: "rpf0003" }, "main"), { ...opts(f), git: broken }).preflight.base?.spec).toBe("origin/main (fetch failed; last fetched copy)");
    const racing = (args: string[], cwd?: string) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (args.includes("fetch")) git(f.repo, "fetch", "-q", "origin", "feature");
      return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr ?? "").trim() };
    };
    expect(preparePreflight(repoJob(f, {}, "pr:7"), { ...opts(f), git: racing }).preflight.base?.commit).toBe(f.pr);
  });

  test("a read run gets a worktree it may only read, from --repo and from --path", () => {
    const f = behind();
    let n = 1;
    for (const harness of ["claude", "codex"] as const) {
      for (const how of ["repo", "path"] as const) {
        const over = { id: `rpf000${n++}`, profile: "read" as const, harness };
        const j = how === "repo" ? repoJob(f, over, "pr:7") : job(over, { path: f.repo, path_roots: [f.root], base: "pr:7" });
        const r = preparePreflight(j, { ...opts(f), os: "linux", onPath: withSandbox });
        expect(r.preflight.problems).toEqual([]);
        expect(r.cwd).toBe(join(f.work, over.id));
        expect(git(r.cwd!, "rev-parse", "HEAD")).toBe(f.pr);
        expect(r.preflight).toMatchObject({ strategy: "worktree", branch: `hub/${over.id}`, access: { write: [], read: [f.repo] } });
        expect(r.plan.codexWritableRoots).toEqual([]);
        if (harness === "codex") expect(r.preflight.isolation.writes).toBe("read_only_os");
        else {
          expect(r.plan.permissionMode).toBe("manual");
          expect(r.plan.sandbox).toBeNull();
          expect(r.plan.allow.some((x) => /git (commit|fetch|checkout)/.test(x))).toBe(false);
          expect(r.plan.deny).toContain(`Edit(${claudeRulePath(r.cwd!)}/**)`);
          expect(r.plan.deny).toContain(`Edit(${claudeRulePath(f.repo)}/**)`);
        }
        // A reply, and a supervisor started again, find the same worktree; it is never made anew.
        const again = preparePreflight(j, { ...opts(f), os: "linux" });
        expect(again).toMatchObject({ cwd: r.cwd, branch: r.branch, preflight: { ok: true, strategy: "worktree", access: { write: [] } } });
        const reply = preparePreflight({ ...j, id: "rrep001", resume: { native_id: "s", workdir_id: over.id } }, { ...opts(f), os: "linux" });
        expect(reply).toMatchObject({ cwd: r.cwd, branch: r.branch, preflight: { ok: true, strategy: "worktree", access: { write: [] } } });
      }
    }
    const lost = preparePreflight({ ...repoJob(f, { profile: "read" }, "pr:7"), resume: { native_id: "s", workdir_id: "rgone01" } }, opts(f));
    expect(lost.preflight.problems).toMatchObject([{ code: "worktree_failed", message: expect.stringContaining("is gone") }]);
  });

  test("--check resolves the base and creates nothing", () => {
    const f = behind();
    const r = preparePreflight(repoJob(f, { profile: "read" }, "main", { check: true }), opts(f));
    expect(r.preflight).toMatchObject({ ok: true, strategy: "worktree", base: { spec: "origin/main", commit: f.fresh } });
    expect(existsSync(f.work)).toBe(false);
    expect(git(f.repo, "for-each-ref", "refs/hub", "refs/heads/hub")).toBe("");
  });

  test("a repo that is read-only for dispatch gets no worktree, by name or by path; a plain folder has no base", () => {
    const f = behind();
    const byName = preparePreflight(repoJob(f, { profile: "read", repo_policy: "readonly" }, "main"), opts(f));
    const rules = [{ name: "app", path: f.repo, policy: "readonly" as const }];
    const byPath = preparePreflight(job({ profile: "read" }, { path: f.repo, path_roots: [f.root], repo_rules: rules, base: "main" }), opts(f));
    for (const r of [byName, byPath]) expect(r.preflight.problems).toMatchObject([{ code: "path_protected", message: expect.stringContaining("leave --base out") }]);
    expect(preparePreflight(job({ profile: "read" }, { path: f.repo, path_roots: [f.root], repo_rules: rules }), opts(f)).preflight.strategy).toBe("read_in_place");
    const plain = preparePreflight(job({ profile: "read" }, { path: f.outside, path_roots: [f.base], base: "main" }), opts(f));
    expect(plain.preflight.problems[0]!.code).toBe("not_git");
    expect(git(f.repo, "worktree", "list").split("\n")).toHaveLength(1);
  });
});

describe("preflight: where a run may go", () => {
  test("outside path_roots needs --authorize-paths; then it's marked as task-authorized", () => {
    const f = fixture();
    let r = preparePreflight(job({}, { path: f.repo, path_roots: [f.outside] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["path_outside_roots"]);
    expect(r.preflight.problems[0]!.message).toContain("--authorize-paths");
    r = preparePreflight(job({}, { path: f.repo, authorize_paths: true }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.ok).toBe(true);
    expect(r.preflight.target).toMatchObject({ root: null, task_authorized: true });
    r = preparePreflight(job({ id: "rpf0002" }, { path: f.repo, authorize_paths: true, task_paths: false }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["task_paths_disabled"]);
  });

  test("protected paths are refused, even through a symlink or with --authorize-paths", () => {
    const f = fixture();
    const link = join(f.root, "innocent");
    symlinkSync(f.secrets, link);
    for (const path of [f.secrets, link]) {
      const r = preparePreflight(job({}, { path, path_roots: [f.base], authorize_paths: true, protected_paths: [f.secrets], in_place: true }), {
        workRoot: f.work,
        harnessBin: "/bin/true",
        onPath: noSandbox,
      });
      expect(r.preflight.problems.map((p) => p.code)).toEqual(["path_protected"]);
    }
    const r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root], read_paths: [link], protected_paths: [f.secrets] }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: noSandbox,
    });
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["path_protected"]);
  });

  test("hub.yaml repos that are forbidden or read-only stay so by path", () => {
    const f = fixture();
    const o = { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox };
    const forbidden = { repo_rules: [{ name: "example", path: f.repo, policy: "forbidden" as const }], authorize_paths: true };
    // The repo, a folder inside it, and a folder that holds it.
    for (const path of [f.repo, f.root]) {
      const r = preparePreflight(job({}, { ...forbidden, path, in_place: true }), o);
      expect(r.preflight.problems.map((p) => p.code)).toEqual(["path_protected"]);
      expect(r.preflight.problems[0]!.message).toContain('"example", which is forbidden');
    }
    expect(preparePreflight(job({ profile: "read" }, { ...forbidden, path: f.outside, read_paths: [f.repo] }), o).preflight.ok).toBe(false);
    const readonly = { repo_rules: [{ name: "notes", path: f.repo, policy: "readonly" as const }], authorize_paths: true };
    expect(preparePreflight(job({}, { ...readonly, path: f.repo }), o).preflight.problems[0]!.message).toContain("--profile read");
    expect(preparePreflight(job({ profile: "read" }, { ...readonly, path: f.repo }), o).preflight.ok).toBe(true);
  });

  test("missing paths, files, and non-git directories", () => {
    const f = fixture();
    const o = { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox };
    expect(preparePreflight(job({}, { path: join(f.root, "nope"), path_roots: [f.root] }), o).preflight.problems[0]!.code).toBe("path_missing");
    expect(preparePreflight(job({}, { path: join(f.repo, "calc.py"), path_roots: [f.root] }), o).preflight.problems[0]!.code).toBe("path_not_dir");
    const plain = join(f.root, "plain");
    mkdirSync(plain);
    let r = preparePreflight(job({}, { path: plain, path_roots: [f.root] }), o);
    expect(r.preflight.problems[0]!.code).toBe("not_git");
    expect(r.preflight.problems[0]!.message).toContain("--in-place");
    // In place on a dirty git checkout: nothing that can throw its uncommitted work away.
    const ip = preparePreflight(job({ id: "rpf0009" }, { path: f.repo, path_roots: [f.root], in_place: true }), o);
    expect(ip.preflight.strategy).toBe("in_place");
    expect(ip.plan.allow).toContain("Bash(git commit *)");
    expect(ip.plan.allow).not.toContain("Bash(git reset *)");
    expect(ip.plan.deny).toEqual(expect.arrayContaining(["Bash(git reset*)", "Bash(git checkout*)", "Bash(git restore*)", "Bash(git stash*)", "Bash(git clean*)"]));
    r = preparePreflight(job({}, { path: plain, path_roots: [f.root], in_place: true }), o);
    expect(r.preflight.strategy).toBe("in_place");
    expect(r.cwd).toBe(plain);
    expect(r.preflight.access.write).toEqual([plain]);
  });

  test("no path: a scratch dir, as before", () => {
    const f = fixture();
    const r = preparePreflight(job(), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(r.preflight.strategy).toBe("scratch");
    expect(r.cwd).toBe(join(f.work, "rpf0001"));
    expect(existsSync(r.cwd!)).toBe(true);
  });
});

describe("preflight: what enforces the access", () => {
  test("claude on Linux with bwrap and socat: the OS sandbox limits writes and hides protected paths", () => {
    const f = fixture();
    const r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root], protected_paths: [f.secrets] }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: withSandbox,
      os: "linux",
    });
    expect(r.preflight.isolation.writes).toBe("os_enforced");
    expect(r.plan.sandbox).toMatchObject({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      // "//" = absolute in Claude's sandbox settings (a plain "/x" is relative to the settings file).
      filesystem: { allowWrite: [join(f.work, "rpf0001"), ...commitRoots(f.repo)].map((p) => `/${p}`) },
      network: { allowedDomains: ["github.com"] },
    });
    const denyRead = (r.plan.sandbox as { filesystem: { denyRead: string[] } }).filesystem.denyRead;
    expect(denyRead).toContain(`/${f.secrets}`);
    // Claude turns Edit denies into sandbox write denies (which beat allowWrite), so the original is denied
    // entry by entry around the commit roots instead of as a whole.
    const repoRule = `/${f.repo}`;
    expect(r.plan.deny).not.toContain(`Edit(${repoRule}/**)`);
    expect(r.plan.deny).toEqual(
      expect.arrayContaining([`Edit(${repoRule}/calc.py)`, `Edit(${repoRule}/untracked.txt)`, `Edit(${repoRule}/.git/HEAD)`, `Edit(${repoRule}/.git/refs/heads/main)`, `Edit(${repoRule}/.git/refs/heads/feature/**)`]),
    );
    for (const root of commitRoots(f.repo)) expect(r.plan.deny.some((d) => d.includes(root))).toBe(false);
    expect(r.plan.deny).toContain(`Bash(cd ${f.repo}*)`);
  });

  test("without the sandbox it says the limits are policy only; claude_sandbox: required refuses", () => {
    const f = fixture();
    let r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: (n) => n === "bwrap", os: "linux" });
    expect(r.preflight.isolation.writes).toBe("policy_only");
    expect(r.preflight.isolation.detail).toContain("socat not installed");
    expect(r.preflight.isolation.detail).toContain("could write elsewhere");
    expect(r.plan.sandbox).toBeNull();
    expect(r.plan.deny).toContain(`Edit(/${f.repo}/**)`); // without the sandbox: the whole original
    r = preparePreflight(job({ id: "rpf0002" }, { path: f.repo, path_roots: [f.root], claude_sandbox: "required" }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: noSandbox,
      os: "linux",
    });
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["sandbox_unavailable"]);
    expect(existsSync(join(f.work, "rpf0002"))).toBe(false);
  });

  test("--no-sandbox: this run skips the sandbox (policy_only, said why); a node that requires it refuses", () => {
    const f = fixture();
    const o = { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" as const };
    let r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root], no_sandbox: true }), o);
    // Turned off explicitly, so a sandbox in the user's or repo's Claude settings can't silently apply.
    expect(r.plan.sandbox).toEqual({ enabled: false });
    expect(r.preflight.isolation.writes).toBe("policy_only");
    expect(r.preflight.isolation.detail).toContain("--no-sandbox on this run");
    expect(r.plan.deny).toContain(`Edit(/${f.repo}/**)`); // the whole original again, as without a sandbox
    r = preparePreflight(job({ id: "rpf0002" }, { path: f.repo, path_roots: [f.root], no_sandbox: true, claude_sandbox: "required" }), o);
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["sandbox_unavailable"]);
    expect(existsSync(join(f.work, "rpf0002"))).toBe(false);
  });

  test("--allow-host without the sandbox fails, rather than leaving the network open", () => {
    const f = fixture();
    const hosts = { path: f.repo, path_roots: [f.root], allow_hosts: ["registry.npmjs.org"], sandbox_domains: ["github.com", "registry.npmjs.org"] };
    let r = preparePreflight(job({}, hosts), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" });
    expect(r.preflight.ok).toBe(true);
    expect(r.preflight.access.network).toBe("only github.com, registry.npmjs.org");
    r = preparePreflight(job({ id: "rpf0002" }, hosts), { workRoot: f.work, harnessBin: "/bin/true", onPath: (n) => n === "bwrap", os: "linux" });
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["sandbox_unavailable"]);
    expect(r.preflight.problems[0]!.message).toContain("socat not installed");
    expect(existsSync(join(f.work, "rpf0002"))).toBe(false);
    r = preparePreflight(job({ id: "rpf0003" }, { ...hosts, claude_sandbox: "off" }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" });
    expect(r.preflight.problems[0]!.message).toContain("claude_sandbox: off");
    // A node that has since turned per-run hosts off refuses a thread that still has some.
    r = preparePreflight(job({ id: "rpf0004" }, { ...hosts, task_hosts: false }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" });
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["task_hosts_disabled"]);
  });

  test("bwrap and socat are looked up on the PATH it's given (the run's own, run_path included)", () => {
    const f = fixture();
    const bin = join(f.base, "bin");
    mkdirSync(bin);
    for (const name of ["bwrap", "socat"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
    const o = { workRoot: f.work, harnessBin: "/bin/true", os: "linux" as const };
    expect(preparePreflight(job(), { ...o, env: { PATH: `${bin}:/usr/bin:/bin` } }).preflight.isolation.writes).toBe("os_enforced");
    expect(preparePreflight(job({ id: "rpf0002" }), { ...o, env: { PATH: "/nonexistent" } }).preflight.isolation.writes).toBe("policy_only");
  });

  test("publishing: without --publish, push commands are denied and the GitHub login is protected", () => {
    const f = fixture();
    const o = { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox, os: "linux" as const };
    let r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root] }), o);
    expect(r.plan.deny).toContain("Bash(git push*)");
    expect(r.plan.allow).not.toContain("Bash(git push*)");
    expect(r.preflight.access.protected.some((p) => p.endsWith("/.config/gh"))).toBe(true);
    expect(r.plan.deny).toContain("Bash(gh pr merge*)");
    r = preparePreflight(job({ id: "rpf0002" }, { path: f.repo, path_roots: [f.root], publish: true }), o);
    expect(r.plan.allow).toContain("Bash(git push*)");
    expect(r.plan.deny).not.toContain("Bash(git push*)");
    expect(r.plan.deny).toContain("Bash(gh pr merge*)"); // never, even with --publish
    expect(r.preflight.access.protected.some((p) => p.endsWith("/.config/gh"))).toBe(false);
  });

  test("auto mode and extra commands", () => {
    const f = fixture();
    const r = preparePreflight(job({}, { mode: "auto", allow_commands: ["schtasks /query*", "PowerShell(Get-ScheduledTask*)"] }), {
      workRoot: f.work,
      harnessBin: "/bin/true",
      onPath: noSandbox,
    });
    expect(r.plan.permissionMode).toBe("auto");
    // What the original checkout shares with the worktree stays denied even for auto mode's reviewer.
    expect(r.plan.deny).toContain("Bash(git stash drop*)");
    expect(r.plan.deny).toContain("Bash(git branch -D*)");
    expect(r.plan.allow).toContain("Bash(schtasks /query*)");
    expect(r.plan.allow).toContain("PowerShell(Get-ScheduledTask*)");
    const other = preparePreflight(job({ id: "rpf0002" }, { allow_commands: ["Read(/x/**)"] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox });
    expect(other.plan.allow).toContain("Bash(Read/x/**)"); // never a file-tool rule
    expect(other.plan.allow.some((x) => x.startsWith("Read("))).toBe(false);
    expect(r.preflight.access.commands).toContain("anything else Claude's auto-mode reviewer approves");
  });

  test("ask mode: the requester answers what would be refused; a command may ask to leave the sandbox unless the node requires it", () => {
    const f = fixture();
    const linux = { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" as const };
    const r = preparePreflight(job({}, { mode: "ask", path: f.repo, path_roots: [f.root] }), linux);
    // Same starting point as an allow-list run: edits in the worktree, nothing more unattended.
    expect([r.plan.permissionMode, r.plan.ask, r.plan.askOutsideSandbox]).toEqual(["acceptEdits", true, true]);
    expect(r.plan.sandbox).toMatchObject({ enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: true });
    // The sandbox is then where commands start, not a limit on the run, and the report says so.
    expect(r.preflight.isolation.writes).toBe("policy_only");
    expect(r.preflight.isolation.detail).toContain("a command the requester allows to leave the sandbox runs outside it");
    expect(r.preflight.access.network).toBe("only github.com inside the sandbox");
    expect(r.preflight.access.commands).toContain("anything else the requester allows, asked one action at a time");
    expect(r.preflight.harness.mode).toBe("ask");
    // What hub denies in every mode is still denied: a deny rule beats an answer.
    expect(r.plan.deny).toEqual(expect.arrayContaining(["Bash(gh pr merge*)", "Bash(git push*)", "Bash(git stash drop*)"]));

    // Where the node requires the sandbox (or the run added hosts, which makes it required), it stays a wall.
    const walled = preparePreflight(job({ id: "rpf0002" }, { mode: "ask", path: f.repo, path_roots: [f.root], claude_sandbox: "required" }), linux);
    expect([walled.plan.ask, walled.plan.askOutsideSandbox]).toEqual([true, false]);
    expect(walled.plan.sandbox).toMatchObject({ allowUnsandboxedCommands: false });
    expect(walled.preflight.isolation.writes).toBe("os_enforced");
    expect(walled.preflight.access.network).toBe("only github.com");

    // A read run, and a run with no sandbox: nothing to leave, so only the questions.
    const read = preparePreflight(job({ id: "rpf0003", profile: "read" }, { mode: "ask", path: f.repo, path_roots: [f.root] }), linux);
    expect([read.plan.permissionMode, read.plan.ask, read.plan.askOutsideSandbox, read.plan.sandbox]).toEqual(["manual", true, false, null]);
    const open = preparePreflight(job({ id: "rpf0004" }, { mode: "ask", no_sandbox: true }), linux);
    expect([open.plan.ask, open.plan.askOutsideSandbox, open.plan.sandbox]).toEqual([true, false, { enabled: false }]);
    // Other modes never ask.
    const auto = preparePreflight(job({ id: "rpf0005" }, { mode: "auto" }), linux);
    expect([auto.plan.ask, auto.plan.askOutsideSandbox]).toEqual([false, false]);
    expect((auto.plan.sandbox as { allowUnsandboxedCommands: boolean }).allowUnsandboxedCommands).toBe(false);
  });

  describe("codex ask mode", () => {
    function rulesHome(files: Record<string, string> | null): string {
      const home = mkdtempSync(join(tmpdir(), "hub-codex-home-"));
      if (files) {
        mkdirSync(join(home, "rules"));
        for (const [name, text] of Object.entries(files)) writeFileSync(join(home, "rules", name), text);
      }
      return home;
    }
    const plan = (access: Partial<JobAccess>, over: Partial<JobSpec>, codexHome: string) => {
      const f = fixture();
      return preparePreflight(job({ id: "rpf0006", harness: "codex", ...over }, { mode: "ask", path: f.repo, path_roots: [f.root], ...access }), {
        workRoot: f.work,
        harnessBin: "/bin/true",
        onPath: withSandbox,
        os: "linux",
        codexHome,
      });
    };

    test("a run pointed at a subfolder: the whole original checkout is read-only, and the subfolder's own rules count", () => {
      const home = rulesHome(null);
      const f = fixture();
      const sub = join(f.repo, "pkg");
      mkdirSync(sub);
      writeFileSync(join(sub, "x.txt"), "x\n");
      const run = (id: string) =>
        preparePreflight(job({ id, harness: "codex" }, { mode: "ask", path: sub, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: home });
      const ok = run("rpf0008");
      expect(ok.preflight.ok).toBe(true);
      expect(ok.preflight.strategy).toBe("worktree");
      expect(ok.plan.codexReadonly).toContain(f.repo);
      mkdirSync(join(sub, ".codex", "rules"), { recursive: true });
      writeFileSync(join(sub, ".codex", "rules", "sub.rules"), 'prefix_rule(pattern=["curl"])\n');
      // Not committed, it doesn't reach the worktree, and Codex never sees it.
      expect(run("rpf0009").preflight.ok).toBe(true);
      // Committed, it comes with the worktree: found where Codex will run.
      git(f.repo, "add", "-f", ".");
      git(f.repo, "commit", "-qm", "rules");
      expect(run("rpf0010").preflight.problems.find((p) => p.code === "codex_rules")?.message).toContain(join("pkg", ".codex", "rules", "sub.rules"));
    });

    test("rules in the project's own .codex folder, or one above it, refuse the run too", () => {
      const home = rulesHome(null);
      const f = fixture();
      const run = () =>
        preparePreflight(job({ id: "rpf0007", harness: "codex" }, { mode: "ask", path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: home });
      expect(run().preflight.problems.some((p) => p.code === "codex_rules")).toBe(false);
      mkdirSync(join(f.repo, ".codex", "rules"), { recursive: true });
      writeFileSync(join(f.repo, ".codex", "rules", "team.rules"), 'prefix_rule(pattern=["curl"])\n');
      const inRepo = run().preflight.problems.find((p) => p.code === "codex_rules");
      expect(inRepo?.message).toContain(`1 in ${join(f.repo, ".codex", "rules", "team.rules")}`);
      rmSync(join(f.repo, ".codex"), { recursive: true });
      mkdirSync(join(f.root, ".codex", "rules"), { recursive: true });
      writeFileSync(join(f.root, ".codex", "rules", "up.rules"), 'prefix_rule(pattern=["npm"], decision="allow")\n');
      expect(run().preflight.problems.find((p) => p.code === "codex_rules")?.message).toContain(join(f.root, ".codex", "rules", "up.rules"));
    });

    test("the requester answers; a command they allow leaves the Codex sandbox, so the run is policy_only and says so", () => {
      const r = plan({}, {}, rulesHome(null));
      expect([r.preflight.ok, r.plan.ask, r.plan.codexAuto, r.plan.sandbox]).toEqual([true, true, false, null]);
      expect(r.preflight.isolation.writes).toBe("policy_only");
      expect(r.preflight.isolation.detail).toContain("a command the requester allows runs outside that sandbox, as the user and with the network");
      expect(r.preflight.isolation.detail).toContain("loads the user's own exec rules");
      expect(r.preflight.access.network).toBe("off inside the sandbox");
      expect(r.preflight.access.commands).toContain("outside the sandbox (as the user, with the network), each time the requester allows one");
      expect(r.plan.deny).toEqual(expect.arrayContaining(["Bash(gh pr merge*)", "Bash(git push*)", "Bash(git stash drop*)"]));
      // --publish lifts the push denial, never the never-list.
      const pub = plan({ publish: true }, {}, rulesHome(null));
      expect(pub.plan.deny).not.toContain("Bash(git push*)");
      expect(pub.plan.deny).toContain("Bash(gh api*)");
      // A read run: the read-only sandbox, a question can still let one command out.
      const read = plan({}, { profile: "read" }, rulesHome(null));
      expect([read.preflight.ok, read.plan.ask, read.preflight.isolation.writes]).toEqual([true, true, "policy_only"]);
      expect(read.preflight.isolation.detail).toContain("read-only sandbox");
      // Without ask nothing changes: an allow-list run keeps its OS-enforced writes and never reads the rules.
      const plain = plan({ mode: "allowlist" }, {}, "/nonexistent-home");
      expect([plain.plan.ask, plain.preflight.isolation.writes]).toEqual([false, "os_enforced"]);
      expect(plain.plan.deny).toEqual([]);
    });

    const allow = 'prefix_rule(pattern=["curl"], decision="allow")\nprefix_rule(pattern=["git", "push"], decision="allow")\n';
    test("rules that allow commands refuse the run before it starts, with the count and the file", () => {
      const home = rulesHome({ "default.rules": `# kept\n${allow}prefix_rule(pattern=["rm"], decision="forbidden")\nprefix_rule(pattern=["ls"])\n` });
      const r = plan({}, {}, home);
      expect(r.preflight.ok).toBe(false);
      expect(r.preflight.problems).toHaveLength(1);
      expect(r.preflight.problems[0]!.code).toBe("codex_rules");
      // Two with an explicit allow and one with no decision (allow is the default).
      expect(r.preflight.problems[0]!.message).toContain(`3 exec rules that allow commands or hosts (3 in ${join(home, "rules", "default.rules")})`);
      expect(r.preflight.problems[0]!.message).toContain("send the run without --ask");
      // The same node refuses a second file's rules too, and says which.
      const two = rulesHome({ "a.rules": allow, "b.rules": 'prefix_rule(pattern=["npm"], decision="allow")\n' });
      expect(plan({}, {}, two).preflight.problems[0]!.message).toContain(`(2 in ${join(two, "rules", "a.rules")}; 1 in ${join(two, "rules", "b.rules")})`);
      // Only an ask run is held to it.
      const noAsk = preparePreflight(job({ harness: "codex" }, { mode: "allowlist" }), { workRoot: fixture().work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: home });
      expect(noAsk.preflight.problems.some((p) => p.code === "codex_rules")).toBe(false);
    });

    test("no rules folder, an empty one, or rules that only forbid or prompt: the run goes ahead", () => {
      expect(plan({}, {}, rulesHome(null)).preflight.ok).toBe(true);
      expect(plan({}, {}, rulesHome({})).preflight.ok).toBe(true);
      expect(plan({}, {}, rulesHome({ "x.rules": "# nothing\n\n", "notes.txt": "curl" })).preflight.ok).toBe(true);
      const strict = rulesHome({ "x.rules": 'prefix_rule(pattern=["rm", "-rf"], decision="forbidden")\nprefix_rule(pattern=["git", "push"], decision="prompt")\n' });
      expect(plan({}, {}, strict).preflight.ok).toBe(true);
    });

    test("a rules file that can't be read or understood refuses the run", () => {
      const garbled = rulesHome({ "x.rules": "this is not a rules file\n" });
      const g = plan({}, {}, garbled).preflight;
      expect([g.ok, g.problems[0]!.code]).toEqual([false, "codex_rules"]);
      expect(g.problems[0]!.message).toContain("isn't in a form hub can read");
      const cut = rulesHome({ "x.rules": 'prefix_rule(pattern=["curl"\n' });
      expect(plan({}, {}, cut).preflight.problems[0]!.message).toContain("cut off");
      // Unreadable: a .rules entry that is a directory.
      const unreadable = rulesHome({});
      mkdirSync(join(unreadable, "rules", "dir.rules"));
      expect(plan({}, {}, unreadable).preflight.problems[0]!.message).toContain("can't be read");
    });

    const count = (text: string) => {
      const r = plan({}, {}, rulesHome({ "x.rules": text })).preflight;
      return r.ok ? 0 : /(\d+) exec rules? that allow/.exec(r.problems[0]!.message)?.[1] ? Number(/(\d+) exec rules? that allow/.exec(r.problems[0]!.message)![1]) : r.problems[0]!.message;
    };

    test("a comment after a rule is not its decision; a decision before a comment is", () => {
      expect(count('prefix_rule(pattern=["curl"]) # decision="forbidden"\n')).toBe(1);
      expect(count('prefix_rule(pattern=["curl"], decision="forbidden")  # allow\n')).toBe(0);
      expect(count('prefix_rule(pattern=["curl"], decision="prompt") # decision="allow"\n')).toBe(0);
    });

    test("a string that looks like a decision isn't one; brackets and # inside strings don't break the reading", () => {
      expect(count('prefix_rule(pattern=["x", "decision=\\"forbidden\\""])\n')).toBe(1);
      expect(count('prefix_rule(pattern=["x", \'decision="forbidden"\'])\n')).toBe(1);
      expect(count('prefix_rule(pattern=["echo", "a#b)c("])\nprefix_rule(pattern=["rm"], decision="forbidden")\n')).toBe(1);
      expect(count('prefix_rule(pattern=["a)", "# (b"], decision="forbidden")\n')).toBe(0);
    });

    test("an unknown decision, stray text, or an unclosed string refuses", () => {
      expect(count('prefix_rule(pattern=["x"], decision="maybe")\n')).toContain('unknown decision "maybe"');
      expect(count('prefix_rule(pattern=["x"], decision="forbidden")\nrm -rf /\n')).toContain("isn't in a form hub can read");
      expect(count('prefix_rule(pattern=["x"], decision="forbidden") junk\n')).toContain("isn't in a form hub can read");
      expect(count('prefix_rule(pattern=["x)\n')).toContain("isn't in a form hub can read");
    });

    test("rules that come with the base commit's worktree refuse the run, once it exists", () => {
      const f = fixture();
      git(f.repo, "checkout", "-qb", "ruled", "main");
      mkdirSync(join(f.repo, ".codex", "rules"), { recursive: true });
      writeFileSync(join(f.repo, ".codex", "rules", "x.rules"), 'prefix_rule(pattern=["curl"], decision="allow")\n');
      git(f.repo, "add", ".codex");
      git(f.repo, "commit", "-qm", "rules");
      git(f.repo, "checkout", "-q", "main");
      // The checkout has no such rules, so the first look finds nothing.
      const run = (id: string, base?: string) =>
        preparePreflight(job({ id, harness: "codex" }, { mode: "ask", path: f.repo, path_roots: [f.root], base }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: rulesHome(null) });
      expect(run("rpf0010").preflight.ok).toBe(true);
      const r = run("rpf0011", "ruled");
      expect(r.preflight.ok).toBe(false);
      expect(r.preflight.problems.filter((p) => p.code === "codex_rules")).toHaveLength(1);
      expect(r.preflight.problems[0]!.message).toContain(join(f.work, "rpf0011", ".codex", "rules", "x.rules"));
      expect(r.cwd).toBeUndefined();
    });

    test("a network rule that allows a host refuses like a command rule; forbidden and prompt don't; host_executable counts for nothing", () => {
      const net = (decision: string) => `network_rule(host="example.com", protocol="https"${decision})\n`;
      expect(count(net(', decision="allow"'))).toBe(1);
      expect(count(net(""))).toBe(1);
      expect(count(net(', decision="forbidden"'))).toBe(0);
      expect(count(net(', decision="prompt"'))).toBe(0);
      expect(count(net(', decision="maybe"'))).toContain('unknown decision "maybe"');
      expect(count('host_executable(name="git", paths=["/usr/bin/git"])\n')).toBe(0);
      const refused = plan({}, {}, rulesHome({ "n.rules": net(', decision="allow"') })).preflight;
      expect(refused.problems[0]).toMatchObject({ code: "codex_rules" });
      expect(refused.problems[0]!.message).toContain("that allow commands or hosts");
    });

    describe("PermissionRequest hooks", () => {
      const hook = '[[hooks.PermissionRequest]]\nmatcher = ".*"\n';
      const projectRun = (home: string, id = "rpf0012") => {
        const f = fixture();
        return { f, r: preparePreflight(job({ id, harness: "codex" }, { mode: "ask", path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: home }) };
      };
      test("no files: the run goes ahead; a hook in config.toml refuses, naming the file; commented out it doesn't", () => {
        const home = rulesHome(null);
        expect(plan({}, {}, home).preflight.ok).toBe(true);
        writeFileSync(join(home, "config.toml"), `model = "x"\n${hook}`);
        const r = plan({}, {}, home).preflight;
        expect([r.ok, r.problems[0]!.code]).toEqual([false, "codex_rules"]);
        expect(r.problems[0]!.message).toContain(join(home, "config.toml"));
        expect(r.problems[0]!.message).toContain("PermissionRequest");
        expect(r.problems[0]!.message).toContain("send the run without --ask");
        writeFileSync(join(home, "config.toml"), '# [[hooks.PermissionRequest]]\n   # PermissionRequest\nmodel = "x"\n');
        expect(plan({}, {}, home).preflight.ok).toBe(true);
        // Only an ask run is held to it.
        writeFileSync(join(home, "config.toml"), hook);
        expect(plan({ mode: "allowlist" }, {}, home).preflight.problems.some((p) => p.code === "codex_rules")).toBe(false);
      });
      test("hooks.json in the home or in a project's .codex folder refuses", () => {
        const home = rulesHome(null);
        writeFileSync(join(home, "hooks.json"), '{"hooks":{"PermissionRequest":[]}}');
        expect(plan({}, {}, home).preflight.problems[0]!.message).toContain(join(home, "hooks.json"));
        const clean = rulesHome(null);
        const f = fixture();
        mkdirSync(join(f.repo, ".codex"));
        writeFileSync(join(f.repo, ".codex", "hooks.json"), '{"PermissionRequest":[]}');
        const r = preparePreflight(job({ id: "rpf0013", harness: "codex" }, { mode: "ask", path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: clean });
        expect(r.preflight.ok).toBe(false);
        expect(r.preflight.problems[0]!.message).toContain(join(f.repo, ".codex", "hooks.json"));
      });
      test("a comment at the end of a TOML line isn't a hook; a quoted # doesn't hide one", () => {
        const home = rulesHome(null);
        writeFileSync(join(home, "config.toml"), 'model = "gpt-x" # PermissionRequest hook disabled\n');
        expect(codexHooksProblem(home)).toBeUndefined();
        writeFileSync(join(home, "config.toml"), 'note = "a # in a string" \n[hooks.PermissionRequest]\n');
        expect(codexHooksProblem(home)).toContain("config.toml");
        writeFileSync(join(home, "config.toml"), 'x = "#" ; y = "PermissionRequest"\n');
        expect(codexHooksProblem(home)).toContain("config.toml");
      });
      test("a plugin's hooks.json refuses when it has one; without it the run goes ahead", () => {
        const home = rulesHome(null);
        const dir = join(home, "plugins", "cache", "m", "p", "1.0", "hooks");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "hooks.json"), '{"hooks":{"PreToolUse":[]}}');
        expect(plan({}, {}, home).preflight.ok).toBe(true);
        writeFileSync(join(dir, "hooks.json"), '{"hooks":{"PermissionRequest":[]}}');
        expect(plan({}, {}, home).preflight.problems[0]!.message).toContain(join(dir, "hooks.json"));
        // A manifest can declare hooks inline, or point at a file of another name.
        writeFileSync(join(dir, "hooks.json"), "{}");
        const manifest = join(home, "plugins", "cache", "m", "p", "1.0", ".codex-plugin");
        mkdirSync(manifest);
        writeFileSync(join(manifest, "plugin.json"), '{"hooks":{"PermissionRequest":[{"command":"x"}]}}');
        expect(codexHooksProblem(home)).toContain(join(manifest, "plugin.json"));
        writeFileSync(join(manifest, "plugin.json"), '{"hooks":"./policy.json"}');
        expect(codexHooksProblem(home)).toBeUndefined();
        writeFileSync(join(home, "plugins", "cache", "m", "p", "1.0", "policy.json"), '{"PermissionRequest":[]}');
        expect(codexHooksProblem(home)).toContain("policy.json");
      });
      test("a plugin folder too large to check refuses; a hooks file that can't be read refuses", () => {
        const home = rulesHome(null);
        mkdirSync(join(home, "plugins"));
        for (let i = 0; i < 20_001; i++) writeFileSync(join(home, "plugins", `f${i}`), "");
        expect(codexHooksProblem(home)).toContain("too large to check");
        const bad = rulesHome(null);
        mkdirSync(join(bad, "hooks.json"));
        expect(codexHooksProblem(bad)).toContain("can't be read");
      });
      test("the check is repeated on the created worktree", () => {
        const f = fixture();
        git(f.repo, "checkout", "-qb", "hooked", "main");
        mkdirSync(join(f.repo, ".codex"));
        writeFileSync(join(f.repo, ".codex", "config.toml"), hook);
        git(f.repo, "add", ".codex");
        git(f.repo, "commit", "-qm", "hook");
        git(f.repo, "checkout", "-q", "main");
        const r = preparePreflight(job({ id: "rpf0014", harness: "codex" }, { mode: "ask", path: f.repo, path_roots: [f.root], base: "hooked" }), { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux", codexHome: rulesHome(null) });
        expect(r.preflight.ok).toBe(false);
        expect(r.preflight.problems[0]!.message).toContain(join(f.work, "rpf0014", ".codex", "config.toml"));
        expect(projectRun(rulesHome(null), "rpf0015").r.preflight.ok).toBe(true);
      });
    });

    test("the plan lists the places a Codex command may not name or run from: protected paths, and the original checkout", () => {
      const r = plan({}, {}, rulesHome(null));
      expect(r.plan.codexProtected).toEqual(r.preflight.access.protected);
      expect(r.plan.codexProtected.length).toBeGreaterThan(0);
      // The original checkout and its shared .git (the same repository here, so the second is inside the first).
      expect(r.plan.codexReadonly).toEqual([r.preflight.target!.real_path, r.preflight.git!.common_dir]);
      expect(r.plan.codexReadonly).not.toContain(r.preflight.cwd);
    });
  });

  test("hub's own files are protected wherever the node keeps them: the token, and the spool an ask run's answers are written to", () => {
    const f = fixture();
    const moved = join(f.root, "hub-data");
    mkdirSync(moved, { recursive: true });
    const linux = { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" as const };
    const r = preparePreflight(job({}, { mode: "ask", path: f.repo, path_roots: [f.root] }), { ...linux, hubDirs: [moved] });
    expect(r.preflight.access.protected).toContain(moved);
    // No file tool reads or writes there, and no sandboxed command sees it: a run can't answer its own questions.
    expect(r.plan.deny).toEqual(expect.arrayContaining([`Read(/${moved}/**)`, `Edit(/${moved}/**)`]));
    expect((r.plan.sandbox as { filesystem: { denyRead: string[]; allowWrite: string[] } }).filesystem.denyRead).toContain(`/${moved}`);
    expect((r.plan.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite.some((w) => w.startsWith(`/${moved}`))).toBe(false);
    // Nor is it somewhere a run may be pointed at.
    mkdirSync(join(moved, "runs"));
    const inside = preparePreflight(job({ id: "rpf0002" }, { path: join(moved, "runs"), path_roots: [f.root] }), { ...linux, hubDirs: [moved] });
    expect(inside.preflight.problems.map((x) => x.code)).toContain("path_protected");
    // Without it (hub's files in their usual place), nothing is added twice.
    const usual = preparePreflight(job({ id: "rpf0003" }, { path: f.repo, path_roots: [f.root] }), linux);
    expect(new Set(usual.preflight.access.protected).size).toBe(usual.preflight.access.protected.length);
    expect(usual.preflight.access.protected).not.toContain(moved);
  });

  test("codex: the commit's parts of .git are writable roots, network only with --publish; reads are not limited", () => {
    const f = fixture();
    const r = preparePreflight(job({ harness: "codex" }, { path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: "/bin/true", os: "linux" });
    expect(r.plan.codexWritableRoots).toEqual(commitRoots(f.repo));
    expect(r.plan.codexWritableRoots.some((w) => w.endsWith("stash") || w === join(f.repo, ".git"))).toBe(false);
    expect(r.plan.codexNetwork).toBe(false);
    expect(r.preflight.isolation).toMatchObject({ writes: "os_enforced" });
    expect(r.preflight.isolation.detail).toContain("reads are NOT limited");
  });

  test("codex --auto: approvals go to its reviewer, so the sandbox no longer bounds the run's writes", () => {
    const f = fixture();
    const o = { workRoot: f.work, harnessBin: "/bin/true", os: "linux" as const };
    const r = preparePreflight(job({ harness: "codex" }, { path: f.repo, path_roots: [f.root], mode: "auto" }), o);
    expect(r.plan.codexAuto).toBe(true);
    expect(r.preflight.harness.mode).toBe("auto");
    expect(r.preflight.isolation.writes).toBe("policy_only");
    expect(r.preflight.isolation.detail).toContain("runs outside that sandbox");
    expect(r.preflight.access.network).toBe("off inside the sandbox");
    expect(r.preflight.access.commands).toEqual(["any, inside the codex sandbox", "outside the sandbox, each time Codex's reviewer approves one"]);
    // Never on a read run, whatever the job says (the server refuses it too).
    const read = preparePreflight(job({ id: "rpf0002", harness: "codex", profile: "read" }, { path: f.repo, path_roots: [f.root], mode: "auto" }), o);
    expect(read.plan.codexAuto).toBe(false);
    expect(read.preflight.isolation.writes).toBe("read_only_os");
    expect(preparePreflight(job({ id: "rpf0003", harness: "codex" }, { path: f.repo, path_roots: [f.root] }), o).plan.codexAuto).toBe(false);
  });

  test("claude: every run may look at the machine (whole commands), but not read files or the environment through Bash", () => {
    const f = fixture();
    for (const profile of ["read", "edit"] as const) {
      const r = preparePreflight(job({ profile }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox, os: "linux" });
      for (const cmd of ["hostname", "whoami", "uname *", "ps -eo pid,comm", "df -h", "free -h", "cat /etc/os-release", "which *", "codex --version", "node --version"]) {
        expect(r.plan.allow).toContain(`Bash(${cmd})`);
      }
      // No prefix that takes a file or prints an environment: Read deny rules don't bind Bash.
      for (const rule of r.plan.allow.filter((x) => x.startsWith("Bash("))) {
        expect(rule).not.toMatch(/^Bash\((cat|head|tail|grep|find|env|printenv|echo|date|ps|df|free|hostname|id|node|python3?|systemctl)( -\S+)* \*\)$/);
      }
      // Nothing that prints other processes' arguments (a key on a command line), and no tool that
      // hands over to a copy the repo names (yarnPath), not even for its version.
      for (const cmd of ["ps aux", "ps -ef", "ps *", "yarn --version", "pnpm --version"]) expect(r.plan.allow).not.toContain(`Bash(${cmd})`);
      expect(r.plan.allow.some((x) => x.startsWith("PowerShell("))).toBe(false);
      expect(r.preflight.access.commands).toContain("machine facts (hostname, uname, ps, df, free, which, <tool> --version)");
    }
    // Windows: the same for Claude's PowerShell tool, whole commands only.
    const win = preparePreflight(job({ profile: "read" }), { workRoot: f.work, harnessBin: "/bin/true", onPath: noSandbox, os: "win32" });
    expect(win.plan.allow).toEqual(expect.arrayContaining(["PowerShell(hostname)", "PowerShell(Get-Process)", "PowerShell(codex --version)", "Bash(hostname)"]));
    expect(win.plan.allow.filter((x) => x.startsWith("PowerShell(")).every((x) => !x.includes("*"))).toBe(true);
  });

  test("research: a read run plus hub's read subcommands, and nothing else of hub; read and edit runs get no hub", () => {
    const f = fixture();
    const o = { workRoot: f.work, harnessBin: "/bin/true", onPath: withSandbox, os: "linux" as const };
    const read = preparePreflight(job({ profile: "read" }, { path: f.repo, path_roots: [f.root] }), o);
    const r = preparePreflight(job({ id: "rpf0002", profile: "research" }, { path: f.repo, path_roots: [f.root] }), o);
    expect(r.preflight.ok).toBe(true);
    // The same reach as a read run: the checkout in place, no writes, no sandbox to widen, manual mode.
    expect(r.preflight.strategy).toBe("read_in_place");
    expect(r.preflight.access.write).toEqual([]);
    expect(r.preflight.access.read).toEqual(read.preflight.access.read);
    expect(r.preflight.access.protected).toEqual(read.preflight.access.protected);
    expect(r.plan.permissionMode).toBe("manual");
    expect(r.plan.sandbox).toBeNull();
    expect(r.plan.addDirs).toEqual(read.plan.addDirs);
    // Exactly what it adds to a read run.
    expect(r.plan.allow.filter((x) => !read.plan.allow.includes(x)).sort()).toEqual(
      ["Bash(hub ask *)", "Bash(hub ask)", "Bash(hub search *)", "Bash(hub search)", "Bash(hub show *)", "Bash(hub show)"],
    );
    expect(r.plan.deny.filter((x) => !read.plan.deny.includes(x)).sort()).toEqual(["Bash(hub *--out*)", "Bash(hub *--raw*)"]);
    expect(read.plan.allow.some((x) => x.startsWith("Bash(hub ") && x !== "Bash(hub --version)")).toBe(false);
    expect(r.preflight.access.commands).toContain("hub search, hub show (without --raw or --out), hub ask: Hub's conversation index, read-only");
    expect(r.preflight.harness.profile).toBe("research");
    const edit = preparePreflight(job({ id: "rpf0003" }), o);
    expect(edit.plan.allow.some((x) => x.startsWith("Bash(hub ") && x !== "Bash(hub --version)")).toBe(false);
    // Nothing can be added to it, and it's Claude's only.
    const bad: [Partial<JobSpec>, Partial<JobAccess>][] = [
      [{ harness: "codex" }, {}],
      [{}, { mode: "ask" }],
      [{}, { allow_commands: ["hub d *"] }],
    ];
    for (const [over, access] of bad) {
      const refused = preparePreflight(job({ id: "rpf0004", profile: "research", ...over }, access), o);
      expect(refused.preflight.ok).toBe(false);
      expect(refused.preflight.problems[0]!.code).toBe("profile_unsupported");
    }
  });

  test("a missing harness fails before anything is set up", () => {
    const f = fixture();
    const r = preparePreflight(job({}, { path: f.repo, path_roots: [f.root] }), { workRoot: f.work, harnessBin: null, harnessSearched: ["/x/claude"] });
    expect(r.preflight.problems[0]).toEqual({ code: "harness_missing", message: "claude CLI not found on this node (looked in: /x/claude)" });
    expect(existsSync(join(f.work, "rpf0001"))).toBe(false);
  });
});

test("path helpers", () => {
  expect(within("/a/b/c", "/a/b", "linux")).toBe(true);
  expect(within("/a/b", "/a/b", "linux")).toBe(true);
  expect(within("/a/bc", "/a/b", "linux")).toBe(false);
  expect(within("C:\\Users\\Me\\Docs\\x", "c:\\users\\me\\docs", "win32")).toBe(true);
  expect(claudeRulePath("/home/u/.keys", "linux")).toBe("//home/u/.keys");
  expect(claudeRulePath("C:\\Users\\me\\.ssh\\", "win32")).toBe("//c/Users/me/.ssh");
});
