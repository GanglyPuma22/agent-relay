import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { hubConfigSchema } from "../src/config/schema.ts";
import { canaryArgv, checkHarness, findOpenclaw, judgeCanary, runHealthCheck, type ExecResult, type HealthExec } from "../src/agent/health.ts";
import { dropSessionsIn } from "../src/agent/ingest.ts";
import { runAgent } from "../src/agent/daemon.ts";
import { formatHealthLine, formatHealthTable } from "../src/cli/health.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import {
  assessNode,
  flushHealthNotices,
  HEALTH_RECHECK_DELAY_MS,
  healthDue,
  listHealth,
  offerHealthCheck,
  offerTimeoutMs,
  pendingHealthNotices,
  recordHealth,
  requestHealthCheck,
  summarizeHealth,
  type ScheduleRow,
} from "../src/server/health.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { buildReport } from "../src/server/report.ts";
import type { HarnessHealthReport, HealthReport, HealthResponse, HeartbeatResponse, StatusResponse } from "../src/shared/api.ts";

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const OFFER = offerTimeoutMs(2, 90);

function target() {
  return { enabled: true, max_profile: "edit" as const, timeout_minutes: 60, fallback: [] };
}

function config(extra: Partial<HubConfig> = {}): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      laptop: { os: "linux", harnesses: { claude: {}, codex: {} } },
      atticpc: { os: "linux", harnesses: { claude: {} } },
    },
    targets: { "laptop:claude": target(), "laptop:codex": target(), "atticpc:claude": target() },
    ...extra,
  };
}

function db() {
  const d = openDb(":memory:");
  migrate(d, MIGRATIONS);
  return d;
}

function check(harness: string, state: HarnessHealthReport["state"], reason: string | null = null): HarnessHealthReport {
  return { harness, state, reason, bin: `/usr/bin/${harness}`, version: "1.0", auth: state === "ok" ? "ok" : "failed", canary: state === "ok" ? "ok" : "failed", canary_ms: 1200 };
}

function report(checks: HarnessHealthReport[], extra: Partial<HealthReport> = {}): HealthReport {
  return { trigger: "schedule", agent_version: "dev (dev)", disk_free_gib: 50, checks, ...extra };
}

function row(r: Partial<ScheduleRow>): ScheduleRow {
  return { node: "laptop", last_check_at: null, offered_at: null, requested_at: null, recheck_at: null, ...r };
}

/** Records the same down twice (a check and its re-check), so the target is confirmed down. */
function downTwice(d: ReturnType<typeof db>, cfg: HubConfig, at: number, reason = "not logged in: OAuth session expired") {
  recordHealth(d, cfg, "laptop", report([check("claude", "down", reason)]), at, "dev");
  recordHealth(d, cfg, "laptop", report([check("claude", "down", reason)], { trigger: "recheck" }), at + HEALTH_RECHECK_DELAY_MS, "dev");
}

describe("health: scheduling", () => {
  const base = { now: T0, intervalMs: 6 * H, enabled: true, starting: false, offerTimeoutMs: OFFER };

  test("never checked: due now; checked recently: not due; after the interval: due", () => {
    expect(healthDue(null, base)).toBe("schedule");
    const r = row({ last_check_at: T0 - H, offered_at: T0 - H - 1000 });
    expect(healthDue(r, base)).toBeNull();
    expect(healthDue(r, { ...base, now: T0 + 5 * H })).toBe("schedule");
  });

  test("an agent that just started checks at once", () => {
    expect(healthDue(row({ last_check_at: T0 - 60_000, offered_at: T0 - 61_000 }), { ...base, starting: true })).toBe("start");
  });

  test("an outstanding check isn't handed out again until its offer times out (sized to the harnesses)", () => {
    const r = row({ last_check_at: T0 - 7 * H, offered_at: T0 - 60_000 });
    expect(healthDue(r, base)).toBeNull();
    expect(healthDue(r, { ...base, now: T0 - 60_000 + OFFER })).toBe("schedule");
    expect(OFFER).toBeLessThan(10 * 60_000);
  });

  test("hub health run during an outstanding check is honoured after it, not consumed by it", () => {
    const r = row({ last_check_at: T0 - 7 * H, offered_at: T0 - 60_000, requested_at: T0 - 30_000 });
    expect(healthDue(r, base)).toBeNull();
    // The earlier check reports; the request (made after it was handed out) still stands.
    expect(healthDue({ ...r, last_check_at: T0 - 10_000 }, base)).toBe("manual");
    // A request already older than the last offer was served by it.
    expect(healthDue(row({ last_check_at: T0 - 10_000, offered_at: T0 - 20_000, requested_at: T0 - 30_000 }), base)).toBeNull();
  });

  test("hub health run asks even when checks are off; off means no schedule and no start check", () => {
    const r = row({ last_check_at: T0 - H, offered_at: T0 - H, requested_at: T0 - 1000 });
    expect(healthDue(r, { ...base, enabled: false })).toBe("manual");
    expect(healthDue({ ...r, requested_at: null }, { ...base, enabled: false, starting: true })).toBeNull();
    expect(healthDue(row({}), { ...base, enabled: false })).toBeNull();
  });

  test("a re-check is due once its delay is over", () => {
    const r = row({ last_check_at: T0, offered_at: T0 - 1000, recheck_at: T0 + HEALTH_RECHECK_DELAY_MS });
    expect(healthDue(r, { ...base, now: T0 + 1000 })).toBeNull();
    expect(healthDue(r, { ...base, now: T0 + HEALTH_RECHECK_DELAY_MS })).toBe("recheck");
  });

  test("offerHealthCheck marks the offer, sends the node's enabled targets, and honours the interval", () => {
    const d = db();
    const cfg = config({ targets: { ...config().targets, "laptop:codex": { ...target(), enabled: false } }, health: { interval_hours: 2, canary_timeout_seconds: 30 } });
    expect(offerHealthCheck(d, cfg, "laptop", false, T0)).toEqual({ trigger: "schedule", harnesses: ["claude"], canary: true, canary_timeout_seconds: 30 });
    expect(offerHealthCheck(d, cfg, "laptop", false, T0 + 15_000)).toBeUndefined();
    requestHealthCheck(d, cfg, "laptop", T0 + 20_000);
    recordHealth(d, cfg, "laptop", report([check("claude", "ok")]), T0 + 60_000, "dev");
    expect(offerHealthCheck(d, cfg, "laptop", false, T0 + 61_000)?.trigger).toBe("manual");
    recordHealth(d, cfg, "laptop", report([check("claude", "ok")]), T0 + 90_000, "dev");
    expect(offerHealthCheck(d, cfg, "laptop", false, T0 + H)).toBeUndefined();
    expect(offerHealthCheck(d, cfg, "laptop", false, T0 + 90_000 + 2 * H)?.trigger).toBe("schedule");
    requestHealthCheck(d, cfg, undefined, T0 + 4 * H);
    expect(offerHealthCheck(d, cfg, "atticpc", false, T0 + 4 * H + 1)?.trigger).toBe("manual");
    expect(offerHealthCheck(d, cfg, "ghost", false, T0)).toBeUndefined();
  });
});

describe("health: state and transitions", () => {
  test("one failure is degraded (unconfirmed) and schedules a re-check; a second in a row is down", () => {
    const d = db();
    const cfg = config();
    const t1 = recordHealth(d, cfg, "laptop", report([check("claude", "ok"), check("codex", "ok")]), T0, "dev");
    expect(t1.map((t) => `${t.target}:${t.from}->${t.to}`).sort()).toEqual(["laptop:claude:null->ok", "laptop:codex:null->ok", "laptop:null->ok"]);
    const t2 = recordHealth(d, cfg, "laptop", report([check("claude", "down", "not logged in: OAuth session expired"), check("codex", "ok")]), T0 + H, "dev");
    expect(t2).toEqual([{ target: "laptop:claude", from: "ok", to: "degraded" }]);
    expect(listHealth(d, cfg).find((t) => t.target === "laptop:claude")?.reason).toBe("unconfirmed, re-checking: not logged in: OAuth session expired");
    expect(offerHealthCheck(d, cfg, "laptop", false, T0 + H + 1000)).toBeUndefined();
    expect(offerHealthCheck(d, cfg, "laptop", false, T0 + H + HEALTH_RECHECK_DELAY_MS)?.trigger).toBe("recheck");
    const t3 = recordHealth(d, cfg, "laptop", report([check("claude", "down", "not logged in: OAuth session expired"), check("codex", "ok")], { trigger: "recheck" }), T0 + H + HEALTH_RECHECK_DELAY_MS + 5000, "dev");
    expect(t3).toEqual([{ target: "laptop:claude", from: "degraded", to: "down" }]);
    const t4 = recordHealth(d, cfg, "laptop", report([check("claude", "down", "not logged in: OAuth session expired"), check("codex", "ok")]), T0 + 3 * H, "dev");
    expect(t4).toEqual([]);
    const claude = listHealth(d, cfg).find((t) => t.target === "laptop:claude")!;
    expect(claude).toMatchObject({ state: "down", checked_at: T0 + 3 * H, reason: "not logged in: OAuth session expired" });
    // History keeps what the node actually saw.
    expect((d.query("SELECT state FROM health_checks WHERE target = 'laptop:claude' ORDER BY id").all() as { state: string }[]).map((r) => r.state)).toEqual(["ok", "down", "down", "down"]);
  });

  test("a down that recovers on re-check never pages", async () => {
    const d = db();
    const cfg = config();
    recordHealth(d, cfg, "laptop", report([check("claude", "down", "canary timed out after 90s")], { trigger: "start" }), T0, "dev");
    recordHealth(d, cfg, "laptop", report([check("claude", "ok")], { trigger: "recheck" }), T0 + HEALTH_RECHECK_DELAY_MS, "dev");
    const sent: string[] = [];
    await flushHealthNotices(d, cfg, async (t) => void sent.push(t), undefined, T0 + H);
    expect(sent).toEqual([]);
  });

  test("the node row: low disk is degraded; a build other than the server's is only shown", () => {
    expect(assessNode("laptop", { agent_version: "1.2 (abc)", disk_free_gib: 50 }, 5, "1.2 (abc)").state).toBe("ok");
    expect(assessNode("laptop", { agent_version: "1.2 (abc)", disk_free_gib: 2.5 }, 5, "1.2 (abc)")).toMatchObject({ state: "degraded", reason: "disk: 2.5 GiB free (under 5)" });
    const mismatch = assessNode("laptop", { agent_version: "1.1 (old)", disk_free_gib: 50 }, 5, "1.2 (abc)");
    expect(mismatch).toMatchObject({ state: "ok", reason: null });
    expect(mismatch.detail.note).toBe("agent 1.1 (old), server 1.2 (abc)");
    expect(assessNode("laptop", { agent_version: "1.1 (old)", disk_free_gib: 50 }, 5, "dev (dev)").detail.note).toBeUndefined();
  });

  test("bad input is clamped: unknown state counts as a failure, junk harness names are dropped", () => {
    const d = db();
    const cfg = config();
    recordHealth(d, cfg, "laptop", { trigger: "nope", checks: [{ harness: "claude", state: "weird" }, { harness: "../x", state: "ok" }, null] }, T0, "dev");
    const rows = listHealth(d, cfg);
    expect(rows.find((r) => r.target === "laptop:claude")).toMatchObject({ state: "degraded", reason: "unconfirmed, re-checking: no reason given", trigger: "schedule" });
    expect(rows.some((r) => r.target.includes(".."))).toBe(false);
  });

  test("rows and history for targets no longer in hub.yaml are pruned", () => {
    const d = db();
    recordHealth(d, config(), "laptop", report([check("claude", "ok"), check("codex", "ok")]), T0, "dev");
    const fewer = config({ targets: { "laptop:claude": target() } });
    recordHealth(d, fewer, "laptop", report([check("claude", "ok")]), T0 + H, "dev");
    expect((d.query("SELECT target FROM health_targets ORDER BY target").all() as { target: string }[]).map((r) => r.target)).toEqual(["laptop", "laptop:claude"]);
    expect((d.query("SELECT COUNT(*) AS n FROM health_checks WHERE target = 'laptop:codex'").get() as { n: number }).n).toBe(0);
  });
});

describe("health: owner notices", () => {
  test("ok→down and down→ok are each sent once; repeats and degraded don't notify", async () => {
    const d = db();
    const cfg = config();
    const sent: string[] = [];
    const send = async (t: string) => void sent.push(t);
    recordHealth(d, cfg, "laptop", report([check("claude", "ok")]), T0, "dev");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0)).toBe(0);
    recordHealth(d, cfg, "laptop", report([check("claude", "down", "x")]), T0 + H, "dev");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0 + H)).toBe(0);
    recordHealth(d, cfg, "laptop", report([check("claude", "down", "not logged in: OAuth session expired")], { trigger: "recheck" }), T0 + H + HEALTH_RECHECK_DELAY_MS, "dev");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0 + 2 * H)).toBe(1);
    expect(sent[0]).toContain("laptop:claude is down: not logged in: OAuth session expired");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0 + 2 * H)).toBe(0);
    recordHealth(d, cfg, "laptop", report([check("claude", "down", "y")]), T0 + 3 * H, "dev");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0 + 3 * H)).toBe(0);
    recordHealth(d, cfg, "laptop", report([check("claude", "ok")]), T0 + 4 * H, "dev");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0 + 4 * H)).toBe(1);
    expect(sent[1]).toContain("laptop:claude is back (ok)");
    recordHealth(d, cfg, "laptop", report([check("claude", "degraded", "rate limited: 429")]), T0 + 5 * H, "dev");
    expect(await flushHealthNotices(d, cfg, send, undefined, T0 + 5 * H)).toBe(0);
    expect(sent).toHaveLength(2);
    expect(listHealth(d, cfg).find((t) => t.target === "laptop:claude")?.notice?.state).toBe("sent");
  });

  test("a failed send backs off (30 s, doubling) and shows as unsent in hub health", async () => {
    const d = db();
    const cfg = config();
    downTwice(d, cfg, T0);
    let fail = true;
    const sent: string[] = [];
    const send = async (t: string) => {
      if (fail) throw new Error("sendMessage: timed out");
      sent.push(t);
    };
    const logs: string[] = [];
    const t = T0 + H;
    expect(await flushHealthNotices(d, cfg, send, (m) => logs.push(m), t)).toBe(0);
    expect(logs[0]).toContain("not sent");
    expect(pendingHealthNotices(d, cfg, t + 10_000)).toHaveLength(0);
    expect(pendingHealthNotices(d, cfg, t + 30_000)).toHaveLength(1);
    expect(await flushHealthNotices(d, cfg, send, undefined, t + 30_000)).toBe(0);
    expect(pendingHealthNotices(d, cfg, t + 30_000 + 59_000)).toHaveLength(0);
    const claude = listHealth(d, cfg).find((x) => x.target === "laptop:claude")!;
    expect(claude.notice).toMatchObject({ state: "retrying", failures: 2, error: "sendMessage: timed out" });
    const table = formatHealthTable({ now: t + 60_000, enabled: true, interval_hours: 6, targets: listHealth(d, cfg), nodes: [] }).join("\n");
    expect(table).toContain("unsent, 2 failed: sendMessage: timed out");
    fail = false;
    expect(await flushHealthNotices(d, cfg, send, undefined, t + 30_000 + 60_000)).toBe(1);
    expect(listHealth(d, cfg).find((x) => x.target === "laptop:claude")?.notice).toMatchObject({ state: "sent", failures: 0 });
  });

  test("with no owner channel or notify: false, changes are marked suppressed (no replay later)", async () => {
    const d = db();
    const cfg = config({ health: { notify: false } });
    downTwice(d, cfg, T0);
    const sent: string[] = [];
    expect(await flushHealthNotices(d, cfg, async (t) => void sent.push(t), undefined, T0 + H)).toBe(0);
    expect(listHealth(d, cfg).find((t) => t.target === "laptop:claude")?.notice?.state).toBe("suppressed");
    expect(await flushHealthNotices(d, config(), null, undefined, T0 + H)).toBe(0);
    expect(await flushHealthNotices(d, config(), async (t) => void sent.push(t), undefined, T0 + H)).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe("health: hub status line", () => {
  const now = T0 + 3 * H;
  test("counts, worst first, with reason and age", () => {
    const s = { ok: 9, degraded: 0, down: 1, problems: [{ target: "laptop:claude", state: "down" as const, reason: "OAuth expired", since_at: T0 }] };
    expect(formatHealthLine(s, now)).toBe("health: 9 ok, 1 down (laptop:claude: OAuth expired, 3h ago)");
  });
  test("all ok, nothing yet, old server", () => {
    expect(formatHealthLine({ ok: 4, degraded: 0, down: 0, problems: [] }, now)).toBe("health: 4 ok");
    expect(formatHealthLine({ ok: 0, degraded: 0, down: 0, problems: [] }, now)).toBe("health: no checks yet (hub health run)");
    expect(formatHealthLine(undefined, now)).toBe("health: unknown (server predates hub health)");
  });
  test("more than two problems are summed up; summarize puts down before degraded", () => {
    const t = (target: string, state: "ok" | "degraded" | "down", reason: string | null, since_at: number) => ({
      target,
      node: target.split(":")[0]!,
      kind: (target.includes(":") ? "harness" : "node") as "harness" | "node",
      state,
      reason,
      checked_at: now,
      since_at,
      trigger: "schedule" as const,
      detail: {},
    });
    const s = summarizeHealth([t("a", "degraded", "disk: 1.0 GiB free (under 5)", T0), t("a:codex", "down", "CLI not found", now - 60_000), t("b:claude", "down", "canary timed out after 90s", T0 + H), t("b", "ok", null, T0)]);
    expect(s.problems.map((p) => p.target)).toEqual(["b:claude", "a:codex", "a"]);
    expect(formatHealthLine(s, now)).toBe("health: 1 ok, 1 degraded, 2 down (b:claude: canary timed out after 90s, 2h ago; a:codex: CLI not found, 1m ago; +1 more)");
  });
});

describe("health: canaries stay out of runs, reports and ingest", () => {
  test("recording checks adds nothing to runs or hub report", () => {
    const d = db();
    recordHealth(d, config(), "laptop", report([check("claude", "down", "x"), check("codex", "ok")]), T0, "dev");
    expect((d.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(0);
    const r = buildReport(d, { since: T0 - H, until: T0 + H, includeTests: true, now: T0 + H });
    expect(r.runs.total).toBe(0);
    expect(r.runs.by_target).toEqual([]);
  });

  test("ingest drops sessions that ran in the health folder (backstop), and keeps the rest", () => {
    const dir = "/home/u/.local/share/hub";
    const result = {
      sessions: [
        { native_id: "canary", kind: "main" as const, cwd: `${dir}/health` },
        { native_id: "work", kind: "main" as const, cwd: "/home/u/code/x" },
        { native_id: "win", kind: "main" as const, cwd: "C:\\Users\\u\\hub\\health\\" },
      ],
      events: [
        { session_native_id: "canary", seq: 1, ts: 1, role: "user" as const, text: "Reply with exactly: ok", orig_len: 22, raw_pos: 1 },
        { session_native_id: "work", seq: 1, ts: 1, role: "user" as const, text: "hi", orig_len: 2, raw_pos: 1 },
      ],
      warnings: [],
    };
    const kept = dropSessionsIn(result as never, dir) as typeof result;
    expect(kept.sessions.map((s) => s.native_id)).toEqual(["work", "win"]);
    expect(kept.events.map((e) => e.session_native_id)).toEqual(["work"]);
    const winKept = dropSessionsIn(result as never, "c:/users/u/hub") as typeof result;
    expect(winKept.sessions.map((s) => s.native_id)).toEqual(["canary", "work"]);
    expect(dropSessionsIn(result as never, undefined)).toBe(result as never);
  });
});

describe("health: node checks", () => {
  function fakeExec(byCmd: Record<string, Partial<ExecResult>>): { exec: HealthExec; calls: string[][] } {
    const calls: string[][] = [];
    const exec: HealthExec = async (argv, opts) => {
      calls.push(argv);
      const key = argv.includes("--version") ? `${argv[0]} --version` : argv[1] === "auth" ? `${argv[0]} auth` : `${argv[0]} canary`;
      if (key.endsWith("canary")) expect(opts.stdin).toBe("Reply with exactly: ok");
      return { status: 0, stdout: "", stderr: "", timedOut: false, ...byCmd[key] };
    };
    return { exec, calls };
  }
  const findBin = (h: string) => (h === "antigravity" ? { searched: ["PATH"] } : { bin: `/bin/${h}`, searched: ["PATH"] });
  const work = () => mkdtempSync(join(tmpdir(), "hub-health-"));

  test("canary argv is pinned: no tools, MCP, user settings, slash commands, deferred tools or saved session", () => {
    expect(canaryArgv("claude", "/bin/claude", "/w")).toEqual([
      "/bin/claude",
      "-p",
      "--output-format",
      "text",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--disable-slash-commands",
      "--disallowedTools",
      "ScheduleWakeup,Monitor,Workflow",
      "--permission-mode",
      "manual",
      "--permission-prompts",
      "none",
    ]);
    expect(canaryArgv("codex", "/bin/codex", "/w")).toEqual([
      "/bin/codex",
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--ignore-rules",
      "-C",
      "/w",
      "-s",
      "read-only",
      "-c",
      'approval_policy="never"',
      "-",
    ]);
    expect(canaryArgv("openclaw", "/bin/openclaw", "/w")).toBeUndefined();
  });

  test("judgeCanary: ok, OAuth expired, timeout, rate limit, failed exit, wrong answer", () => {
    const r = (x: Partial<ExecResult>): ExecResult => ({ status: 0, stdout: "", stderr: "", timedOut: false, ...x });
    expect(judgeCanary(r({ stdout: "ok\n" }), 90).state).toBe("ok");
    expect(judgeCanary(r({ status: 1, stdout: "API Error: OAuth session expired. Please run /login" }), 90)).toMatchObject({ state: "down", auth: "failed", reason: "not logged in: API Error: OAuth session expired. Please run /login" });
    expect(judgeCanary(r({ status: null, timedOut: true }), 90)).toMatchObject({ state: "down", canary: "timed_out", reason: "canary timed out after 90s" });
    expect(judgeCanary(r({ status: 1, stderr: "You've hit your usage limit" }), 90).state).toBe("degraded");
    expect(judgeCanary(r({ status: 2, stderr: "boom\nmore" }), 90).reason).toBe("canary failed (exit 2): boom");
    expect(judgeCanary(r({ stdout: "Sure! Here you go" }), 90)).toMatchObject({ state: "degraded", reason: "canary replied: Sure! Here you go" });
  });

  test("judgeCanary: a clean ok is ok even when stderr mentions authentication or OAuth", () => {
    const res = judgeCanary({ status: 0, stdout: "ok", stderr: "warning: OAuth token refreshed; authentication cache updated", timedOut: false }, 90);
    expect(res).toEqual({ state: "ok", reason: null, auth: "ok", canary: "ok" });
  });

  test("openclaw lookup tries .cmd and .exe on Windows", () => {
    const has = (set: string[]) => (p: string) => set.includes(p);
    expect(findOpenclaw({ node_bin: "C:/node/node.exe" }, true, has(["C:/node/openclaw.cmd"])).bin).toBe("C:/node/openclaw.cmd");
    expect(findOpenclaw({ node_bin: "C:/node/node.exe" }, true, has(["C:/node/openclaw.exe"])).bin).toBe("C:/node/openclaw.exe");
    expect(findOpenclaw({ notify: { bin: "C:/oc/openclaw" } }, true, has(["C:/oc/openclaw.cmd"])).bin).toBe("C:/oc/openclaw.cmd");
    expect(findOpenclaw({}, true, has([]), (n) => (n === "openclaw.cmd" ? "C:/npm/openclaw.cmd" : null)).bin).toBe("C:/npm/openclaw.cmd");
    expect(findOpenclaw({ node_bin: "/opt/node/bin/node" }, false, has(["/opt/node/bin/openclaw"])).bin).toBe("/opt/node/bin/openclaw");
    const miss = findOpenclaw({ node_bin: "C:/node/node.exe" }, true, has([]), () => null);
    expect(miss.bin).toBeUndefined();
    expect(miss.searched).toEqual(["C:/node/openclaw.cmd", "C:/node/openclaw.exe", "C:/node/openclaw", "PATH"]);
  });

  test("checkHarness: missing CLI is down; version failure is down; canary off checks only the version and when the login ends", async () => {
    const dir = work();
    const missing = await checkHarness("antigravity", {}, { canary: true, canary_timeout_seconds: 5 }, { pathPrepend: [], workDir: dir }, { findBin, exec: fakeExec({}).exec });
    expect(missing).toMatchObject({ state: "down", reason: "CLI not found (looked in PATH)" });
    const badVersion = await checkHarness("codex", {}, { canary: true, canary_timeout_seconds: 5 }, { pathPrepend: [], workDir: dir }, { findBin, exec: fakeExec({ "/bin/codex --version": { status: 127, stderr: "not found" } }).exec });
    expect(badVersion.reason).toBe("/bin/codex --version failed (exit 127: not found)");
    const f = fakeExec({ "/bin/claude --version": { stdout: "2.1.400 (Claude Code)\n" } });
    const versionOnly = await checkHarness("claude", {}, { canary: false, canary_timeout_seconds: 5 }, { pathPrepend: [], workDir: dir }, { findBin, exec: f.exec });
    expect(versionOnly).toMatchObject({ state: "ok", version: "2.1.400 (Claude Code)", canary: "skipped" });
    expect(f.calls).toEqual([["/bin/claude", "--version"], ["/bin/claude", "auth", "status"]]);
  });

  test("runHealthCheck: one canary per claude/codex harness, none for openclaw, disk reported", async () => {
    const dir = work();
    const f = fakeExec({
      "/bin/claude --version": { stdout: "2.1.400" },
      "/bin/claude canary": { status: 1, stdout: "OAuth session expired" },
      "/bin/codex --version": { stdout: "codex-cli 0.160.0" },
      "/bin/codex canary": { stdout: "ok" },
      "/bin/openclaw --version": { stdout: "2026.9.3" },
    });
    const r = await runHealthCheck(
      { trigger: "start", harnesses: ["claude", "codex", "openclaw", "antigravity"], canary: true, canary_timeout_seconds: 5 },
      { dataDir: dir, agentVersion: "dev (dev)", harnesses: { claude: {}, codex: {}, openclaw: {} }, pathPrepend: [] },
      { exec: f.exec, findBin, diskFree: () => 42.5 },
    );
    expect(r.disk_free_gib).toBe(42.5);
    expect(r.checks.map((c) => [c.harness, c.state])).toEqual([["claude", "down"], ["codex", "ok"], ["openclaw", "ok"], ["antigravity", "down"]]);
    expect(r.checks[3]!.reason).toContain("not in this node's harnesses");
    const canaries = f.calls.filter((c) => !c.includes("--version") && c[1] !== "auth");
    expect(canaries.map((c) => c[0])).toEqual(["/bin/claude", "/bin/codex"]);
    expect(canaries[0]).toContain("--no-session-persistence");
    expect(canaries[1]).toContain("--ephemeral");
  });
});

describe("health: over HTTP and from the agent", () => {
  async function setup(cfg: HubConfig, build = "1.0 (abc)") {
    const dir = mkdtempSync(join(tmpdir(), "hub-health-http-"));
    mkdirSync(join(dir, "dist"), { recursive: true });
    const d = openDb(join(dir, "hub.sqlite"));
    migrate(d, MIGRATIONS);
    const server = createServer({ db: d, config: cfg, configVersion: "v1", distDir: join(dir, "dist"), port: 0, build });
    const base = `http://127.0.0.1:${server.port}`;
    const token = async (node: string, scopes: string[]) => {
      const { code } = createEnrollCode(d, node, scopes as never, 10);
      const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "1.0 (abc)" }) });
      return ((await res.json()) as { token: string }).token;
    };
    return { dir, d, server, base, token };
  }
  const call = async <T>(base: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as T };
  };

  test("heartbeat offers the check; report shows in hub status and hub health; hub health run re-asks", async () => {
    const s = await setup(config());
    try {
      const laptop = await s.token("laptop", ["search", "dispatch", "claim"]);
      const hb = await call<HeartbeatResponse>(s.base, laptop, "POST", "/v1/heartbeat", { agent_version: "1.0 (abc)", os: "linux", hostname: "h", health_start: true });
      expect(hb.json.health).toEqual({ trigger: "start", harnesses: ["claude", "codex"], canary: true, canary_timeout_seconds: 90 });
      const again = await call<HeartbeatResponse>(s.base, laptop, "POST", "/v1/heartbeat", { agent_version: "1.0 (abc)", os: "linux", hostname: "h" });
      expect(again.json.health).toBeUndefined();

      const body = report([check("claude", "down", "not logged in: OAuth session expired"), check("codex", "ok")], { agent_version: "1.0 (abc)" });
      expect((await call(s.base, laptop, "POST", "/v1/health", body)).status).toBe(200);
      expect((await call(s.base, laptop, "POST", "/v1/health", { ...body, trigger: "recheck" })).status).toBe(200);

      const status = await call<StatusResponse>(s.base, laptop, "GET", "/v1/status");
      expect(status.json.health).toMatchObject({ ok: 2, degraded: 0, down: 1 });
      expect(formatHealthLine(status.json.health, status.json.now)).toBe("health: 2 ok, 1 down (laptop:claude: not logged in: OAuth session expired, 0s ago)");

      const health = await call<HealthResponse>(s.base, laptop, "GET", "/v1/health?target=laptop:claude");
      expect(health.json.targets.map((t) => `${t.target}=${t.state}`)).toEqual(["laptop=ok", "laptop:claude=down", "laptop:codex=ok"]);
      expect(health.json.history).toHaveLength(2);
      expect(health.json.nodes.find((n) => n.node === "laptop")).toMatchObject({ online: true });
      const lines = formatHealthTable(health.json).join("\n");
      expect(lines).toContain("laptop:claude");
      expect(lines).toContain("canary failed 1.2s");
      expect(lines).toContain("pending");

      const runIt = await call<{ requested: string[] }>(s.base, laptop, "POST", "/v1/health/run", { node: "laptop" });
      expect(runIt).toEqual({ status: 202, json: { requested: ["laptop"] } });
      expect((await call(s.base, laptop, "POST", "/v1/health/run", { node: "nope" })).status).toBe(404);
      const hb3 = await call<HeartbeatResponse>(s.base, laptop, "POST", "/v1/heartbeat", { agent_version: "1.0 (abc)", os: "linux", hostname: "h" });
      expect(hb3.json.health?.trigger).toBe("manual");

      const searchOnly = await s.token("atticpc", ["search"]);
      expect((await call(s.base, searchOnly, "POST", "/v1/health/run", {})).status).toBe(403);
    } finally {
      s.server.stop(true);
    }
  });

  test("the agent runs the offered check on start and reports it (fake commands, no real CLI)", async () => {
    const s = await setup(config(), "dev (dev)");
    const stop = new AbortController();
    try {
      const laptop = await s.token("laptop", ["search", "claim"]);
      const calls: string[][] = [];
      const exec: HealthExec = async (argv) => {
        calls.push(argv);
        return { status: 0, stdout: argv.includes("--version") ? "9.9.9" : "ok", stderr: "", timedOut: false };
      };
      const agent = runAgent({
        signal: stop.signal,
        serverUrl: s.base,
        token: laptop,
        dataDir: join(s.dir, "agent"),
        intervalMs: 100,
        jobs: false,
        ingestPost: async () => ({ accepted: 0 }) as never,
        health: { exec, diskFree: () => 3, findBin: (h) => ({ bin: `/fake/${h}`, searched: [] }) },
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !s.d.query("SELECT 1 FROM health_targets WHERE target = 'laptop:codex'").get()) await Bun.sleep(50);
      stop.abort();
      expect(await agent).toBe(0);
      const rows = listHealth(s.d, config());
      expect(rows.map((r) => `${r.target}=${r.state}:${r.trigger}`)).toEqual(["laptop=degraded:start", "laptop:claude=ok:start", "laptop:codex=ok:start"]);
      expect(rows[0]!.reason).toBe("disk: 3.0 GiB free (under 5)");
      expect(calls.every((c) => c[0]!.startsWith("/fake/"))).toBe(true);
      expect((s.d.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(0);
    } finally {
      stop.abort();
      s.server.stop(true);
    }
  });
});

describe("health: config", () => {
  test("the health block validates and rejects unknown keys", () => {
    const base = { version: 1, services: { hub: { url: "http://x:1", listen: "1" } }, auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }, nodes: {} };
    expect(hubConfigSchema.safeParse({ ...base, health: { interval_hours: 3, canary: false, canary_timeout_seconds: 60, min_free_gib: 10, notify: false, enabled: true } }).success).toBe(true);
    expect(hubConfigSchema.safeParse({ ...base, health: { every: 3 } }).success).toBe(false);
  });
});
