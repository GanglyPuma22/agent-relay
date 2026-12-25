import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { buildInvocation, runEnv, runPath } from "../src/agent/exec/harness.ts";
import { hubExecutable, hubExecutableDir } from "../src/shared/hub-exe.ts";
import { prepareWorkdir } from "../src/agent/exec/workdir.ts";
import { formatStep } from "../src/cli/runs.ts";
import { loadConfig } from "../src/config/load.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { claimRun, createRun, finishRun, getRunLog, progressRun, replyRun, startRun } from "../src/server/runs.ts";
import type { EventRole, JobSpec, SessionEventOut } from "../src/shared/api.ts";

describe("nodes.<node>.run_path", () => {
  const job: JobSpec = {
    id: "rabc234",
    requester: "atticpc",
    harness: "codex",
    model: null,
    profile: "read",
    title: "t",
    prompt: "p",
    timeout_seconds: 60,
    repo: null,
    repo_path: null,
    repo_policy: null,
    created_at: 0,
  };
  const opts = (pathPrepend?: string[]) => ({ bin: "x", cwd: "/tmp", spoolDir: mkdtempSync(join(tmpdir(), "hub-rp-")), sessionId: "s", pathPrepend });

  test("its directories go first on the run's PATH, ~ expanded; one PATH key only", () => {
    const saved = process.env.Path;
    process.env.Path = "/from/windows-style/key";
    try {
      const env = buildInvocation(job, opts(["~/tools/bin", "/opt/x/bin"])).env;
      expect(env.PATH!.split(delimiter).slice(0, 2)).toEqual([join(homedir(), "tools/bin"), "/opt/x/bin"]);
      expect(Object.keys(env).filter((k) => k.toUpperCase() === "PATH")).toEqual(["PATH"]);
    } finally {
      if (saved === undefined) delete process.env.Path;
      else process.env.Path = saved;
    }
    expect(buildInvocation(job, opts()).env.PATH).toBe(buildInvocation(job, opts([])).env.PATH);
  });

  test("a hub.yaml repo's worktree is added with the run's environment (git and hooks from its PATH)", () => {
    const repo = mkdtempSync(join(tmpdir(), "hub-wd-repo-"));
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const root = mkdtempSync(join(tmpdir(), "hub-wd-"));
    const repoJob = { ...job, id: "rwd0001", profile: "edit" as const, repo: "app", repo_path: repo, repo_policy: "worktree" as const };
    expect(() => prepareWorkdir(repoJob, root, { PATH: "/nonexistent" })).toThrow("git worktree add failed");
    expect(prepareWorkdir(repoJob, root, { ...process.env })).toMatchObject({ cwd: join(root, "rwd0001"), branch: "hub/rwd0001" });
  });

  test("entries still relative after expansion are dropped; the rest are normalized", () => {
    expect(runPath("/usr/bin", ["bin", "./x", "~/a/../b", "/opt//y/"])!.split(delimiter).slice(0, 2)).toEqual([join(homedir(), "b"), "/opt/y/"]);
  });

  test("the server leaves ~ in a node's paths for the node to expand with its own home", () => {
    const file = join(mkdtempSync(join(tmpdir(), "hub-cfg-")), "hub.yaml");
    writeFileSync(
      file,
      [
        "version: 1",
        "services: { hub: { url: http://127.0.0.1:7440, listen: 127.0.0.1:7440 } }",
        "auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }",
        "nodes:",
        "  gpu: { os: linux, harnesses: { claude: { home: ~/.claude }, openclaw: { notify: { bin: ~/bin/openclaw } } }, run_path: [~/.deno/bin], path_roots: [~/code] }",
        "repos: { app: { policy: readonly, paths: { gpu: ~/code/app } } }",
        "secrets: { env_files: [~/keys.env] }",
        "redact: { never_ship_paths: [~/private-notes] }",
      ].join("\n"),
    );
    const { config, version } = loadConfig(file);
    const node = config.nodes.gpu!;
    expect(node.run_path).toEqual(["~/.deno/bin"]);
    expect(node.path_roots).toEqual(["~/code"]);
    // Expanded here, a machine with another home folder would look in a place it doesn't have, and collect nothing.
    expect(node.harnesses).toEqual({ claude: { home: "~/.claude" }, openclaw: { notify: { bin: "~/bin/openclaw" } } });
    expect(config.repos!.app!.paths).toEqual({ gpu: "~/code/app" });
    // Not the plain hash of the file, as in older builds: agents then fetch these settings again without an edit to it.
    expect(version).not.toBe(createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12));
    expect(config.redact!.never_ship_paths).toEqual(["~/private-notes"]); // matched under any home folder
    expect(config.secrets!.env_files).toEqual([join(homedir(), "keys.env")]); // the server's own path
  });
});

describe("hub runs log", () => {
  const ev = (seq: number, ts: number, role: EventRole, text: string, tool_name: string | null = null): SessionEventOut => ({ seq, ts, role, tool_name, text });

  const SID = "30b1a529-2bf3-4734-891a-c2c62270a484";
  const T0 = Date.parse("2026-10-01T10:00:00Z");
  const c = hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: { claude: {} } } },
    targets: { "atticpc:claude": {} },
    rules: { dispatch_matrix: { atticpc: ["*"] } },
  });
  function seeded(events: [seq: number, ts: number, prompt?: string][]) {
    const d = openDb(":memory:");
    migrate(d, MIGRATIONS);
    d.query("INSERT INTO sessions (id, node, harness, native_id, kind) VALUES (?, 'atticpc', 'claude', ?, 'hub_run')").run(`atticpc:claude:${SID}`, SID);
    const add = d.query("INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES (?, ?, ?, ?, ?, 1, 0)");
    for (const [seq, ts, prompt] of events) add.run(`atticpc:claude:${SID}`, seq, ts, prompt ? "user" : "assistant", prompt ?? `step ${seq}`);
    return d;
  }
  const MIN = 60_000;

  test("a run's steps are its own: neighbouring turns split the gap between them, even for a quick reply", () => {
    // The run: T0 .. T0+10m. Its reply starts 20 s after that (inside the clock-skew margin) and ends at T0+15m.
    // Step 4 is the run's (before the gap's middle, T0+10m10s), step 5 the reply's; 1 and 7 are outside both.
    const d = seeded([
      [1, T0 - 2 * MIN],
      [2, T0 + 1_000],
      [3, T0 + 10 * MIN - 1_000],
      [4, T0 + 10 * MIN + 5_000],
      [5, T0 + 10 * MIN + 15_000],
      [6, T0 + 14 * MIN],
      [7, T0 + 30 * MIN],
    ]);
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", first.id, { session_native_id: SID }, T0);
    finishRun(d, c, "atticpc", first.id, { state: "needs_input", question: "?" }, T0 + 10 * MIN);
    const reply = replyRun(d, c, "atticpc", first.id, { prompt: "b" }, T0 + 10 * MIN + 10_000);
    claimRun(d, c, "atticpc", T0 + 10 * MIN + 20_000);
    startRun(d, c, "atticpc", reply.id, { session_native_id: SID }, T0 + 10 * MIN + 20_000);
    finishRun(d, c, "atticpc", reply.id, { state: "succeeded" }, T0 + 15 * MIN);
    const log = (id: string, tail = 30) => getRunLog(d, id, tail, T0 + 40 * MIN)!;
    expect(log(first.id).events.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(log(reply.id).events.map((e) => e.seq)).toEqual([5, 6]);
    expect(log(first.id).session_id).toBe(`atticpc:claude:${SID}`);
    // The last `tail` steps, in order, and how many came before them.
    expect(log(first.id, 2)).toMatchObject({ earlier: 1, events: [{ seq: 3 }, { seq: 4 }] });
  });

  // The node's clock is 100 s ahead of the hub's (more than the minute allowed for). The run: T0 .. T0+10m;
  // its reply starts 20 s later and ends at T0+15m. Step 7 is a later interactive turn in the same session.
  // Without `replyPrompt`, the reply's prompt isn't indexed as one (yet), so its bounds fall back to times.
  function skewed(replyPrompt: string | undefined) {
    const skew = 100_000;
    const d = seeded([
      [1, T0 + 1_000 + skew, "Build the app\n  for iOS"],
      [2, T0 + 5 * MIN + skew],
      [3, T0 + 10 * MIN - 1_000 + skew],
      [4, T0 + 10 * MIN + 21_000 + skew, replyPrompt],
      [5, T0 + 14 * MIN + skew],
      [6, T0 + 15 * MIN - 1_000 + skew],
      [7, T0 + 30 * MIN + skew, "something else"],
    ]);
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "Build the app for iOS" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", first.id, { session_native_id: SID }, T0);
    finishRun(d, c, "atticpc", first.id, { state: "needs_input", question: "?" }, T0 + 10 * MIN);
    const reply = replyRun(d, c, "atticpc", first.id, { prompt: "use main" }, T0 + 10 * MIN + 10_000);
    claimRun(d, c, "atticpc", T0 + 10 * MIN + 20_000);
    startRun(d, c, "atticpc", reply.id, { session_native_id: SID }, T0 + 10 * MIN + 20_000);
    finishRun(d, c, "atticpc", reply.id, { state: "succeeded" }, T0 + 15 * MIN);
    const seqs = (id: string) => getRunLog(d, id, 30, T0 + 40 * MIN)!.events.map((e) => e.seq);
    return [seqs(first.id), seqs(reply.id)];
  }

  test("found prompts bound each turn by sequence, so a node clock far off still splits them right", () => {
    expect(skewed("use main")).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });

  test("a prompt that isn't found falls back to times, moved onto the node's clock by one that is", () => {
    expect(skewed(undefined)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });

  test("a running run's log comes from the session the node reported, up to now", () => {
    const d = seeded([[1, T0 + 1_000], [2, T0 + 5 * MIN]]);
    const run = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    expect(getRunLog(d, run.id, 30, T0)).toMatchObject({ state: "queued", session_id: null, events: [] });
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", run.id, {}, T0);
    progressRun(d, c, "atticpc", run.id, { session_native_id: SID }, T0 + 1_000);
    const log = getRunLog(d, run.id, 30, T0 + 2 * MIN)!;
    expect(log).toMatchObject({ state: "running", session_id: `atticpc:claude:${SID}`, earlier: 0 });
    expect(log.events.map((e) => e.seq)).toEqual([1]); // step 2 is later than now plus the margin
    expect(getRunLog(d, "rnope22", 30, T0)).toBeNull();
  });

  test("steps print compactly: the command (even from cut-off JSON), a few result lines, the message start", () => {
    const cut = `{"command":"export PATH=\\"$HOME/x\\"; cd /w && npx eas-cli build --platform ios --profile production`;
    expect(formatStep(ev(1, 0, "tool_call", cut, "Bash"))[0]).toEndWith('Bash: export PATH="$HOME/x"; cd /w && npx eas-cli build --platform ios --profile production');
    expect(formatStep(ev(1, 0, "tool_call", '{"file_path":"/w/a.ts","old_string":"x"}', "Edit"))[0]).toEndWith("Edit: /w/a.ts");
    const result = formatStep(ev(2, 0, "tool_result", "a\nb\nc\nd\ne\nf"));
    expect(result).toHaveLength(5);
    expect(result[4]).toContain("2 more lines");
    expect(formatStep(ev(3, 0, "user", "line one\nline two"))).toHaveLength(1);
  });
});

describe("hub on a run's PATH", () => {
  test("runEnv appends the hub executable's folder after the existing PATH, reading a Windows `Path` key", () => {
    const env = runEnv(["/opt/rp"], { Path: `/usr/bin${delimiter}/bin`, HOME: "/h" }, "/opt/hubdir");
    expect(Object.keys(env).filter((k) => k.toUpperCase() === "PATH")).toEqual(["PATH"]);
    const parts = env.PATH!.split(delimiter);
    expect(parts[0]).toBe("/opt/rp");
    expect(parts.at(-1)).toBe("/opt/hubdir");
    expect(parts.indexOf("/usr/bin")).toBeLessThan(parts.indexOf("/bin"));
    expect(parts.indexOf("/bin")).toBeLessThan(parts.indexOf("/opt/hubdir"));
    expect(runEnv([], { PATH: `/a${delimiter}/opt/hubdir${delimiter}/b` }, "/opt/hubdir").PATH!.split(delimiter).filter((d) => d === "/opt/hubdir")).toHaveLength(1);
  });

  test("end to end: Windows `Path` casing + hubw.exe execPath → hub.exe's folder resolves last on PATH", () => {
    const hubDir = hubExecutableDir("C:\\Program Files\\hub\\hubw.exe", "win32");
    expect(hubDir).toBe("C:\\Program Files\\hub");
    const env = runEnv([], { Path: `C:\\Windows\\System32${delimiter}C:\\tools`, USERPROFILE: "C:\\Users\\me" }, hubDir);
    expect("Path" in env).toBe(false);
    // Compared as strings: on the Linux test host the delimiter is ":" and would split drive letters.
    const userPath = `C:\\Windows\\System32${delimiter}C:\\tools`;
    expect(env.PATH!.includes(userPath)).toBe(true);
    expect(env.PATH!.endsWith(`${userPath}${delimiter}C:\\Program Files\\hub`)).toBe(true);
  });

  test("hubExecutable: hubw.exe points at hub.exe beside it; bun from source has none", () => {
    expect(hubExecutable("C:\\hub\\hubw.exe", "win32", () => true)).toBe("C:\\hub\\hub.exe");
    expect(hubExecutable("C:\\hub\\HUBW.EXE", "win32", () => false)).toBe("C:\\hub\\HUBW.EXE");
    expect(hubExecutableDir("C:\\hub\\hubw.exe", "win32")).toBe("C:\\hub");
    expect(hubExecutable("/home/u/.local/bin/hub", "linux")).toBe("/home/u/.local/bin/hub");
    expect(hubExecutable("/usr/bin/bun", "linux")).toBeUndefined();
    expect(hubExecutableDir("C:\\bun\\bun.exe", "win32")).toBeUndefined();
  });
});
