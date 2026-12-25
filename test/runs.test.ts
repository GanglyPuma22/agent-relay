import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import {
  approveRun,
  cancelRun,
  claimRun,
  createRun,
  finishRun,
  getRun,
  heartbeatRuns,
  LEASE_MS,
  listRuns,
  matchesTarget,
  parseAccess,
  progressRun,
  repeatedRun,
  replyRun,
  RunError,
  startRun,
} from "../src/server/runs.ts";
import type { ClaimResponse, RunDetail } from "../src/shared/api.ts";
import { forgetWaiters, lastWaiterAt } from "../src/server/owner-telegram.ts";
import { poolFor, setQuota } from "../src/server/quota.ts";

const T0 = Date.parse("2026-09-25T10:00:00Z");

function config(extra: Record<string, unknown> = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } },
      laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
    },
    targets: {
      "atticpc:claude": { default_model: "sonnet", models: ["haiku", "sonnet"] },
      "atticpc:codex": { max_profile: "read", timeout_minutes: 10 },
      "atticpc:openclaw": {},
      "laptop:codex": { note: "sandbox does not confine writes on Windows" },
      "laptop:claude": { enabled: false },
    },
    repos: {
      hub: { policy: "worktree", paths: { atticpc: "/home/u/code/hub" } },
      notes: { policy: "readonly", paths: { atticpc: "/home/u/notes", laptop: "C:\\notes" } },
      example: { policy: "forbidden", paths: { laptop: "C:\\example" } },
    },
    rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"] }, max_runs_per_hour: 5 },
    ...extra,
  });
}

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-runs-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  return d;
}

function errorOf(fn: () => unknown): RunError {
  try {
    fn();
  } catch (e) {
    if (e instanceof RunError) return e;
    throw e;
  }
  throw new Error("expected a RunError");
}

describe("config", () => {
  test("targets must name a node's configured dispatchable harness", () => {
    const base = {
      version: 1,
      services: { hub: { url: "http://x", listen: "127.0.0.1:1" } },
      auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
      nodes: { a1: { os: "linux", harnesses: { claude: {} } } },
    };
    const bad = (targets: unknown) => hubConfigSchema.safeParse({ ...base, targets }).success;
    expect(bad({ "a1:claude": {} })).toBe(true);
    expect(bad({ "a1:codex": {} })).toBe(false);
    expect(bad({ "zz:claude": {} })).toBe(false);
    expect(bad({ "a1:claude:x": {} })).toBe(false);
    expect(hubConfigSchema.safeParse({ ...base, rules: { dispatch_matrix: { zz: ["*"] } } }).success).toBe(false);
  });

  test("matrix patterns", () => {
    expect(matchesTarget("*", "laptop:codex")).toBe(true);
    expect(matchesTarget("laptop:*", "laptop:codex")).toBe(true);
    expect(matchesTarget("laptop:*", "laptopx:codex")).toBe(false);
    expect(matchesTarget("laptop:codex", "laptop:codex")).toBe(true);
    expect(matchesTarget("laptop:claude", "laptop:codex")).toBe(false);
  });
});

describe("createRun", () => {
  test("fills defaults: model, edit profile, target timeout, title from the prompt", () => {
    const r = createRun(db(), config(), "atticpc", { to: "atticpc:claude", prompt: "Fix the flaky test\nmore detail" }, T0);
    expect(r).toMatchObject({ state: "queued", model: "sonnet", profile: "edit", title: "Fix the flaky test", timeout_seconds: 3600 });
    expect(r.id).toMatch(/^r[a-z0-9]{6}$/);
  });

  test("refuses what the config doesn't allow", () => {
    const d = db();
    const c = config();
    const code = (body: Record<string, unknown>, requester = "atticpc") => errorOf(() => createRun(d, c, requester, body, T0)).code;
    expect(code({ to: "atticpc:nope", prompt: "x" })).toBe("unknown_target");
    expect(code({ to: "laptop:claude", prompt: "x" })).toBe("unknown_target"); // disabled
    expect(code({ to: "laptop:codex", prompt: "x" }, "laptop")).toBe("not_allowed");
    expect(code({ to: "atticpc:codex", prompt: "x" }, "stranger")).toBe("not_allowed");
    expect(code({ to: "atticpc:claude", prompt: "   " })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", prompt: "x".repeat(100_001) })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", prompt: "x", model: "opus" })).toBe("model_not_allowed");
    expect(code({ to: "atticpc:claude", prompt: "x", model: "bad model; rm" })).toBe("invalid_request");
    expect(code({ to: "atticpc:codex", prompt: "x", profile: "edit" })).toBe("profile_not_allowed"); // max read
    expect(code({ to: "atticpc:claude", prompt: "x", profile: "full" })).toBe("invalid_request");
    expect(code({ to: "laptop:codex", prompt: "x", repo: "example" })).toBe("repo_forbidden");
    expect(code({ to: "laptop:codex", prompt: "x", repo: "hub" })).toBe("repo_not_on_node");
    expect(code({ to: "atticpc:claude", prompt: "x", repo: "nope" })).toBe("unknown_repo");
    expect(code({ to: "atticpc:claude", prompt: "x", repo: "notes", profile: "edit" })).toBe("repo_readonly");
    expect(listRuns(d, { state: "all" }, T0)).toEqual([]);
  });

  test("a read-only repo forces the read profile; timeouts only go down", () => {
    const d = db();
    const r = createRun(d, config(), "atticpc", { to: "atticpc:codex", prompt: "x", repo: "notes", timeout_minutes: 500 }, T0);
    expect(r.profile).toBe("read");
    expect(r.timeout_seconds).toBe(600);
    expect(createRun(d, config(), "atticpc", { to: "atticpc:claude", prompt: "x", timeout_minutes: 5 }, T0).timeout_seconds).toBe(300);
    expect(createRun(d, config(), "atticpc", { to: "atticpc:codex", prompt: "x" }, T0).profile).toBe("read"); // its max
  });

  test("--timeout goes up to the target's max_timeout_minutes; above it, capped with a note", () => {
    const d = db();
    const c = config({
      targets: {
        "atticpc:claude": { default_model: "sonnet", timeout_minutes: 60, max_timeout_minutes: 720 },
        "atticpc:codex": { max_profile: "read", timeout_minutes: 10 },
        "atticpc:openclaw": {},
        "laptop:codex": {},
        "laptop:claude": { enabled: false },
      },
    });
    d.query("INSERT INTO nodes (name, os, last_seen_at) VALUES ('atticpc', 'linux', ?)").run(T0);
    let n = 0;
    const run = (to: string, timeout_minutes?: number) => createRun(d, c, "atticpc", { to, prompt: `x${n++}`, timeout_minutes }, T0);
    expect(run("atticpc:claude").timeout_seconds).toBe(3600);
    expect(run("atticpc:claude", 600).timeout_seconds).toBe(36_000);
    expect(run("atticpc:claude", 600).route_note).toBeNull();
    const capped = run("atticpc:claude", 900);
    expect(capped.timeout_seconds).toBe(43_200);
    expect(capped.route_note).toContain("timeout capped at 720 min");
    // Without max_timeout_minutes the default is also the ceiling.
    expect(run("atticpc:codex", 30).timeout_seconds).toBe(600);
  });

  test("rate limit per requesting node per hour", () => {
    const d = db();
    const c = config();
    for (let i = 0; i < 5; i++) createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: `p${i}` }, T0 + i);
    expect(errorOf(() => createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0 + 10)).status).toBe(429);
    expect(createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "x" }, T0 + 10).state).toBe("queued");
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0 + 3_600_001).state).toBe("queued");
  });
});

describe("createRun: the research profile", () => {
  function withNodes(d: ReturnType<typeof db>, scopes: Record<string, string>) {
    for (const [n, s] of Object.entries(scopes)) {
      d.query(
        `INSERT INTO nodes (name, os, hostname, token_hash, scopes, tailnet_ip, enrolled_at, last_seen_at, agent_version, revoked_at)
         VALUES (?, 'linux', 'h', ?, ?, NULL, ?, ?, 'v', NULL)`,
      ).run(n, `hash-${n}`, s, T0, T0);
    }
  }

  test("claude targets only, for a requester that may search itself, with nothing added to it", () => {
    const d = db();
    const c = config({
      nodes: {
        atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} } },
        laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
        library: { os: "linux", harnesses: {} },
      },
      rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"], library: ["atticpc:claude"] }, max_runs_per_hour: 50 },
    });
    withNodes(d, { library: "search,dispatch", laptop: "dispatch,claim", atticpc: "ingest,claim,search,dispatch" });
    const r = createRun(d, c, "library", { to: "atticpc:claude", prompt: "x", profile: "research" }, T0);
    expect(r.profile).toBe("research");
    expect(r.access).toMatchObject({ mode: "allowlist", allow_commands: [], publish: false });
    const job = claimRun(d, c, "atticpc", T0 + 1, { research: true })!;
    expect(job.profile).toBe("research");
    const code = (body: Record<string, unknown>, requester = "library") => errorOf(() => createRun(d, c, requester, { prompt: "x", profile: "research", ...body }, T0)).code;
    expect(code({ to: "atticpc:codex" }, "atticpc")).toBe("profile_unsupported");
    expect(code({ to: "atticpc:openclaw" }, "atticpc")).toBe("profile_unsupported");
    // dispatch alone doesn't buy a look at the index.
    expect(code({ to: "atticpc:claude" }, "laptop")).toBe("missing_scope");
    expect(code({ to: "atticpc:claude" }, "stranger")).toBe("not_allowed");
    for (const extra of [{ mode: "ask" }, { mode: "auto" }, { allow_commands: ["hub d *"] }]) {
      expect(code({ to: "atticpc:claude", ...extra })).toBe("access_unsupported");
    }
    expect(code({ to: "atticpc:claude", publish: true })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", allow_hosts: ["example.com"] })).toBe("invalid_request");
    // A read-only repo keeps it research (not edit, not read).
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", repo: "notes", profile: "research" }, T0).profile).toBe("research");
  });

  test("a reply can't add commands or modes to it, and it never falls back to another harness", () => {
    const d = db();
    const c = config({
      targets: {
        "atticpc:claude": { default_model: "sonnet", models: ["haiku", "sonnet"], fallback: ["laptop:codex"] },
        "atticpc:codex": {},
        "atticpc:openclaw": {},
        "laptop:codex": {},
        "laptop:claude": { enabled: false },
      },
    });
    withNodes(d, { atticpc: "ingest,claim,search,dispatch", laptop: "claim" });
    setQuota(d, poolFor(c, "atticpc:claude", "sonnet"), { state: "limited" }, "test", T0);
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", profile: "research" }, T0);
    expect(first.target_node).toBe("atticpc"); // laptop:codex can't take a research run
    claimRun(d, c, "atticpc", T0 + 1, { research: true });
    startRun(d, c, "atticpc", first.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0 + 1);
    finishRun(d, c, "atticpc", first.id, { state: "needs_input" }, T0 + 2);
    for (const extra of [{ allow_commands: ["hub d *"] }, { mode: "ask" }, { mode: "auto" }]) {
      expect(errorOf(() => replyRun(d, c, "atticpc", first.id, { prompt: "go on", ...extra }, T0 + 3)).code).toBe("access_unsupported");
    }
    const reply = replyRun(d, c, "atticpc", first.id, { prompt: "go on" }, T0 + 3);
    expect(reply.profile).toBe("research");
  });

  test("an agent that doesn't say it knows research never gets one, nor a requester that has lost the search scope", () => {
    const d = db();
    const c = config();
    withNodes(d, { atticpc: "ingest,claim,search,dispatch" });
    const old = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", profile: "research" }, T0);
    const plain = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "y", profile: "read" }, T0 + 1);
    // An agent from before the profile: the research run fails with a reason, the next run is handed out.
    expect(claimRun(d, c, "atticpc", T0 + 2)!.id).toBe(plain.id);
    expect(getRun(d, c, old.id, T0 + 2)).toMatchObject({ state: "failed", error: expect.stringContaining("older than the research profile") });
    const later = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "z", profile: "research" }, T0 + 3);
    d.query("UPDATE nodes SET scopes = 'ingest,claim,dispatch' WHERE name = 'atticpc'").run();
    expect(claimRun(d, c, "atticpc", T0 + 4, { research: true })).toBeNull();
    expect(getRun(d, c, later.id, T0 + 4)).toMatchObject({ state: "failed", error: expect.stringContaining("no longer has the search scope") });
  });
});

describe("createRun: paths and permissions", () => {
  test("--allow-host adds to the node's sandbox domains for that run and its replies", () => {
    const d = db();
    const c = config({
      nodes: {
        atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} }, sandbox_domains: ["github.com"] },
        laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
      },
    });
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", allow_hosts: ["registry.npmjs.org", "github.com"] }, T0);
    // "required": an agent from before allow_hosts then refuses the run when it can't sandbox it.
    expect(claimRun(d, c, "atticpc", T0 + 1)!.access).toMatchObject({ sandbox_domains: ["github.com", "registry.npmjs.org"], claude_sandbox: "required" });
    startRun(d, c, "atticpc", first.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0 + 1);
    finishRun(d, c, "atticpc", first.id, { state: "succeeded" }, T0 + 2);
    replyRun(d, c, "atticpc", first.id, { prompt: "go on" }, T0 + 2);
    expect(claimRun(d, c, "atticpc", T0 + 3)!.access!.sandbox_domains).toEqual(["github.com", "registry.npmjs.org"]);
    createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "y" }, T0 + 4);
    expect(claimRun(d, c, "atticpc", T0 + 5)!.access).toMatchObject({ sandbox_domains: ["github.com"], claude_sandbox: "auto" });
  });

  test("--allow-host is refused where no claude sandbox would enforce it, or the node turns it off", () => {
    const d = db();
    const node = (extra: Record<string, unknown>) =>
      config({
        nodes: { atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} }, ...extra }, laptop: { os: "windows", harnesses: { claude: {}, codex: {} } } },
        targets: { "atticpc:claude": {}, "laptop:claude": {} },
      });
    const code = (c: HubConfig, to: string) => errorOf(() => createRun(d, c, "atticpc", { to, prompt: "x", allow_hosts: ["registry.npmjs.org"] }, T0)).code;
    expect(code(node({}), "laptop:claude")).toBe("access_unsupported"); // Windows: no claude sandbox
    expect(code(node({ claude_sandbox: "off" }), "atticpc:claude")).toBe("access_unsupported");
    expect(code(node({ task_hosts: false }), "atticpc:claude")).toBe("task_hosts_disabled");
    // Turned off after a thread got hosts: its reply is refused, and a claim no longer adds them.
    const on = node({});
    const first = createRun(d, on, "atticpc", { to: "atticpc:claude", prompt: "x", allow_hosts: ["registry.npmjs.org"] }, T0);
    const off = node({ task_hosts: false });
    expect(claimRun(d, off, "atticpc", T0)!.access).toMatchObject({ task_hosts: false, allow_hosts: ["registry.npmjs.org"], sandbox_domains: expect.not.arrayContaining(["registry.npmjs.org"]) });
    startRun(d, off, "atticpc", first.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0);
    finishRun(d, off, "atticpc", first.id, { state: "succeeded" }, T0 + 1);
    expect(errorOf(() => replyRun(d, off, "atticpc", first.id, { prompt: "y" }, T0 + 2)).code).toBe("task_hosts_disabled");
    expect(createRun(d, node({ claude_sandbox: "required" }), "atticpc", { to: "atticpc:claude", prompt: "x", allow_hosts: ["registry.npmjs.org"] }, T0).access!.allow_hosts).toEqual([
      "registry.npmjs.org",
    ]);
  });

  test("a path run carries its access, with the node's path policy, in the claimed job", () => {
    const d = db();
    const c = config({
      nodes: {
        atticpc: {
          os: "linux",
          harnesses: { claude: {}, codex: {}, openclaw: {} },
          path_roots: ["/home/u/code"],
          protected_paths: ["/home/u/private"],
          claude_sandbox: "required",
        },
        laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
      },
    });
    const r = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", path: "/home/u/code/app", base: "pr:41", read_paths: ["/home/u/docs"], allow_commands: [" make lint "] }, T0);
    expect(r.access).toEqual({
      path: "/home/u/code/app",
      read_paths: ["/home/u/docs"],
      authorize_paths: false,
      base: "pr:41",
      in_place: false,
      mode: "auto",
      publish: false,
      allow_commands: ["make lint"],
      check: false,
    });
    const job = claimRun(d, c, "atticpc", T0)!;
    expect(job.access).toMatchObject({
      path: "/home/u/code/app",
      path_roots: ["/home/u/code"],
      protected_paths: ["/home/u/private"],
      task_paths: true,
      claude_sandbox: "required",
    });
    expect(job.access!.sandbox_domains).toContain("github.com");
    // repos with a forbidden/readonly policy on this node travel with the job (config(): notes is readonly on atticpc).
    expect(job.access!.repo_rules).toEqual([{ name: "notes", path: "/home/u/notes", policy: "readonly" }]);
    // Plain runs get the default access (so the node builds allow-lists), OpenClaw runs none.
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0).access).toMatchObject({ path: null, mode: "auto" });
    expect(createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "x" }, T0).access).toBeNull();
  });

  test("refuses access settings that don't fit the target, profile or node", () => {
    const d = db();
    const c = config({
      nodes: {
        atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} }, task_paths: false },
        laptop: { os: "windows", harnesses: { claude: {}, codex: {} } },
      },
    });
    const code = (body: Record<string, unknown>, requester = "atticpc") => errorOf(() => createRun(d, c, requester, { prompt: "x", ...body }, T0)).code;
    expect(code({ to: "atticpc:openclaw", path: "/x" })).toBe("access_unsupported");
    expect(code({ to: "atticpc:claude", path: "relative/dir" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/a/../b" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "C:\\x" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/x", repo: "hub" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/x", authorize_paths: true })).toBe("task_paths_disabled");
    expect(code({ to: "atticpc:claude", authorize_paths: true })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", in_place: true })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/x", in_place: true, profile: "read" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/x", base: "main; rm -rf" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/x", base: "a/../b" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", path: "/x", base: "main", in_place: true })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", base: "main" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", mode: "yolo" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", mode: "auto", profile: "read" })).toBe("mode_unsupported");
    // Auto mode is each harness's own reviewer, on edit runs only (atticpc:codex is read-only here).
    expect(code({ to: "atticpc:codex", mode: "auto" })).toBe("mode_unsupported");
    expect(code({ to: "laptop:codex", mode: "auto", profile: "read" })).toBe("mode_unsupported");
    // Codex auto defaults on; an explicit node opt-out still refuses it.
    expect(parseAccess(c, "laptop:codex", "edit", null, { mode: "auto" })!.mode).toBe("auto");
    const optedOut = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_auto: false } } };
    expect(() => parseAccess(optedOut, "laptop:codex", "edit", null, { mode: "auto" })).toThrow("codex_auto");
    const optedIn = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_auto: true } } };
    expect(parseAccess(optedIn, "laptop:codex", "edit", null, { mode: "auto" })!.mode).toBe("auto");
    // Ask on Codex is a second way of running it (app-server, which loads the user's exec rules): opt-in too.
    expect(code({ to: "laptop:codex", mode: "ask" })).toBe("mode_unsupported");
    expect(code({ to: "laptop:codex", mode: "ask", profile: "read" })).toBe("mode_unsupported");
    const askIn = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_ask: true } } };
    expect(parseAccess(askIn, "laptop:codex", "edit", null, { mode: "ask" })!.mode).toBe("ask");
    expect(parseAccess(askIn, "laptop:codex", "read", null, { mode: "ask" })!.mode).toBe("ask");
    // codex_auto does not opt into ask; codex_ask does not override an explicit auto opt-out.
    expect(() => parseAccess(optedIn, "laptop:codex", "edit", null, { mode: "ask" })).toThrow("nodes.laptop.codex_ask");
    expect(() => parseAccess({ ...optedOut, nodes: { ...optedOut.nodes, laptop: { ...optedOut.nodes.laptop!, codex_ask: true } } }, "laptop:codex", "edit", null, { mode: "auto" })).toThrow("codex_auto");
    expect(code({ to: "atticpc:claude", publish: true, profile: "read" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", publish: "yes" })).toBe("invalid_request");
    expect(code({ to: "atticpc:codex", allow_commands: ["make"], profile: "read" })).toBe("access_unsupported");
    expect(code({ to: "atticpc:claude", allow_commands: ["rm $(whoami)"] })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", allow_commands: ["Read(//home/u/.keys/**)"] })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", allow_commands: ["Edit(//**)"] })).toBe("invalid_request");
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", allow_commands: ["PowerShell(Get-ScheduledTask*)"] }, T0).access!.allow_commands).toEqual([
      "PowerShell(Get-ScheduledTask*)",
    ]);
    expect(code({ to: "atticpc:claude", allow_commands: Array(21).fill("x") })).toBe("invalid_request");
    expect(code({ to: "laptop:codex", no_sandbox: true })).toBe("access_unsupported");
    expect(code({ to: "atticpc:claude", no_sandbox: "yes" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", no_sandbox: true, profile: "read" })).toBe("invalid_request");
    // Without the sandbox only allowed commands run, so it needs auto mode or allow_commands.
    expect(code({ to: "atticpc:claude", no_sandbox: true, mode: "allowlist" })).toBe("invalid_request");
    expect(code({ to: "atticpc:openclaw", no_sandbox: true, mode: "auto" })).toBe("access_unsupported");
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", no_sandbox: true, mode: "auto" }, T0).access!.no_sandbox).toBe(true);
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", no_sandbox: true, allow_commands: ["npm *"] }, T0).access!.no_sandbox).toBe(true);
    const strict = config({ nodes: { atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, openclaw: {} }, claude_sandbox: "required" }, laptop: { os: "windows", harnesses: { claude: {}, codex: {} } } } });
    expect(() => createRun(d, strict, "atticpc", { to: "atticpc:claude", prompt: "x", no_sandbox: true, mode: "auto" }, T0)).toThrow("requires the claude sandbox");
    expect(createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0).access!.no_sandbox).toBeUndefined();
    // --allow-host: sandboxed claude edit runs only, domains (or *.domain) only.
    expect(createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "x", allow_hosts: ["Registry.npmjs.org", "*.expo.dev", "registry.npmjs.org"] }, T0).access!.allow_hosts).toEqual([
      "registry.npmjs.org",
      "*.expo.dev",
    ]);
    // Never an IP literal: an allowed IP would get past the sandbox's own block on private and loopback addresses.
    const ips = ["127.0.0.1", "169.254.169.254", "100.101.102.103", "10.0.0.1", "127.1", "0x7f.0.0.1", "a.123", "*.0.1", "2130706433.x1"];
    for (const bad of ["*", "npmjs", "https://npmjs.org", "npmjs.org:443", "npmjs.org/x", "*.*.org", "a..org", "-a.org", ...ips]) {
      expect(code({ to: "atticpc:claude", allow_hosts: [bad] })).toBe("invalid_request");
    }
    expect(code({ to: "laptop:codex", allow_hosts: ["npmjs.org"] })).toBe("access_unsupported");
    expect(code({ to: "atticpc:openclaw", allow_hosts: ["npmjs.org"] })).toBe("access_unsupported");
    expect(code({ to: "atticpc:claude", allow_hosts: ["npmjs.org"], profile: "read" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", allow_hosts: ["npmjs.org"], no_sandbox: true, mode: "auto" })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", allow_hosts: Array.from({ length: 21 }, (_, i) => `h${i}.org`) })).toBe("invalid_request");
    expect(code({ to: "atticpc:claude", allow_hosts: "npmjs.org" })).toBe("invalid_request");
    // Windows paths on a Windows node; POSIX ones there are refused.
    expect(createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "x", path: "C:\\Users\\u\\task", authorize_paths: true }, T0).access!.path).toBe("C:\\Users\\u\\task");
    expect(code({ to: "laptop:codex", path: "/home/u" })).toBe("invalid_request");
  });

  test("a path run never falls back to another target; a reply keeps the thread's access but not --check", () => {
    const d = db();
    const c = config({
      targets: {
        "atticpc:claude": { default_model: "sonnet", models: ["haiku", "sonnet"], fallback: ["laptop:codex"] },
        "atticpc:codex": { max_profile: "read" },
        "atticpc:openclaw": {},
        "laptop:codex": {},
        "laptop:claude": { enabled: false },
      },
    });
    for (const n of ["atticpc", "laptop"]) {
      d.query(
        `INSERT INTO nodes (name, os, hostname, token_hash, scopes, tailnet_ip, enrolled_at, last_seen_at, agent_version, revoked_at)
         VALUES (?, 'linux', 'h', ?, 'claim', NULL, ?, ?, 'v', NULL)`,
      ).run(n, `hash-${n}`, T0, T0);
    }
    setQuota(d, poolFor(c, "atticpc:claude", "sonnet"), { state: "limited" }, "test", T0);
    const plain = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0);
    expect(plain.target_node).toBe("laptop");
    const pinned = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", path: "/home/u/code/app", authorize_paths: true, check: true }, T0);
    expect(pinned.target_node).toBe("atticpc");
    expect(pinned.route_note).toContain("its paths are on this node");
    // --no-sandbox only means something on claude: such a run never moves to codex.
    const unsandboxed = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x", no_sandbox: true, mode: "auto" }, T0);
    expect(unsandboxed.target_node).toBe("atticpc");
    expect(unsandboxed.route_note).toContain("--no-sandbox and --allow-host don't carry over to another harness");

    const sid = "30b1a529-2bf3-4734-891a-c2c62270a484";
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", pinned.id, { session_native_id: sid }, T0);
    finishRun(d, c, "atticpc", pinned.id, { state: "succeeded", session_native_id: sid }, T0 + 1);
    const reply = replyRun(d, c, "atticpc", pinned.id, { prompt: "go on" }, T0 + 2);
    expect(reply.access).toMatchObject({ path: "/home/u/code/app", authorize_paths: true, check: false });
  });

  test("--base: with a repo or a path, edit and read; not with a read-only repo, in place, OpenClaw or nothing to start from", () => {
    const c = config();
    const access = (to: string, profile: "read" | "edit", repo: string | null, b: Record<string, unknown>) => parseAccess(c, to, profile, repo, b);
    for (const profile of ["read", "edit"] as const) {
      for (const to of ["atticpc:claude", "atticpc:codex"]) {
        expect(access(to, profile, "hub", { base: "pr:12" })).toMatchObject({ base: "pr:12", path: null, publish: false });
        expect(access(to, profile, null, { base: "main", path: "/home/u/code/app" })!.base).toBe("main");
      }
    }
    const refused = (f: () => unknown) => errorOf(f).code;
    expect(refused(() => access("atticpc:claude", "read", "notes", { base: "main" }))).toBe("repo_readonly");
    expect(refused(() => access("atticpc:claude", "read", null, { base: "main" }))).toBe("invalid_request");
    expect(refused(() => access("atticpc:claude", "edit", null, { base: "main", path: "/x", in_place: true }))).toBe("invalid_request");
    expect(refused(() => access("atticpc:openclaw", "read", "hub", { base: "main" }))).toBe("access_unsupported");
    for (const base of ["--upload-pack=x", "a..b", "a b"]) expect(refused(() => access("atticpc:claude", "read", "hub", { base }))).toBe("invalid_request");
  });

  test("--base an older agent would leave out isn't given to it: the run fails and says why, and the next one goes out", () => {
    const d = db();
    const c = config();
    const byRepo = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a", repo: "hub", base: "pr:12" }, T0);
    const byPath = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "b", path: "/home/u/code/app", profile: "read", base: "main" }, T0 + 1);
    // What it always could do still goes out.
    const edit = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "c", path: "/home/u/code/app", profile: "edit", base: "main" }, T0 + 2);
    expect(claimRun(d, c, "atticpc", T0 + 3, { research: true })!.id).toBe(edit.id);
    for (const r of [byRepo, byPath]) {
      expect(getRun(d, c, r.id, T0 + 3)).toMatchObject({ state: "failed", error: expect.stringMatching(/older than --base .* update it \(hub update\)/) });
    }
    const next = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a", repo: "hub", profile: "read", base: "pr:12" }, T0 + 4);
    expect(claimRun(d, c, "atticpc", T0 + 5, { base: true })).toMatchObject({ id: next.id, repo: "hub", repo_policy: "worktree", access: { base: "pr:12" } });
    // The repo was made read-only while the run waited.
    const late = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "d", repo: "hub", profile: "read", base: "pr:12" }, T0 + 6);
    const now = config({ repos: { hub: { policy: "readonly", paths: { atticpc: "/home/u/code/hub" } } } });
    expect(claimRun(d, now, "atticpc", T0 + 7, { base: true })).toBeNull();
    expect(getRun(d, now, late.id, T0 + 7)!.error).toContain("now read-only for dispatch");
  });

  test("--base: a reply keeps it, also with something added; the same request joins only with the same base", () => {
    const d = db();
    const c = config();
    const body = { to: "atticpc:claude", prompt: "review", repo: "hub", profile: "read", base: "pr:12" };
    const first = createRun(d, c, "atticpc", body, T0);
    expect(repeatedRun(d, c, "atticpc", { ...body, join_active: true }, T0 + 1)?.id).toBe(first.id);
    expect(repeatedRun(d, c, "atticpc", { ...body, base: "pr:13" }, T0 + 1)).toBeNull();
    expect(repeatedRun(d, c, "atticpc", { ...body, base: undefined }, T0 + 1)).toBeNull();
    const sid = "30b1a529-2bf3-4734-891a-c2c62270a484";
    claimRun(d, c, "atticpc", T0 + 1, { base: true });
    startRun(d, c, "atticpc", first.id, { session_native_id: sid, cwd: `/w/${first.id}`, branch: `hub/${first.id}` }, T0 + 1);
    finishRun(d, c, "atticpc", first.id, { state: "succeeded", session_native_id: sid }, T0 + 2);
    const reply = replyRun(d, c, "atticpc", first.id, { prompt: "go on", allow_commands: ["make check"] }, T0 + 3);
    expect(reply.access).toMatchObject({ base: "pr:12", allow_commands: ["make check"] });
    expect(claimRun(d, c, "atticpc", T0 + 4, { base: true })).toMatchObject({ resume: { workdir_id: first.id }, access: { base: "pr:12" } });
  });

  test("the node's preflight and refused actions are stored with the run", () => {
    const d = db();
    const c = config();
    const r = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, T0);
    claimRun(d, c, "atticpc", T0);
    const preflight = { ok: true, problems: [], strategy: "scratch", cwd: "/w/r" } as unknown as NonNullable<RunDetail["preflight"]>;
    startRun(d, c, "atticpc", r.id, { preflight }, T0);
    const denials = Array.from({ length: 60 }, (_, i) => ({ tool: "Bash", input: `git push ${i}`, message: "denied" }));
    finishRun(d, c, "atticpc", r.id, { state: "succeeded", final_text: "done", denials }, T0 + 1);
    const got = getRun(d, c, r.id, T0)!;
    expect(got.preflight).toMatchObject({ ok: true, strategy: "scratch" });
    expect(got.denials).toHaveLength(50);
    expect(got.denials[0]).toEqual({ tool: "Bash", input: "git push 0", message: "denied" });
  });
});

describe("claim / start / finish", () => {
  test("a node claims only its own runs, oldest first, with the repo path for that node", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "first", repo: "hub" }, T0);
    createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "laptop's" }, T0 + 1);
    const b = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "second" }, T0 + 2);
    const job = claimRun(d, c, "atticpc", T0 + 10)!;
    expect(job).toMatchObject({ id: a.id, repo: "hub", repo_path: "/home/u/code/hub", repo_policy: "worktree", model: "sonnet" });
    expect(claimRun(d, c, "atticpc", T0 + 11)!.id).toBe(b.id);
    expect(claimRun(d, c, "atticpc", T0 + 12)).toBeNull();
    expect(claimRun(d, c, "laptop", T0 + 12)!.prompt).toBe("laptop's");
  });

  test("a lapsed claim goes back to the queue; a started run never does", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    claimRun(d, c, "atticpc", T0);
    expect(claimRun(d, c, "atticpc", T0 + LEASE_MS - 1)).toBeNull();
    const again = claimRun(d, c, "atticpc", T0 + LEASE_MS + 1)!;
    expect(again.id).toBe(a.id);
    startRun(d, c, "atticpc", a.id, { cwd: "/w" }, T0 + LEASE_MS + 2);
    expect(claimRun(d, c, "atticpc", T0 + 10 * LEASE_MS)).toBeNull();
    const shown = getRun(d, c, a.id, T0 + 10 * LEASE_MS)!;
    expect([shown.state, shown.stale]).toEqual(["running", true]);
  });

  test("heartbeats renew leases of listed runs on that node and return cancels", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    const l = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "l" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", a.id, { cwd: "/w" }, T0);
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", l.id, { cwd: "C:\\w" }, T0);
    // atticpc can't renew laptop's run
    expect(heartbeatRuns(d, "atticpc", [a.id, l.id], T0 + 60_000)).toEqual([]);
    expect(getRun(d, c, a.id, T0 + LEASE_MS + 30_000)!.stale).toBe(false);
    expect(getRun(d, c, l.id, T0 + LEASE_MS + 30_000)!.stale).toBe(true);
    cancelRun(d, c, a.id, T0 + 61_000, "atticpc");
    expect(heartbeatRuns(d, "atticpc", [a.id], T0 + 62_000)).toEqual([a.id]);
    expect(heartbeatRuns(d, "laptop", "junk", T0 + 62_000)).toEqual([]);
  });

  test("start/progress/finish are scoped to the target node; finish is idempotent and links the session", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    claimRun(d, c, "atticpc", T0);
    expect(errorOf(() => startRun(d, c, "laptop", a.id, {}, T0)).code).toBe("run_not_found");
    expect(errorOf(() => finishRun(d, c, "laptop", a.id, { state: "succeeded" }, T0)).code).toBe("run_not_found");
    startRun(d, c, "atticpc", a.id, { cwd: "/w/a", session_native_id: "11111111-2222-3333-4444-555555555555" }, T0 + 1);
    progressRun(d, c, "atticpc", a.id, { activity: "Bash: npm test\nand more" }, T0 + 2);
    expect(getRun(d, c, a.id, T0 + 2)!.activity).toBe("Bash: npm test and more");
    expect(errorOf(() => finishRun(d, c, "atticpc", a.id, { state: "running" }, T0 + 3)).code).toBe("invalid_request");
    const done = finishRun(
      d,
      c,
      "atticpc",
      a.id,
      { state: "succeeded", final_text: "DONE", exit_code: 0, usage: { output_tokens: 5, evil: "x", "bad key": 1 } },
      T0 + 3,
    );
    expect(done).toMatchObject({
      state: "succeeded",
      final_text: "DONE",
      session_id: "atticpc:claude:11111111-2222-3333-4444-555555555555",
      usage: { output_tokens: 5 },
    });
    const again = finishRun(d, c, "atticpc", a.id, { state: "failed", error: "late retry" }, T0 + 4);
    expect([again.state, again.error]).toEqual(["succeeded", null]);
    expect(errorOf(() => progressRun(d, c, "atticpc", a.id, {}, T0 + 5)).code).toBe("finished");
  });

  test("a session ingested after the run is marked as a hub run, and stays one", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", a.id, { cwd: "/w" }, T0);
    finishRun(d, c, "atticpc", a.id, { state: "succeeded", session_native_id: "sess-1" }, T0);
    const batch = {
      harness: "claude" as const,
      sessions: [{ native_id: "sess-1", kind: "main" as const, started_at: T0, last_event_at: T0 }],
      events: [{ session_native_id: "sess-1", seq: 1, ts: T0, role: "user" as const, text: "a", orig_len: 1, raw_pos: 1 }],
      source_health: { state: "ok" as const },
    };
    ingestBatch(d, "atticpc", batch, T0);
    ingestBatch(d, "atticpc", batch, T0 + 1);
    expect(d.query("SELECT kind, run_id FROM sessions WHERE id = 'atticpc:claude:sess-1'").get()).toEqual({ kind: "hub_run", run_id: a.id });
  });

  test("openclaw references aren't taken for indexed session ids", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "a" }, T0);
    claimRun(d, c, "atticpc", T0);
    const done = finishRun(d, c, "atticpc", a.id, { state: "succeeded", session_native_id: "delegated#30" }, T0);
    expect([done.session_native_id, done.session_id]).toEqual(["delegated#30", null]);
    const b = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "b" }, T0);
    claimRun(d, c, "atticpc", T0);
    const linked = finishRun(d, c, "atticpc", b.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0);
    expect(linked.session_id).toBe("atticpc:openclaw:30b1a529-2bf3-4734-891a-c2c62270a484");
  });

  test("cancel: queued at once, running via the node, finished untouched; a cancelled run can't start", () => {
    const d = db();
    const c = config();
    const q = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "q" }, T0);
    expect(cancelRun(d, c, q.id, T0, "atticpc").state).toBe("cancelled");
    expect(errorOf(() => startRun(d, c, "atticpc", q.id, {}, T0)).code).toBe("cancelled");
    const r = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "r" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", r.id, {}, T0);
    const asked = cancelRun(d, c, r.id, T0 + 1, "atticpc");
    expect([asked.state, asked.cancel_requested_at]).toEqual(["running", T0 + 1]);
    finishRun(d, c, "atticpc", r.id, { state: "cancelled" }, T0 + 2);
    expect(cancelRun(d, c, r.id, T0 + 3, "atticpc").state).toBe("cancelled");
    expect(errorOf(() => cancelRun(d, c, "rzzzzzz", T0, "atticpc")).status).toBe(404);
  });

  test("a claimed run whose target was disabled since is failed, not handed out", () => {
    const d = db();
    const a = createRun(d, config(), "atticpc", { to: "atticpc:openclaw", prompt: "a" }, T0);
    const off = config({ targets: { "atticpc:openclaw": { enabled: false } } });
    expect(claimRun(d, off, "atticpc", T0)).toBeNull();
    expect(getRun(d, off, a.id, T0)).toMatchObject({ state: "failed", error: "target atticpc:openclaw is no longer enabled" });
  });

  test("the claim re-checks the queued run against the current config", () => {
    const d = db();
    const c = config();
    const byLaptop = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "a" }, T0);
    const haiku = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "b", model: "haiku" }, T0 + 1);
    const edit = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "c" }, T0 + 2);
    const inRepo = createRun(d, c, "atticpc", { to: "atticpc:codex", prompt: "d", repo: "hub", profile: "read" }, T0 + 3);
    const editRepo = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "e", repo: "hub" }, T0 + 4);
    const fine = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "f" }, T0 + 5);
    const now = config({
      targets: {
        "atticpc:claude": { default_model: "sonnet", models: ["sonnet"] },
        "atticpc:codex": { max_profile: "read" },
        "atticpc:openclaw": { max_profile: "read" },
      },
      repos: { hub: { policy: "readonly", paths: { atticpc: "/home/u/code/hub" } } },
      rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["laptop:*"] } },
    });
    expect(claimRun(d, now, "atticpc", T0 + 10)!.id).toBe(inRepo.id);
    expect(claimRun(d, now, "atticpc", T0 + 10)!.id).toBe(fine.id);
    const error = (id: string) => getRun(d, now, id, T0 + 10)!.error;
    expect(error(byLaptop.id)).toBe("laptop may no longer dispatch to atticpc:claude");
    expect(error(haiku.id)).toBe("model haiku is no longer allowed on atticpc:claude");
    expect(error(edit.id)).toBe('atticpc:openclaw now allows at most the "read" profile');
    expect(error(editRepo.id)).toBe('repo "hub" is now read-only for dispatch');
  });

  test("cancel: only the requester, or a node that may dispatch to the target", () => {
    const d = db();
    const c = config();
    const toLaptop = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0);
    const e = errorOf(() => cancelRun(d, c, toLaptop.id, T0, "laptop")); // laptop may only dispatch to atticpc:*
    expect([e.status, e.code]).toEqual([403, "not_allowed"]);
    expect(cancelRun(d, c, toLaptop.id, T0, "atticpc").state).toBe("cancelled");
    const fromLaptop = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "b" }, T0);
    expect(cancelRun(d, c, fromLaptop.id, T0, "atticpc").state).toBe("cancelled"); // atticpc may dispatch there too
  });

  test("reply: continues the session on the same target, profile and repo, in the thread's workdir", () => {
    const d = db();
    const c = config();
    const sid = "30b1a529-2bf3-4734-891a-c2c62270a484";
    const first = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a", model: "haiku", repo: "hub", profile: "read" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", first.id, { session_native_id: sid }, T0);
    finishRun(d, c, "atticpc", first.id, { state: "needs_input", question: "which branch?" }, T0 + 1);
    const second = replyRun(d, c, "laptop", first.id, { prompt: "main" }, T0 + 2);
    expect(second).toMatchObject({
      target_node: "atticpc",
      harness: "claude",
      model: "haiku",
      profile: "read",
      repo: "hub",
      requester: "laptop",
      parent_id: first.id,
      title: "re: a",
      state: "queued",
    });
    expect(claimRun(d, c, "atticpc", T0 + 3)!.resume).toEqual({ native_id: sid, workdir_id: first.id });
    startRun(d, c, "atticpc", second.id, { session_native_id: sid }, T0 + 3);
    finishRun(d, c, "atticpc", second.id, { state: "succeeded", session_native_id: sid }, T0 + 4);
    const third = replyRun(d, c, "atticpc", second.id, { prompt: "thanks", model: "sonnet" }, T0 + 5);
    expect([third.model, third.title]).toEqual(["sonnet", "re: re: a"]);
    expect(claimRun(d, c, "atticpc", T0 + 6)!.resume).toEqual({ native_id: sid, workdir_id: first.id });
    expect(getRun(d, c, first.id, T0)!.replies).toEqual([second.id]);
    expect(getRun(d, c, second.id, T0)!.replies).toEqual([third.id]);
  });

  test("reply: refused while the thread is busy, without a session, or outside the matrix", () => {
    const d = db();
    const c = config();
    const code = (fn: () => unknown) => errorOf(fn).code;
    const a = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "a" }, T0);
    expect(code(() => replyRun(d, c, "atticpc", a.id, { prompt: "b" }, T0))).toBe("run_active");
    claimRun(d, c, "laptop", T0);
    startRun(d, c, "laptop", a.id, {}, T0);
    finishRun(d, c, "laptop", a.id, { state: "crashed" }, T0);
    expect(code(() => replyRun(d, c, "atticpc", a.id, { prompt: "b" }, T0))).toBe("no_session");
    const b = createRun(d, c, "atticpc", { to: "laptop:codex", prompt: "b" }, T0);
    claimRun(d, c, "laptop", T0);
    finishRun(d, c, "laptop", b.id, { state: "succeeded", session_native_id: "t1" }, T0);
    expect(code(() => replyRun(d, c, "laptop", b.id, { prompt: "c" }, T0))).toBe("not_allowed"); // laptop may only dispatch to atticpc:*
    replyRun(d, c, "atticpc", b.id, { prompt: "c" }, T0);
    expect(code(() => replyRun(d, c, "atticpc", b.id, { prompt: "d" }, T0))).toBe("thread_busy");
    expect(code(() => replyRun(d, c, "atticpc", "rzzzzzz", { prompt: "d" }, T0))).toBe("run_not_found");
  });

  test("reply: adds commands, auto mode and hosts to its thread's access, checked as a new run's would be", () => {
    const d = db();
    const c = config({ rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"] }, max_runs_per_hour: 100 } });
    const code = (fn: () => unknown) => errorOf(fn).code;
    const sid = "30b1a529-2bf3-4734-891a-c2c62270a484";
    let t = T0;
    /** A finished run to reply to. */
    const done = (body: Record<string, unknown>, requester = "atticpc") => {
      const r = createRun(d, c, requester, { prompt: "x", ...body }, t++);
      const node = r.target_node;
      claimRun(d, c, node, t++);
      startRun(d, c, node, r.id, { session_native_id: sid }, t++);
      finishRun(d, c, node, r.id, { state: "needs_input", question: "allow hostname -I", session_native_id: sid }, t++);
      return r;
    };
    const finish = (r: RunDetail) => {
      const job = claimRun(d, c, r.target_node, t++)!;
      startRun(d, c, r.target_node, r.id, { session_native_id: sid }, t++);
      finishRun(d, c, r.target_node, r.id, { state: "succeeded", session_native_id: sid }, t++);
      return job;
    };

    // A read run that was refused a command: the reply allows it, and the next reply keeps it.
    const read = done({ to: "atticpc:claude", profile: "read", path: "/home/u/code/app", allow_commands: ["make lint"] });
    const second = replyRun(d, c, "laptop", read.id, { prompt: "allowed", allow_commands: [" hostname -I ", "make lint"] }, t++);
    expect(second.access).toMatchObject({ path: "/home/u/code/app", mode: "allowlist", allow_commands: ["make lint", "hostname -I"], check: false });
    expect(finish(second).access!.allow_commands).toEqual(["make lint", "hostname -I"]);
    const third = replyRun(d, c, "atticpc", second.id, { prompt: "go on" }, t++);
    expect(third.access!.allow_commands).toEqual(["make lint", "hostname -I"]);
    finish(third);
    // The run it answers is what counts: an earlier turn's reply starts from that turn's access.
    expect(getRun(d, c, read.id, t)!.access!.allow_commands).toEqual(["make lint"]);
    // What is added passes a new run's checks: a pattern, at most 20 in all, never a file tool; a read run takes no auto mode or hosts.
    expect(code(() => replyRun(d, c, "atticpc", third.id, { prompt: "y", allow_commands: ["Read(//home/u/.keys/**)"] }, t))).toBe("invalid_request");
    expect(code(() => replyRun(d, c, "atticpc", third.id, { prompt: "y", allow_commands: "hostname" }, t))).toBe("invalid_request");
    expect(code(() => replyRun(d, c, "atticpc", third.id, { prompt: "y", allow_commands: Array.from({ length: 19 }, (_, i) => `tool${i}`) }, t))).toBe("invalid_request");
    expect(code(() => replyRun(d, c, "atticpc", third.id, { prompt: "y", mode: "auto" }, t))).toBe("mode_unsupported");
    expect(code(() => replyRun(d, c, "atticpc", third.id, { prompt: "y", mode: "allowlist" }, t))).toBe("invalid_request");
    expect(code(() => replyRun(d, c, "atticpc", third.id, { prompt: "y", allow_hosts: ["npmjs.org"] }, t))).toBe("invalid_request");
    // Nothing was queued by the refused replies.
    expect(replyRun(d, c, "atticpc", third.id, { prompt: "y", allow_commands: [] }, t++).access!.allow_commands).toEqual(["make lint", "hostname -I"]);

    // An edit run: auto mode and hosts from the reply on; they stay for the turns after.
    const edit = done({ to: "atticpc:claude", allow_hosts: ["registry.npmjs.org"] });
    const auto = replyRun(d, c, "atticpc", edit.id, { prompt: "y", mode: "auto", allow_hosts: ["*.expo.dev", "registry.npmjs.org"] }, t++);
    expect(auto.access).toMatchObject({ mode: "auto", allow_hosts: ["registry.npmjs.org", "*.expo.dev"] });
    const job = finish(auto);
    expect(job.access).toMatchObject({ mode: "auto", claude_sandbox: "required" });
    expect(job.access!.sandbox_domains).toEqual(expect.arrayContaining(["registry.npmjs.org", "*.expo.dev"]));
    expect(replyRun(d, c, "atticpc", auto.id, { prompt: "y" }, t++).access!.mode).toBe("auto");
    // A thread without the sandbox takes no hosts (it reaches every host already).
    const open = done({ to: "atticpc:claude", no_sandbox: true, allow_commands: ["npm *"] });
    expect(code(() => replyRun(d, c, "atticpc", open.id, { prompt: "y", allow_hosts: ["npmjs.org"] }, t))).toBe("invalid_request");
    expect(replyRun(d, c, "atticpc", open.id, { prompt: "y", allow_commands: ["npx *"] }, t++).access).toMatchObject({ no_sandbox: true, allow_commands: ["npm *", "npx *"] });

    // Codex: auto mode on an edit run; command patterns are Claude's.
    const codex = done({ to: "laptop:codex" });
    expect(code(() => replyRun(d, c, "atticpc", codex.id, { prompt: "y", allow_commands: ["make"] }, t))).toBe("access_unsupported");
    const autoOff = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_auto: false } } };
    expect(code(() => replyRun(d, autoOff, "atticpc", codex.id, { prompt: "y", mode: "auto" }, t))).toBe("mode_unsupported");
    const optedIn = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_auto: true } } };
    expect(replyRun(d, optedIn, "atticpc", codex.id, { prompt: "y", mode: "auto" }, t++).access!.mode).toBe("auto");
    // OpenClaw runs have no access settings to add to.
    const oc = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "a" }, t++);
    claimRun(d, c, "atticpc", t++);
    finishRun(d, c, "atticpc", oc.id, { state: "succeeded", session_native_id: "delegated#12" }, t++);
    expect(code(() => replyRun(d, c, "atticpc", oc.id, { prompt: "y", allow_commands: ["make"] }, t))).toBe("access_unsupported");
    // The node asking still has to be allowed to dispatch there at all.
    const far = done({ to: "laptop:codex" });
    expect(code(() => replyRun(d, c, "laptop", far.id, { prompt: "y", mode: "auto" }, t))).toBe("not_allowed");
  });

  test("ask mode: a run's question waits for its requester's answer; the hub refuses what no agent may allow and what nobody answers", () => {
    const d = db();
    const c = config({ rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"] }, max_runs_per_hour: 100 } });
    const code = (fn: () => unknown) => errorOf(fn).code;
    const MIN = 60_000;
    let t = T0;
    const r = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "x", mode: "ask" }, t++);
    expect(r.access!.mode).toBe("ask");
    // The node is told how long the hub waits (rules.approvals.timeout_minutes, 10 unless set).
    expect(claimRun(d, c, "atticpc", t++)!.access).toMatchObject({ mode: "ask", approval_timeout_seconds: 600 });
    startRun(d, c, "atticpc", r.id, {}, t++);
    expect(getRun(d, c, r.id, t)).toMatchObject({ awaiting_approval: false, approval: null, approvals: [] });

    // The node reports the question with every progress report; the hub starts the clock at the first.
    const asked = t;
    const q1 = { id: "a1", tool: "Bash", input: "make deploy-docs", reason: "the agent's note: publish the docs" };
    const waiting = progressRun(d, c, "atticpc", r.id, { approval: q1 }, t++);
    expect(waiting).toMatchObject({ state: "running", awaiting_approval: true });
    expect(waiting.approval).toEqual({ ...q1, asked_at: asked, expires_at: asked + 10 * MIN, decision: null, decided_by: null, decided_at: null, message: null });
    expect(progressRun(d, c, "atticpc", r.id, { approval: q1, activity: "Bash: make deploy-docs" }, t++).approval!.asked_at).toBe(asked);
    expect(listRuns(d, { state: "active" }, t)[0]).toMatchObject({ id: r.id, awaiting_approval: true });

    // Only the node that dispatched the run answers, and only the question it looked at.
    expect(code(() => approveRun(d, c, "atticpc", r.id, { approval_id: "a1", decision: "allow" }, t))).toBe("not_your_run");
    expect(code(() => approveRun(d, c, "laptop", r.id, { approval_id: "a7", decision: "allow" }, t))).toBe("approval_changed");
    expect(code(() => approveRun(d, c, "laptop", r.id, { approval_id: "a1", decision: "yes" }, t))).toBe("invalid_request");
    expect(code(() => approveRun(d, c, "laptop", "rzzzzzz", { approval_id: "a1", decision: "allow" }, t))).toBe("run_not_found");
    const answeredAt = t;
    const allowed = approveRun(d, c, "laptop", r.id, { approval_id: "a1", decision: "allow" }, t++);
    expect(allowed).toMatchObject({ awaiting_approval: false, approval: { id: "a1", decision: "allow", decided_by: "laptop", decided_at: answeredAt } });
    expect(code(() => approveRun(d, c, "laptop", r.id, { approval_id: "a1", decision: "deny" }, t))).toBe("no_approval_pending");
    // The node hears it in the reply to its next report, then says it has moved on.
    expect(progressRun(d, c, "atticpc", r.id, { approval: q1 }, t++).approval).toMatchObject({ id: "a1", decision: "allow" });
    const moved = progressRun(d, c, "atticpc", r.id, { approval: null }, t++);
    expect([moved.approval, moved.approvals!.map((a) => `${a.id}:${a.decision}`)]).toEqual([null, ["a1:allow"]]);
    // A report without the field changes nothing; an answered question isn't asked again.
    expect(progressRun(d, c, "atticpc", r.id, { activity: "Bash: ls" }, t++).approvals).toHaveLength(1);
    expect(progressRun(d, c, "atticpc", r.id, { approval: q1 }, t++)).toMatchObject({ awaiting_approval: false, approval: null });

    // What no agent may allow is refused at once, with the reason; the run goes on.
    const sudo = progressRun(d, c, "atticpc", r.id, { approval: { id: "a2", tool: "Bash", input: "sudo make install" } }, t++);
    expect(sudo).toMatchObject({ awaiting_approval: false, approval: { decision: "deny", decided_by: "hub", message: "not for an agent to allow (running as root); ask the owner" } });
    expect(code(() => approveRun(d, c, "laptop", r.id, { approval_id: "a2", decision: "allow" }, t))).toBe("no_approval_pending");
    const refusedAtOnce = [
      "pio run -t upload",
      "gog gmail send --to a@b.c",
      "curl https://api.telegram.org/bot1/sendMessage",
      "npm publish",
      // The same things said less plainly: a path, quotes, a line break, a command substitution.
      "/usr/bin/sudo make install",
      'echo ok; "sudo" ls',
      "x=$(sudo id)",
      "echo hi | /usr/bin/mail a@b.c",
    ];
    for (const input of refusedAtOnce) {
      const id = `a${t - T0}`;
      expect([input, progressRun(d, c, "atticpc", r.id, { approval: { id, tool: "Bash", input } }, t++).approval!.decision]).toEqual([input, "deny"]);
    }
    // Words that only look like one of them are ordinary questions.
    for (const input of ["grep -rn retry src/mail/queue.ts", "npm run test:mail", "cat /etc/sudoers.d/README", "git log --grep=upload"]) {
      const id = `a${t - T0}`;
      expect([input, progressRun(d, c, "atticpc", r.id, { approval: { id, tool: "Bash", input } }, t++).approval!.decision]).toEqual([input, null]);
    }

    // The built-in list is about commands: a file that mentions one isn't running it.
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a79", tool: "Write", input: '/home/u/notes/setup.md\n{"content":"run sudo apt install x, then npm publish"}' } }, t++).approval!.decision).toBeNull();

    // The action is kept whole or not taken: nothing an answer covers is cut or hidden.
    expect(code(() => progressRun(d, c, "atticpc", r.id, { approval: { id: "a80", tool: "Bash", input: `echo ${"x".repeat(2000)}` } }, t))).toBe("invalid_request");
    const fake = "sk-ant-api03-abcdefghijklmnopqrstuvwx1234";
    const hidden = progressRun(d, c, "atticpc", r.id, { approval: { id: "a81", tool: "Bash", input: `curl -H "x-api-key: ${fake}" https://example.com` } }, t++);
    expect(hidden.approval).toMatchObject({ decision: "deny", decided_by: "hub", message: "part of it reads as a secret, so it can't be shown whole" });
    expect(JSON.stringify(hidden)).not.toContain(fake);
    // What a secret pattern would hide is still read for what no agent may allow.
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a82", tool: "Bash", input: 'echo "-----BEGIN A-----"; sudo id; echo "-----END A-----"' } }, t++).approval!.message).toContain(
      "running as root",
    );

    // A refusal with the requester's reason; the next question replaces the one before it.
    progressRun(d, c, "atticpc", r.id, { approval: { id: "a90", tool: "Edit", input: "/home/u/notes/todo.md\nwrite 12 characters" } }, t++);
    expect(approveRun(d, c, "laptop", r.id, { approval_id: "a90", decision: "deny", message: " leave my notes alone " }, t++).approval).toMatchObject({
      decision: "deny",
      decided_by: "laptop",
      message: "leave my notes alone",
    });
    const next = progressRun(d, c, "atticpc", r.id, { approval: { id: "a91", tool: "Bash", input: "make lint" } }, t++);
    expect(next.approval).toMatchObject({ id: "a91", decision: null });
    expect(next.approvals!.at(-1)).toMatchObject({ id: "a90", decision: "deny" });

    // Nobody answers: the hub refuses it at its own deadline, so a late answer can't also win.
    const late = next.approval!.expires_at;
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a91", tool: "Bash", input: "make lint" } }, late - 1).approval!.decision).toBeNull();
    expect(code(() => approveRun(d, c, "laptop", r.id, { approval_id: "a91", decision: "allow" }, late))).toBe("approval_expired");
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a91", tool: "Bash", input: "make lint" } }, late).approval).toMatchObject({
      decision: "deny",
      decided_by: "hub",
      message: "nobody answered in time",
    });
    t = late + 1;

    // A node that went quiet mid-question: the question reads as refused once its time is up, so nobody
    // waits on it or is told to answer it; the record is written when the node next reports.
    const quiet = progressRun(d, c, "atticpc", r.id, { approval: { id: "a95", tool: "Bash", input: "make docs" } }, t++);
    expect(getRun(d, c, r.id, quiet.approval!.expires_at - 1)).toMatchObject({ awaiting_approval: true, approval: { decision: null } });
    expect(getRun(d, c, r.id, quiet.approval!.expires_at)).toMatchObject({
      awaiting_approval: false,
      approval: { id: "a95", decision: "deny", decided_by: "hub", message: "nobody answered in time" },
    });
    expect(listRuns(d, { state: "active" }, quiet.approval!.expires_at)[0]).toMatchObject({ id: r.id, awaiting_approval: false });
    t = quiet.approval!.expires_at + 1;

    // The requester allowed it, but the node had stopped waiting (it couldn't reach the hub): it didn't run, and the record says so.
    progressRun(d, c, "atticpc", r.id, { approval: { id: "a96", tool: "Bash", input: "make docs" } }, t++);
    approveRun(d, c, "laptop", r.id, { approval_id: "a96", decision: "allow" }, t++);
    const unheard = progressRun(d, c, "atticpc", r.id, { approval: null, approval_gave_up: "a96" }, t++);
    expect(unheard.approvals!.at(-1)).toMatchObject({ id: "a96", decision: "deny", decided_by: "hub", message: "the answer didn't reach the run's machine in time" });
    // Naming some other question changes nothing about this one.
    progressRun(d, c, "atticpc", r.id, { approval: { id: "a97", tool: "Bash", input: "make docs" } }, t++);
    approveRun(d, c, "laptop", r.id, { approval_id: "a97", decision: "allow" }, t++);
    expect(progressRun(d, c, "atticpc", r.id, { approval: null, approval_gave_up: "a96" }, t++).approvals!.at(-1)).toMatchObject({ id: "a97", decision: "allow", decided_by: "laptop" });

    // hub.yaml got stricter while a question was open: an allow is judged by the rules as they are now.
    progressRun(d, c, "atticpc", r.id, { approval: { id: "a98", tool: "Bash", input: "make docs" } }, t++);
    const stricter = { ...c, rules: { ...c.rules, approvals: { never: [{ pattern: "\\bmake\\b", reason: "builds are ours" }] } } } as typeof c;
    expect(code(() => approveRun(d, stricter, "laptop", r.id, { approval_id: "a98", decision: "allow" }, t))).toBe("not_for_an_agent");
    expect(getRun(d, c, r.id, t)).toMatchObject({ awaiting_approval: false, approval: { id: "a98", decision: "deny", decided_by: "hub", message: "not for an agent to allow (builds are ours); ask the owner" } });
    // A refusal needs no second opinion.
    progressRun(d, c, "atticpc", r.id, { approval: { id: "a99", tool: "Bash", input: "make docs" } }, t++);
    expect(approveRun(d, stricter, "laptop", r.id, { approval_id: "a99", decision: "deny" }, t++).approval).toMatchObject({ decision: "deny", decided_by: "laptop" });

    // A question still open when the run ends is closed with it.
    progressRun(d, c, "atticpc", r.id, { approval: { id: "a92", tool: "Bash", input: "make docs" } }, t++);
    expect(code(() => progressRun(d, c, "atticpc", r.id, { approval: { id: "nope", tool: "Bash", input: "x" } }, t))).toBe("invalid_request");
    expect(code(() => progressRun(d, c, "atticpc", r.id, { approval: { id: "a93", tool: "Bash", input: "" } }, t))).toBe("invalid_request");
    const done = finishRun(d, c, "atticpc", r.id, { state: "succeeded" }, t++);
    expect([done.awaiting_approval, done.approval, done.approvals!.at(-1)]).toEqual([false, null, expect.objectContaining({ id: "a92", decision: "deny", decided_by: "hub", message: "not answered" })]);
    expect(code(() => approveRun(d, c, "laptop", r.id, { approval_id: "a92", decision: "allow" }, t))).toBe("finished");

    // Allowed at the very end, and the run ended before its node acted on the answer: "allowed" mustn't read as "ran".
    const ending = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "x", mode: "ask" }, t++);
    claimRun(d, c, "atticpc", t++);
    startRun(d, c, "atticpc", ending.id, {}, t++);
    progressRun(d, c, "atticpc", ending.id, { approval: { id: "a1", tool: "Bash", input: "make docs" } }, t++);
    approveRun(d, c, "laptop", ending.id, { approval_id: "a1", decision: "allow" }, t++);
    expect(finishRun(d, c, "atticpc", ending.id, { state: "cancelled" }, t++).approvals!.at(-1)).toMatchObject({
      id: "a1",
      decision: "allow",
      message: "the run ended before it confirmed getting this answer, so the action may not have run",
    });

    // A Codex --auto run queued while the node allowed it isn't handed out after the owner turned that off.
    const on = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_auto: true } } };
    const queued = createRun(d, on, "atticpc", { to: "laptop:codex", prompt: "x", mode: "auto" }, t++);
    const off = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_auto: false } } };
    expect(claimRun(d, off, "laptop", t++)).toBeNull();
    expect(getRun(d, c, queued.id, t)).toMatchObject({ state: "failed", error: "auto mode on codex is no longer on for laptop (nodes.laptop.codex_auto)" });
    const still = createRun(d, on, "atticpc", { to: "laptop:codex", prompt: "x", mode: "auto" }, t++);
    expect(claimRun(d, on, "laptop", t++)!.id).toBe(still.id);

    // The same for Codex --ask.
    const askOn = { ...c, nodes: { ...c.nodes, laptop: { ...c.nodes.laptop!, codex_ask: true } } };
    const askQueued = createRun(d, askOn, "atticpc", { to: "laptop:codex", prompt: "x", mode: "ask" }, t++);
    expect(claimRun(d, c, "laptop", t++)).toBeNull();
    expect(getRun(d, c, askQueued.id, t)).toMatchObject({ state: "failed", error: "ask mode on codex is no longer on for laptop (nodes.laptop.codex_ask)" });
    const askStill = createRun(d, askOn, "atticpc", { to: "laptop:codex", prompt: "x", mode: "ask" }, t++);
    expect(claimRun(d, askOn, "laptop", t++)!.id).toBe(askStill.id);

    // A run that wasn't dispatched to ask has nobody waiting to answer.
    const plain = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "x" }, t++);
    claimRun(d, c, "atticpc", t++);
    startRun(d, c, "atticpc", plain.id, {}, t++);
    expect(code(() => progressRun(d, c, "atticpc", plain.id, { approval: { id: "a1", tool: "Bash", input: "make" } }, t))).toBe("invalid_request");
    expect(code(() => approveRun(d, c, "laptop", plain.id, { approval_id: "a1", decision: "allow" }, t))).toBe("no_approval_pending");
  });

  test("ask mode: claude targets, read or edit; hub.yaml sets the wait and what no agent may allow", () => {
    const d = db();
    const c = config({
      rules: {
        dispatch_matrix: { atticpc: ["*"] },
        max_runs_per_hour: 100,
        approvals: { timeout_minutes: 3, never: [{ pattern: "^mcp__slack|\\bmake\\s+release\\b", reason: "ours to do" }] },
      },
    });
    const code = (fn: () => unknown) => errorOf(fn).code;
    let t = T0;
    expect(code(() => parseAccess(c, "laptop:codex", "edit", null, { mode: "ask" }))).toBe("mode_unsupported");
    expect(parseAccess(c, "atticpc:claude", "read", null, { mode: "ask" })!.mode).toBe("ask");
    // Without the sandbox, asking is one of the ways anything beyond the allow-list runs.
    expect(parseAccess(c, "atticpc:claude", "edit", null, { mode: "ask", no_sandbox: true })).toMatchObject({ mode: "ask", no_sandbox: true });
    expect(code(() => parseAccess(c, "atticpc:claude", "edit", null, { no_sandbox: true, mode: "allowlist" }))).toBe("invalid_request");

    const r = createRun(d, c, "atticpc", { to: "atticpc:claude", profile: "read", prompt: "x", mode: "ask" }, t++);
    expect(claimRun(d, c, "atticpc", t++)!.access!.approval_timeout_seconds).toBe(180);
    startRun(d, c, "atticpc", r.id, { session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, t++);
    const asked = t;
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a1", tool: "Bash", input: "sudo ls" } }, t++).approval).toMatchObject({ decision: null, expires_at: asked + 180_000 });
    // The configured list replaces the built-in one, and can name a tool.
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a2", tool: "Bash", input: "make  release" } }, t++).approval!.message).toBe("not for an agent to allow (ours to do); ask the owner");
    expect(progressRun(d, c, "atticpc", r.id, { approval: { id: "a3", tool: "mcp__slack__post", input: '{"text":"hi"}' } }, t++).approval!.decision).toBe("deny");
    finishRun(d, c, "atticpc", r.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, t++);

    // A reply keeps ask mode, and can turn it on for a thread that didn't have it.
    expect(replyRun(d, c, "atticpc", r.id, { prompt: "go on" }, t++).access!.mode).toBe("ask");
    const plain = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, t++);
    claimRun(d, c, "atticpc", t++);
    startRun(d, c, "atticpc", plain.id, { session_native_id: "d397e187-8890-4527-8d53-d1017fc3465e" }, t++);
    finishRun(d, c, "atticpc", plain.id, { state: "needs_input", question: "allow make docs", session_native_id: "d397e187-8890-4527-8d53-d1017fc3465e" }, t++);
    expect(replyRun(d, c, "atticpc", plain.id, { prompt: "ask me", mode: "ask" }, t++).access!.mode).toBe("ask");
  });

  test("reply: an OpenClaw thread follows the helper reference, not the session id", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "a", model: "opencode-go/deepseek-v4-pro" }, T0);
    claimRun(d, c, "atticpc", T0);
    startRun(d, c, "atticpc", a.id, {}, T0);
    progressRun(d, c, "atticpc", a.id, { activity: "OpenClaw: running", session_native_id: "delegated#57", harness_ref: "57" }, T0);
    finishRun(d, c, "atticpc", a.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, T0);
    const r = replyRun(d, c, "atticpc", a.id, { prompt: "more" }, T0);
    expect(r.model).toBe("opencode-go/deepseek-v4-pro");
    expect(claimRun(d, c, "atticpc", T0)!.resume).toEqual({ native_id: "57", workdir_id: a.id });
    // Runs from before harness_ref existed: the "delegated#N" native id still works.
    const old = createRun(d, c, "atticpc", { to: "atticpc:openclaw", prompt: "old" }, T0);
    claimRun(d, c, "atticpc", T0);
    finishRun(d, c, "atticpc", old.id, { state: "succeeded", session_native_id: "delegated#12" }, T0);
    replyRun(d, c, "atticpc", old.id, { prompt: "more" }, T0);
    expect(claimRun(d, c, "atticpc", T0)!.resume!.native_id).toBe("12");
  });

  test("list: newest first, active filter, node filter", () => {
    const d = db();
    const c = config();
    const a = createRun(d, c, "atticpc", { to: "atticpc:claude", prompt: "a" }, T0);
    const l = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "b" }, T0 + 1);
    cancelRun(d, c, a.id, T0 + 2, "atticpc");
    expect(listRuns(d, { state: "all" }, T0).map((r) => r.id)).toEqual([l.id, a.id]);
    expect(listRuns(d, { state: "active" }, T0).map((r) => r.id)).toEqual([l.id]);
    expect(listRuns(d, { node: "laptop" }, T0).map((r) => r.id)).toEqual([l.id]);
  });
});

describe("HTTP", () => {
  function start() {
    const dir = mkdtempSync(join(tmpdir(), "hub-runs-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const server = createServer({ db: d, config: config(), configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    return { d, server, base: `http://127.0.0.1:${server.port}` };
  }
  async function token(base: string, d: ReturnType<typeof openDb>, node: string, scopes: string[]) {
    const { code } = createEnrollCode(d, node, scopes as never, 10);
    const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) });
    return ((await res.json()) as { token: string }).token;
  }
  const call = (base: string, tok: string, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("a question that is the owner's doesn't end a wait for an approval; the wait is remembered for the unattended rule", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-runs-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const c = config({ rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"] }, max_runs_per_hour: 100, approvals: { owner: { telegram: { chat_id: "1" } } } } });
    const server = createServer({ db: d, config: c, configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const run = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x", mode: "ask" })).json()) as RunDetail;
      const job = (await (await call(base, agent, "GET", "/v1/jobs/claim")).json()) as ClaimResponse;
      expect(job.job!.access!.approval_timeout_seconds).toBe(10 * 60 + 30 * 60);
      await call(base, agent, "POST", `/v1/runs/${run.id}/start`, { cwd: "/w" });
      await call(base, agent, "POST", `/v1/runs/${run.id}/progress`, { approval: { id: "a1", tool: "Bash", input: "sudo ls" } });
      const t0 = Date.now();
      const held = (await (await call(base, agent, "GET", `/v1/runs/${run.id}?wait=1&until=approval`)).json()) as RunDetail;
      expect(held.approval).toMatchObject({ for: "owner", decision: null });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    } finally {
      server.stop(true);
    }
  });

  test("a wait for an approval is not remembered when the owner's channel is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-runs-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const server = createServer({ db: d, config: config(), configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    forgetWaiters();
    try {
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const run = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).json()) as RunDetail;
      await call(base, agent, "GET", `/v1/runs/${run.id}?wait=1&until=approval`);
      expect(lastWaiterAt(run.id, Date.now())).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("only the requester's wait for an approval is remembered: another node couldn't answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-runs-http-"));
    mkdirSync(join(dir, "dist"));
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const c = config({ rules: { dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"] }, max_runs_per_hour: 100, approvals: { owner: { telegram: { chat_id: "1" } } } } });
    const server = createServer({ db: d, config: c, configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    forgetWaiters();
    try {
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const other = await token(base, d, "laptop", ["search"]);
      const run = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).json()) as RunDetail;
      await call(base, other, "GET", `/v1/runs/${run.id}?wait=1&until=approval`);
      expect(lastWaiterAt(run.id, Date.now())).toBe(0);
      await call(base, agent, "GET", `/v1/runs/${run.id}?wait=1&until=approval`);
      expect(lastWaiterAt(run.id, Date.now())).toBeGreaterThan(0);
    } finally {
      server.stop(true);
    }
  });

  test("scopes: dispatch to create/cancel, claim to take and report, search to read", async () => {
    const { d, server, base } = start();
    try {
      const reader = await token(base, d, "laptop", ["search"]);
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      expect((await call(base, reader, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).status).toBe(403);
      const created = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).json()) as RunDetail;
      expect(created.state).toBe("queued");
      expect((await call(base, reader, "GET", "/v1/jobs/claim")).status).toBe(403);
      expect((await call(base, reader, "GET", `/v1/runs/${created.id}`)).status).toBe(200);
      expect((await call(base, reader, "POST", `/v1/runs/${created.id}/cancel`)).status).toBe(403);
      const bad = await call(base, agent, "POST", "/v1/runs", { to: "nowhere:x", prompt: "x" });
      expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([404, "unknown_target"]);
    } finally {
      server.stop(true);
    }
  });

  test("a long-polling claim wakes when a run is created, and a waiting client wakes when it finishes", async () => {
    const { d, server, base } = start();
    try {
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const t0 = Date.now();
      const claiming = call(base, agent, "GET", "/v1/jobs/claim?wait=10");
      await Bun.sleep(200);
      const created = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).json()) as RunDetail;
      const claim = (await (await claiming).json()) as ClaimResponse;
      expect(claim.job?.id).toBe(created.id);
      expect(Date.now() - t0).toBeLessThan(3000);

      const waiting = call(base, agent, "GET", `/v1/runs/${created.id}?wait=10`);
      await call(base, agent, "POST", `/v1/runs/${created.id}/start`, { cwd: "/w" });
      await Bun.sleep(100);
      await call(base, agent, "POST", `/v1/runs/${created.id}/finish`, { state: "succeeded", final_text: "ok" });
      const done = (await (await waiting).json()) as RunDetail;
      expect([done.state, done.final_text]).toEqual(["succeeded", "ok"]);

      const hb = (await (await call(base, agent, "POST", "/v1/heartbeat", { agent_version: "0", os: "linux", hostname: "h", active_runs: [] })).json()) as {
        cancel: string[];
      };
      expect(hb.cancel).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("reply over HTTP needs the dispatch scope", async () => {
    const { d, server, base } = start();
    try {
      const reader = await token(base, d, "laptop", ["search"]);
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const run = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).json()) as RunDetail;
      claimRun(d, config(), "atticpc", Date.now());
      finishRun(d, config(), "atticpc", run.id, { state: "succeeded", session_native_id: "30b1a529-2bf3-4734-891a-c2c62270a484" }, Date.now());
      expect((await call(base, reader, "POST", `/v1/runs/${run.id}/reply`, { prompt: "y" })).status).toBe(403);
      const res = await call(base, agent, "POST", `/v1/runs/${run.id}/reply`, { prompt: "y" });
      expect(res.status).toBe(201);
      expect(((await res.json()) as RunDetail).parent_id).toBe(run.id);
    } finally {
      server.stop(true);
    }
  });

  test("approve over HTTP: the dispatch scope; a wait that asks for it ends when the run needs an answer", async () => {
    const { d, server, base } = start();
    try {
      const reader = await token(base, d, "laptop", ["search"]);
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const run = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x", mode: "ask" })).json()) as RunDetail;
      await call(base, agent, "GET", "/v1/jobs/claim");
      await call(base, agent, "POST", `/v1/runs/${run.id}/start`, { cwd: "/w" });
      // A caller that only waits for the end isn't woken by a question (it would spin on it).
      const t0 = Date.now();
      const plainWait = call(base, agent, "GET", `/v1/runs/${run.id}?wait=1`);
      const askWait = call(base, agent, "GET", `/v1/runs/${run.id}?wait=10&until=approval`);
      await Bun.sleep(100);
      await call(base, agent, "POST", `/v1/runs/${run.id}/progress`, { approval: { id: "a1", tool: "Bash", input: "make docs" } });
      const stopped = (await (await askWait).json()) as RunDetail;
      expect([stopped.state, stopped.awaiting_approval, stopped.approval?.input]).toEqual(["running", true, "make docs"]);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(((await (await plainWait).json()) as RunDetail).state).toBe("running");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(900);

      expect((await call(base, reader, "POST", `/v1/runs/${run.id}/approve`, { approval_id: "a1", decision: "allow" })).status).toBe(403);
      const wrong = await call(base, agent, "POST", `/v1/runs/${run.id}/approve`, { approval_id: "a2", decision: "allow" });
      expect([wrong.status, ((await wrong.json()) as { error: string }).error]).toEqual([409, "approval_changed"]);
      const ok = await call(base, agent, "POST", `/v1/runs/${run.id}/approve`, { approval_id: "a1", decision: "allow" });
      expect([ok.status, ((await ok.json()) as RunDetail).approval?.decision]).toEqual([200, "allow"]);
      // Answered: the same wait now runs to the end of the run.
      const toEnd = call(base, agent, "GET", `/v1/runs/${run.id}?wait=10&until=approval`);
      await Bun.sleep(100);
      await call(base, agent, "POST", `/v1/runs/${run.id}/finish`, { state: "succeeded", final_text: "ok" });
      expect(((await (await toEnd).json()) as RunDetail).state).toBe("succeeded");
    } finally {
      server.stop(true);
    }
  });

  test("a --repo --base run goes only to an agent that says it knows base", async () => {
    const { d, server, base } = start();
    try {
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const send = async () => (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x", repo: "hub", profile: "read", base: "pr:12" })).json()) as RunDetail;
      const old = await send();
      expect(((await (await call(base, agent, "GET", "/v1/jobs/claim?wait=0&research=1")).json()) as ClaimResponse).job).toBeNull();
      expect(getRun(d, config(), old.id, Date.now())).toMatchObject({ state: "failed", error: expect.stringContaining("would work on other code than pr:12") });
      const next = await send();
      expect(((await (await call(base, agent, "GET", "/v1/jobs/claim?wait=0&research=1&base=1")).json()) as ClaimResponse).job).toMatchObject({ id: next.id, access: { base: "pr:12" } });
    } finally {
      server.stop(true);
    }
  });

  test("a fetches-only claim (a node at its run limit) leaves runs queued", async () => {
    const { d, server, base } = start();
    try {
      const agent = await token(base, d, "atticpc", ["claim", "search", "dispatch"]);
      const run = (await (await call(base, agent, "POST", "/v1/runs", { to: "atticpc:claude", prompt: "x" })).json()) as RunDetail;
      const only = (await (await call(base, agent, "GET", "/v1/jobs/claim?wait=1&only=fetch")).json()) as ClaimResponse;
      expect(only.job).toBeNull();
      expect(getRun(d, config(), run.id, Date.now())!.state).toBe("queued");
      const normal = (await (await call(base, agent, "GET", "/v1/jobs/claim?wait=1")).json()) as ClaimResponse;
      expect(normal.job?.id).toBe(run.id);
    } finally {
      server.stop(true);
    }
  });

  test("an empty long-poll returns after its wait", async () => {
    const { d, server, base } = start();
    try {
      const agent = await token(base, d, "atticpc", ["claim"]);
      const t0 = Date.now();
      const res = (await (await call(base, agent, "GET", "/v1/jobs/claim?wait=1")).json()) as ClaimResponse;
      expect(res.job).toBeNull();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    } finally {
      server.stop(true);
    }
  });
});
