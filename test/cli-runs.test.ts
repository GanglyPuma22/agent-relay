import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { run as delegateRun } from "../src/cli/delegate.ts";
import { exitCodeFor, formatRunDetail, run as runsRun } from "../src/cli/runs.ts";
import { run as skillRun } from "../src/cli/skill.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { RunDetail, RunListResponse, Scope } from "../src/shared/api.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

function testConfig(): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } },
      laptop: { os: "windows", harnesses: { codex: {} } },
    },
    targets: {
      "atticpc:claude": { default_model: "sonnet" },
      "atticpc:openclaw": {},
      "laptop:codex": {},
    },
    rules: { dispatch_matrix: { atticpc: ["*"] } },
  });
}

function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "hub-cli-runs-server-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir, port: 0 });
  return { db, server, baseUrl: `http://127.0.0.1:${server.port}` };
}

/** Enrolls one "atticpc" token, points HUB_CONFIG_DIR at a fresh node.json, and returns a restore(). */
async function setup(): Promise<{
  baseUrl: string;
  token: string;
  server: ReturnType<typeof createServer>;
  restore: () => void;
}> {
  const { db, server, baseUrl } = startServer();
  const scopes: Scope[] = ["search", "dispatch", "claim"];
  const { code } = createEnrollCode(db, "atticpc", scopes, 10);
  const enrollRes = await fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
  });
  const { token } = (await enrollRes.json()) as { token: string };

  const savedConfigDir = process.env.HUB_CONFIG_DIR;
  process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-cli-runs-config-"));
  writeNodeFile({ server_url: baseUrl, node: "atticpc", token });

  return {
    baseUrl,
    token,
    server,
    restore: () => {
      server.stop(true);
      if (savedConfigDir === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = savedConfigDir;
    },
  };
}

/** Authenticated call against the in-process server, as a node's agent would make it. */
function call(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Plays the node side of a run: claims whatever is queued (or `id`, if
 * given), reports `start`, then `finish` with `finishBody`. Mirrors what a
 * real node's agent does after `hub d` queues a run.
 */
async function simulateNodeFinish(
  baseUrl: string,
  token: string,
  finishBody: Record<string, unknown>,
  id?: string,
): Promise<string> {
  const claimRes = await call(baseUrl, token, "GET", "/v1/jobs/claim?wait=5");
  const { job } = (await claimRes.json()) as { job: { id: string } | null };
  const runId = id ?? job?.id;
  if (!runId) throw new Error("simulateNodeFinish: nothing was claimed");
  await call(baseUrl, token, "POST", `/v1/runs/${runId}/start`, { cwd: "/w" });
  await call(baseUrl, token, "POST", `/v1/runs/${runId}/finish`, finishBody);
  return runId;
}

/**
 * The in-process server's own access-log line (`POST /v1/runs 201 ...`) is
 * printed via the same global console.log our capture() intercepts. Strip
 * those lines before parsing so JSON output isn't corrupted by interleaving.
 */
function parseJsonStdout(stdout: string): unknown {
  const jsonOnly = stdout
    .split("\n")
    .filter((line) => !/^(GET|POST|PUT|DELETE)\s+\S+\s+\d+\s+\S+\s+\d+ms$/.test(line))
    .join("\n");
  return JSON.parse(jsonOnly);
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => outLines.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => errLines.push(a.map(String).join(" "));
  try {
    const code = await fn();
    return { code, stdout: outLines.join("\n"), stderr: errLines.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("hub d / delegate (CLI)", () => {
  test("service-looking prompt options after -- still queue an ordinary run", async () => {
    const { restore } = await setup();
    try {
      const { code, stdout } = await capture(() => delegateRun([
        "--to", "atticpc:claude", "--json", "--", "--environment=claude",
      ]));
      expect(code).toBe(0);
      expect((parseJsonStdout(stdout) as RunDetail).prompt).toBe("--environment=claude");
    } finally {
      restore();
    }
  });

  test("--to atticpc:claude ... --json queues a run with the target's default model and edit profile", async () => {
    const { restore } = await setup();
    try {
      const { code, stdout } = await capture(() => delegateRun(["--to", "atticpc:claude", "hello there", "--json"]));
      expect(code).toBe(0);
      const run = parseJsonStdout(stdout) as RunDetail;
      expect(run.state).toBe("queued");
      expect(run.model).toBe("sonnet");
      expect(run.profile).toBe("edit");
      expect(run.access!.mode).toBe("auto");
      expect(run.prompt).toBe("hello there");
    } finally {
      restore();
    }
  });

  test("a lone \"-\" positional reads the prompt from injected stdin; a model in --to is used", async () => {
    const { restore } = await setup();
    try {
      const { code, stdout } = await capture(() =>
        delegateRun(["--to", "atticpc:openclaw:opencode-go/deepseek-v4-pro", "-", "--json"], {
          readStdin: async () => "from stdin",
          isStdinTTY: false,
        }),
      );
      expect(code).toBe(0);
      const run = parseJsonStdout(stdout) as RunDetail;
      expect(run.prompt).toBe("from stdin");
      expect(run.model).toBe("opencode-go/deepseek-v4-pro");
    } finally {
      restore();
    }
  });

  test("usage and target errors", async () => {
    const { restore } = await setup();
    try {
      expect((await capture(() => delegateRun(["--to", "atticpc", "x"]))).code).toBe(2);
      // No --to means routing, which this server hasn't set up.
      const unrouted = await capture(() => delegateRun(["x"]));
      expect(unrouted.code).toBe(1);
      expect(unrouted.stderr).toContain("automatic routing isn't set up");
      expect((await capture(() => delegateRun(["--to", "atticpc:claude:haiku", "--model", "opus", "x"]))).code).toBe(2);

      const unknown = await capture(() => delegateRun(["--to", "nowhere:claude", "x"]));
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain("unknown_target");
    } finally {
      restore();
    }
  });

  test("--wait resolves once the simulated node finishes the run", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const waitedPromise = capture(() => delegateRun(["--to", "atticpc:claude", "--wait", "x"]));
      await simulateNodeFinish(baseUrl, token, { state: "succeeded", final_text: "done delegating" });
      const waited = await waitedPromise;
      expect(waited.code).toBe(0);
      expect(waited.stdout).toContain("done delegating");
    } finally {
      restore();
    }
  });
});

describe("hub d: paths and permissions (CLI)", () => {
  test("the access flags go into the request", async () => {
    const { restore } = await setup();
    try {
      const { code, stdout } = await capture(() =>
        delegateRun([
          "--to", "atticpc:claude", "--path", "/home/u/code/app", "--base", "pr:41", "--read-path", "/home/u/a", "--read-path", "/home/u/b",
          "--authorize-paths", "--auto", "--publish", "--allow-command", "make lint", "--no-sandbox", "--json", "fix it",
        ]),
      );
      expect(code).toBe(0);
      const run = parseJsonStdout(stdout) as RunDetail;
      expect(run.access).toEqual({
        path: "/home/u/code/app",
        read_paths: ["/home/u/a", "/home/u/b"],
        authorize_paths: true,
        base: "pr:41",
        in_place: false,
        mode: "auto",
        publish: true,
        allow_commands: ["make lint"],
        check: false,
        no_sandbox: true,
      });
    } finally {
      restore();
    }
  });

  test("--check needs no prompt, never reads piped stdin, and waits for the preflight report", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      let read = false;
      const checked = capture(() =>
        delegateRun(["--to", "atticpc:claude", "--path", "/home/u/code/app", "--check"], {
          isStdinTTY: false,
          readStdin: async () => {
            read = true;
            return "";
          },
        }),
      );
      await simulateNodeFinish(baseUrl, token, { state: "failed", error: "preflight: path_missing: /home/u/code/app does not exist", error_kind: "preflight" });
      const out = await checked;
      expect(read).toBe(false);
      expect(out.code).not.toBe(0);
      expect(out.stdout).toContain("path_missing");
      expect((await capture(() => delegateRun(["--path", "/x", "task"]))).code).toBe(2);
    } finally {
      restore();
    }
  });
});

describe("hub runs (CLI)", () => {
  test("list shows the created runs; --json parses as a RunListResponse", async () => {
    const { restore } = await setup();
    try {
      const a = parseJsonStdout(
        (await capture(() => delegateRun(["--to", "atticpc:claude", "task a", "--json"]))).stdout,
      ) as RunDetail;
      const b = parseJsonStdout(
        (await capture(() => delegateRun(["--to", "atticpc:openclaw", "task b", "--json"]))).stdout,
      ) as RunDetail;

      const list = await capture(() => runsRun([]));
      expect(list.code).toBe(0);
      expect(list.stdout).toContain(a.id);
      expect(list.stdout).toContain(b.id);

      const listJson = await capture(() => runsRun(["list", "--json"]));
      const parsed = parseJsonStdout(listJson.stdout) as RunListResponse;
      expect(parsed.runs.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    } finally {
      restore();
    }
  });

  test("cancel reports cancelled; show --json reflects it", async () => {
    const { restore } = await setup();
    try {
      const created = parseJsonStdout(
        (await capture(() => delegateRun(["--to", "atticpc:claude", "to cancel", "--json"]))).stdout,
      ) as RunDetail;

      const cancelled = await capture(() => runsRun(["cancel", created.id]));
      expect(cancelled.code).toBe(0);
      expect(cancelled.stdout).toContain(`run ${created.id}: cancelled`);

      const shown = await capture(() => runsRun(["show", created.id, "--json"]));
      const parsedShown = parseJsonStdout(shown.stdout) as RunDetail;
      expect(parsedShown.state).toBe("cancelled");
    } finally {
      restore();
    }
  });

  test("wait resolves 0 with the final text once the simulated node succeeds", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const created = parseJsonStdout(
        (await capture(() => delegateRun(["--to", "atticpc:claude", "wait me", "--json"]))).stdout,
      ) as RunDetail;

      const waitedPromise = capture(() => runsRun(["wait", created.id]));
      await simulateNodeFinish(baseUrl, token, { state: "succeeded", final_text: "THE ANSWER" }, created.id);
      const waited = await waitedPromise;
      expect(waited.code).toBe(0);
      expect(waited.stdout).toContain("THE ANSWER");
    } finally {
      restore();
    }
  });

  test("wait resolves 3 with the question once the simulated node needs input", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const created = parseJsonStdout(
        (await capture(() => delegateRun(["--to", "atticpc:claude", "ask me", "--json"]))).stdout,
      ) as RunDetail;

      const waitedPromise = capture(() => runsRun(["wait", created.id]));
      await simulateNodeFinish(
        baseUrl,
        token,
        { state: "needs_input", question: "which one?", final_text: "...\nHUB_NEEDS_INPUT: which one?" },
        created.id,
      );
      const waited = await waitedPromise;
      expect(waited.code).toBe(3);
      expect(waited.stdout).toContain("which one?");
    } finally {
      restore();
    }
  });
});

describe("hub runs reply (CLI)", () => {
  test("continues a finished run from stdin, --wait follows the reply, and show links both ways", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const first = await capture(() => delegateRun(["--to", "atticpc:claude", "--json", "start"]));
      const parent = parseJsonStdout(first.stdout) as RunDetail;
      await simulateNodeFinish(baseUrl, token, { state: "needs_input", question: "which?", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" });
      const shown = await capture(() => runsRun(["show", parent.id]));
      expect(shown.stdout).toContain(`answer: hub runs reply ${parent.id} "..."`);

      const replying = capture(() => runsRun(["reply", parent.id, "--wait"], { readStdin: async () => "the second one\n", isStdinTTY: false }));
      const claimed = (await (await call(baseUrl, token, "GET", "/v1/jobs/claim?wait=5")).json()) as { job: { id: string; prompt: string; resume: unknown } };
      expect(claimed.job.prompt).toBe("the second one");
      expect(claimed.job.resume).toEqual({ native_id: "30b1a529-2bf3-4734-891a-c2c62270a484", workdir_id: parent.id });
      await call(baseUrl, token, "POST", `/v1/runs/${claimed.job.id}/start`, {});
      await call(baseUrl, token, "POST", `/v1/runs/${claimed.job.id}/finish`, { state: "succeeded", final_text: "picked it" });
      const replied = await replying;
      expect(replied.code).toBe(0);
      expect(replied.stdout).toContain(`reply to:  ${parent.id}`);
      expect(replied.stdout).toContain("picked it");
      const again = await capture(() => runsRun(["show", parent.id]));
      expect(again.stdout).toContain(`replies:   ${claimed.job.id}`);
      expect(again.stdout).not.toContain("answer: hub runs reply");
      const busy = await capture(() => runsRun(["reply", "rzzzzzz", "x"]));
      expect([busy.code, busy.stderr]).toEqual([1, expect.stringContaining("no run rzzzzzz")]);
    } finally {
      restore();
    }
  });

  test("--allow-command, --auto and --allow-host add to the thread's access", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const sid = "30b1a529-2bf3-4734-891a-c2c62270a484";
      const parent = parseJsonStdout((await capture(() => delegateRun(["--to", "atticpc:claude", "--allow-command", "make lint", "--json", "start"]))).stdout) as RunDetail;
      await simulateNodeFinish(baseUrl, token, { state: "needs_input", question: "allow hostname -I", session_native_id: sid });
      const replied = await capture(() =>
        runsRun(["reply", parent.id, "--allow-command", "hostname -I", "--allow-command", "make test", "--auto", "--allow-host", "registry.npmjs.org, *.expo.dev", "--json", "Allowed. Go on."]),
      );
      expect(replied.code).toBe(0);
      const reply = parseJsonStdout(replied.stdout) as RunDetail;
      expect(reply.access).toMatchObject({ mode: "auto", allow_commands: ["make lint", "hostname -I", "make test"], allow_hosts: ["registry.npmjs.org", "*.expo.dev"] });
      const claimed = (await (await call(baseUrl, token, "GET", "/v1/jobs/claim?wait=5")).json()) as { job: { id: string; access: { mode: string; allow_commands: string[] } } };
      expect(claimed.job.access).toMatchObject({ mode: "auto", allow_commands: ["make lint", "hostname -I", "make test"] });
      await call(baseUrl, token, "POST", `/v1/runs/${claimed.job.id}/start`, {});
      await call(baseUrl, token, "POST", `/v1/runs/${claimed.job.id}/finish`, { state: "succeeded", session_native_id: sid });
      // What a new run couldn't have is refused, with the server's reason.
      const bad = await capture(() => runsRun(["reply", claimed.job.id, "--allow-command", "Read(//home/u/.keys/**)", "x"]));
      expect([bad.code, bad.stderr]).toEqual([1, expect.stringContaining("invalid command pattern")]);
      const help = await capture(() => runsRun(["reply", "--help"]));
      expect(help.stdout).toContain("--allow-command <p>");
    } finally {
      restore();
    }
  });
});

describe("hub runs approve (CLI)", () => {
  test("--ask: wait exits 5 at a question, show prints it, approve answers it and waits on", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const both = await capture(() => delegateRun(["--to", "atticpc:claude", "--ask", "--auto", "x"]));
      expect([both.code, both.stderr]).toEqual([2, expect.stringContaining("pick one")]);
      const created = parseJsonStdout((await capture(() => delegateRun(["--to", "atticpc:claude", "--ask", "--json", "build the docs"]))).stdout) as RunDetail;
      expect(created.access!.mode).toBe("ask");
      const none = await capture(() => runsRun(["approve", created.id, "a1"]));
      expect([none.code, none.stderr]).toEqual([1, expect.stringContaining("isn't waiting on an approval")]);

      const waiting = capture(() => runsRun(["wait", created.id]));
      await call(baseUrl, token, "GET", "/v1/jobs/claim?wait=5");
      await call(baseUrl, token, "POST", `/v1/runs/${created.id}/start`, { cwd: "/w" });
      const ask = (input: string, id: string) =>
        call(baseUrl, token, "POST", `/v1/runs/${created.id}/progress`, { approval: { id, tool: "Bash", input, reason: "runs outside the sandbox" } });
      await ask("make docs\n  && echo done", "a1");
      const stopped = await waiting;
      expect(stopped.code).toBe(5);
      expect(stopped.stdout).toContain(`run ${created.id} · running · needs approval`);
      expect(stopped.stdout).toContain("waiting:   may it run this? (a1, refused by itself at ");
      expect(stopped.stdout).toContain("    Bash: make docs\n      && echo done");
      expect(stopped.stdout).toContain("    about: runs outside the sandbox");
      expect(stopped.stdout).toContain(`allow: hub runs approve ${created.id} a1    refuse: hub runs approve ${created.id} a1 --deny`);
      const listed = await capture(() => runsRun(["list"]));
      expect(listed.stdout).toContain("running (needs approval)");

      // Allow it, then wait on: the run's next question ends that wait too.
      // The question is named, never looked up: an answer can't land on one that wasn't read.
      const unnamed = await capture(() => runsRun(["approve", created.id]));
      expect(unnamed.code).toBe(2);
      // An allow tells the run nothing but "allowed", so a note with it would be lost.
      const noted = await capture(() => runsRun(["approve", created.id, "a1", "--message", "only this once"]));
      expect([noted.code, noted.stderr]).toEqual([2, expect.stringContaining("--message goes with --deny")]);
      const other = await capture(() => runsRun(["approve", created.id, "a2"]));
      expect([other.code, other.stderr]).toEqual([1, expect.stringContaining("is now waiting on a1 (Bash make docs && echo done); look again")]);
      const approving = capture(() => runsRun(["approve", created.id, "a1", "--wait"]));
      await Bun.sleep(150);
      await ask("make publish-docs", "a2");
      const second = await approving;
      expect(second.code).toBe(5);
      expect(second.stderr).toContain("allowed: Bash make docs && echo done");
      expect(second.stdout).toContain("    - allowed by atticpc: Bash make docs && echo done");
      expect(second.stdout).toContain("    Bash: make publish-docs");

      // Refuse with a reason; the run ends, and the last wait exits by its state.
      const stale = await capture(() => runsRun(["approve", created.id, "a1"]));
      expect([stale.code, stale.stderr]).toEqual([1, expect.stringContaining("is now waiting on a2")]);
      const denying = capture(() => runsRun(["approve", created.id, "a2", "--deny", "--message", "not from a run", "--wait", "--json"]));
      await Bun.sleep(150);
      await call(baseUrl, token, "POST", `/v1/runs/${created.id}/progress`, { approval: null });
      await call(baseUrl, token, "POST", `/v1/runs/${created.id}/finish`, { state: "succeeded", final_text: "docs built, not published" });
      const done = await denying;
      expect(done.code).toBe(0);
      const final = parseJsonStdout(done.stdout) as RunDetail;
      expect(final.approvals!.map((a) => [a.id, a.decision, a.decided_by, a.message])).toEqual([
        ["a1", "allow", "atticpc", null],
        ["a2", "deny", "atticpc", "not from a run"],
      ]);
      const shown = await capture(() => runsRun(["show", created.id]));
      expect(shown.stdout).toContain("  answered:  2 approvals");
      expect(shown.stdout).toContain("    - refused by atticpc: Bash make publish-docs (not from a run)");
      const late = await capture(() => runsRun(["approve", created.id, "a2"]));
      expect([late.code, late.stderr]).toEqual([1, expect.stringContaining("already finished (succeeded)")]);
      const badId = await capture(() => runsRun(["approve", created.id, "2"]));
      expect([badId.code, badId.stderr]).toEqual([2, expect.stringContaining('invalid question id: "2"')]);
      const usage = await capture(() => runsRun(["approve"]));
      expect(usage.code).toBe(2);
      const help = await capture(() => runsRun(["approve", "--help"]));
      expect(help.stdout).toContain("Only the machine that dispatched the run can answer");
    } finally {
      restore();
    }
  });

  test("a reply can turn ask mode on for the turns after it", async () => {
    const { baseUrl, token, restore } = await setup();
    try {
      const sid = "30b1a529-2bf3-4734-891a-c2c62270a484";
      const parent = parseJsonStdout((await capture(() => delegateRun(["--to", "atticpc:claude", "--json", "start"]))).stdout) as RunDetail;
      await simulateNodeFinish(baseUrl, token, { state: "needs_input", question: "allow make docs", session_native_id: sid });
      const both = await capture(() => runsRun(["reply", parent.id, "--ask", "--auto", "x"]));
      expect([both.code, both.stderr]).toEqual([2, expect.stringContaining("pick one")]);
      const reply = parseJsonStdout((await capture(() => runsRun(["reply", parent.id, "--ask", "--json", "Ask me as you go."]))).stdout) as RunDetail;
      expect(reply.access!.mode).toBe("ask");
      const claimed = (await (await call(baseUrl, token, "GET", "/v1/jobs/claim?wait=5")).json()) as { job: { access: { mode: string; approval_timeout_seconds: number } } };
      expect(claimed.job.access).toMatchObject({ mode: "ask", approval_timeout_seconds: 600 });
    } finally {
      restore();
    }
  });
});

describe("formatRunDetail", () => {
  test("shows target, timing, repo/cwd/branch, error, usage, and final text", () => {
    const run: RunDetail = {
      id: "rabcdef",
      requester: "atticpc",
      target_node: "laptop",
      harness: "codex",
      model: "gpt-5",
      profile: "edit",
      repo: "hub",
      title: "Fix the thing",
      state: "failed",
      stale: false,
      created_at: Date.parse("2026-09-25T10:00:00Z"),
      started_at: Date.parse("2026-09-25T10:00:05Z"),
      finished_at: Date.parse("2026-09-25T10:01:17Z"),
      activity: null,
      error: "boom",
      session_id: null,
      prompt: "do the thing",
      claimed_at: null,
      cancel_requested_at: null,
      timeout_seconds: 600,
      cwd: "/w/hub",
      branch: "main",
      session_native_id: null,
      exit_code: 1,
      error_kind: "crash",
      final_text: "It broke.",
      question: null,
      usage: { input_tokens: 120, output_tokens: 45, cost_usd: 0.0123 },
      note: null,
      parent_id: null,
      replies: [],
      notify: null,
      notify_state: null,
      notify_error: null,
    route_note: null,
    model_note: null,
    model_resolved: null,
    tier: null,
    effort: null,
    pool: null,
    rerouted_from: null,
    rerouted_to: null,
    tags: [],
      access: null,
      preflight: null,
      denials: [],
    };
    const lines = formatRunDetail(run);
    const text = lines.join("\n");
    expect(lines[0]).toBe("run rabcdef · failed");
    expect(text).toContain("target:    laptop:codex · gpt-5 · edit");
    expect(text).toContain("requested: by atticpc at");
    expect(text).toContain("1m 12s");
    expect(text).toContain("repo:      hub");
    expect(text).toContain("cwd:       /w/hub");
    expect(text).toContain("branch:    main");
    expect(text).toContain("error:     boom [crash]");
    expect(text).toContain("usage:     in 120 · out 45 · $0.0123");
    expect(lines[lines.length - 1]).toBe("It broke.");
  });

  test("a needs_input run shows its question", () => {
    const base: RunDetail = {
      id: "rzyxwvu",
      requester: "atticpc",
      target_node: "atticpc",
      harness: "claude",
      model: null,
      profile: "read",
      repo: null,
      title: "Pick one",
      state: "needs_input",
      stale: false,
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
      activity: null,
      error: null,
      session_id: null,
      prompt: "pick a or b",
      claimed_at: null,
      cancel_requested_at: null,
      timeout_seconds: 60,
      cwd: null,
      branch: null,
      session_native_id: null,
      exit_code: null,
      error_kind: null,
      final_text: null,
      question: "a or b?",
      usage: null,
      note: null,
      parent_id: null,
      replies: [],
      notify: null,
      notify_state: null,
      notify_error: null,
    route_note: null,
    model_note: null,
    model_resolved: null,
    tier: null,
    effort: null,
    pool: null,
    rerouted_from: null,
    rerouted_to: null,
    tags: [],
      access: null,
      preflight: null,
      denials: [],
    };
    expect(formatRunDetail(base).join("\n")).toContain("question:  a or b?");
    // A refused command comes with the way to allow it, while the thread can still be continued (Claude: patterns).
    const refused: RunDetail = {
      ...base,
      state: "needs_input",
      session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484",
      question: "allow hostname -I",
      denials: [{ tool: "Bash", input: "hostname -I", message: "Permission for this tool use was denied." }],
    };
    const hint = 'allow one and go on: hub runs reply rzyxwvu --allow-command "<command>" "..."';
    expect(formatRunDetail(refused).join("\n")).toContain(hint);
    expect(formatRunDetail({ ...refused, replies: ["rnext22"] }).join("\n")).not.toContain(hint);
    expect(formatRunDetail({ ...refused, harness: "codex" }).join("\n")).not.toContain(hint);
    expect(formatRunDetail({ ...refused, session_native_id: null }).join("\n")).not.toContain(hint);
  });

  test("a question that is the owner's says so, offers no way to answer it, and stops no wait", () => {
    const base: RunDetail = {
      id: "rowner1",
      requester: "laptop",
      target_node: "atticpc",
      harness: "claude",
      model: null,
      profile: "edit",
      repo: null,
      title: "build",
      state: "running",
      stale: false,
      created_at: Date.parse("2026-10-09T10:00:00Z"),
      started_at: null,
      finished_at: null,
      activity: null,
      error: null,
      session_id: null,
      parent_id: null,
      notify: null,
      tier: null,
      effort: null,
      pool: null,
      rerouted_from: null,
      rerouted_to: null,
      tags: [],
      access: null,
      preflight: null,
      denials: [],
      awaiting_approval: true,
      approval: {
        id: "a3",
        tool: "Bash",
        input: "sudo make install",
        reason: "needs the owner (running as root)",
        asked_at: 1,
        expires_at: Date.parse("2026-10-09T10:30:00Z"),
        decision: null,
        decided_by: null,
        decided_at: null,
        message: null,
        for: "owner",
      },
    } as unknown as RunDetail;
    const text = formatRunDetail(base).join("\n");
    expect(text).toContain("waiting:   for the owner on Telegram (a3, refused by itself at ");
    expect(text).toContain("no agent can answer it");
    expect(text).toContain("    Bash: sudo make install");
    expect(text).toContain("    about: needs the owner (running as root)");
    expect(text).not.toContain("hub runs approve");
    // An ordinary question is unchanged.
    const ordinary = formatRunDetail({ ...base, approval: { ...base.approval!, for: undefined } }).join("\n");
    expect(ordinary).toContain("waiting:   may it run this? (a3");
    expect(ordinary).toContain("allow: hub runs approve rowner1 a3");
    // Exit 5 is for a question the caller can answer.
    expect(exitCodeFor(base)).toBe(1);
    expect(exitCodeFor({ ...base, approval: { ...base.approval!, for: undefined } })).toBe(5);
  });
});

describe("hub skill (CLI)", () => {
  test("print emits skill front matter and the delegate command", async () => {
    const { code, stdout } = await capture(() => Promise.resolve(skillRun(["print"])));
    expect(code).toBe(0);
    expect(stdout.startsWith("---")).toBe(true);
    expect(stdout).toContain("hub d --to");
  });
});
