import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runsRun } from "../src/cli/runs.ts";
import { dismissCmd, droppedCmd, formatDroppedDetail, relaunchCmd } from "../src/cli/dropped.ts";
import { run as statusRun } from "../src/cli/status.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { countDropped, dismissDropped, flushDroppedNotices, getDropped, listDropped, relaunchDropped } from "../src/server/dropped.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { setQuota } from "../src/server/quota.ts";
import { cancelRun, claimRun, createRun, expireQueued, finishRun, getRun, replyRun, startRun } from "../src/server/runs.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

const T0 = Date.parse("2026-12-21T10:00:00Z");
const H = 3_600_000;
const MIN = 60_000;
/** Past the three days. */
const LATE = T0 + 73 * H;
const BY = { by_person: true };

function config(over: { rules?: Record<string, unknown>; targets?: Record<string, unknown> } = {}): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {}, codex: {}, antigravity: {}, openclaw: { notify: { telegram_group: "-100200300" } } } },
      desktop: { os: "linux", harnesses: { claude: {}, codex: {} } },
      laptop: { os: "linux", harnesses: { claude: {}, codex: {} } },
    },
    targets: {
      "atticpc:claude": { max_profile: "edit" },
      "desktop:claude": { max_profile: "edit", tiers: { top: ["opus"], worker: ["sonnet"] } },
      "laptop:claude": { max_profile: "edit", timeout_minutes: 30, max_timeout_minutes: 120, tiers: { top: ["opus"], worker: ["sonnet"] } },
      "laptop:codex": { max_profile: "edit" },
      "atticpc:openclaw": { max_profile: "edit" },
      ...over.targets,
    },
    rules: { dispatch_matrix: { atticpc: ["*"], desktop: ["laptop:*", "desktop:*"], laptop: ["laptop:*"] }, ...over.rules },
  });
}

function setup(c = config()) {
  const db = openDb(":memory:");
  migrate(db, MIGRATIONS);
  for (const [name, seen] of [["atticpc", LATE], ["desktop", LATE], ["laptop", T0 - H]] as const) {
    db.query("INSERT INTO nodes (name, os, last_seen_at, scopes) VALUES (?, 'linux', ?, 'search,dispatch,claim')").run(name, seen);
  }
  const sent: string[] = [];
  const send = async (t: string) => void sent.push(t);
  const drop = (body: Record<string, unknown>, at = T0, by = "atticpc") => {
    const id = createRun(db, c, by, { to: "laptop:claude", ...body }, at).id;
    expect(expireQueued(db, c, at + 73 * H)).toContain(id);
    return id;
  };
  const runs = () => (db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  const flush = (now: number, s: ((t: string) => Promise<void>) | null = send) => flushDroppedNotices(db, c, s, () => {}, now);
  return { db, c, sent, send, drop, runs, flush };
}

describe("a job that waited too long", () => {
  test("waits three days, then is kept with why; a check isn't, and nothing starts by itself", () => {
    const { db, c, runs } = setup();
    const id = createRun(db, c, "atticpc", { to: "laptop:claude", prompt: "tidy the notes" }, T0).id;
    const check = createRun(db, c, "atticpc", { to: "laptop:claude", prompt: "x", check: true, profile: "read" }, T0).id;
    expect(expireQueued(db, c, T0 + 72 * H)).toEqual([]);
    expect(expireQueued(db, c, LATE).sort()).toEqual([id, check].sort());
    expect(listDropped(db, c, true, LATE)).toEqual([
      {
        id, title: "tidy the notes", target: "laptop:claude", requester: "atticpc", created_at: T0, dropped_at: LATE,
        reason: "laptop is offline, last seen 3 days before", notified_at: null, resolution: null, resolved_at: null, resolved_by: null,
        relaunch_id: null, sent_again: null, thread_went_on: null,
      },
    ]);
    expect(getRun(db, c, id, LATE)!.error).toBe("not started within 3 days of being sent (laptop is offline, last seen 3 days before), so it was dropped; it is kept for the owner to start again or dismiss: hub runs dropped");
    // The laptop comes back: it gets nothing.
    db.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'laptop'").run(LATE + H);
    expect(claimRun(db, c, "laptop", LATE + H)).toBeNull();
    expect(runs()).toBe(2);
  });

  test("the reason says what the server knows: never seen, back but late, or taken and never started", () => {
    const { db, c } = setup();
    const a = createRun(db, c, "atticpc", { to: "laptop:claude", prompt: "a" }, T0).id;
    db.query("UPDATE nodes SET last_seen_at = NULL WHERE name = 'laptop'").run();
    expireQueued(db, c, LATE);
    const b = createRun(db, c, "atticpc", { to: "laptop:claude", prompt: "b" }, T0).id;
    db.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'laptop'").run(LATE);
    expireQueued(db, c, LATE);
    const t = createRun(db, c, "atticpc", { to: "laptop:claude", prompt: "t" }, T0).id;
    claimRun(db, c, "laptop", T0 + H);
    expireQueued(db, c, LATE);
    const why = Object.fromEntries(listDropped(db, c, true, LATE).map((d) => [d.id, d.reason]));
    expect(why).toEqual({
      [a]: "laptop is offline, and was never seen",
      [b]: "laptop is online now, but was away or busy for too long",
      [t]: "laptop took it but never started it",
    });
  });

  test("one Telegram message for those dropped together, once, and none for the settled ones", async () => {
    const s = setup();
    const ids = ["one", "two", "three"].map((p, i) => createRun(s.db, s.c, "atticpc", { to: "laptop:claude", prompt: p, title: `job ${p}` }, T0 + i).id);
    expireQueued(s.db, s.c, LATE);
    dismissDropped(s.db, s.c, "atticpc", ids[2]!, BY, LATE);
    expect(await s.flush(LATE + MIN)).toBe(0);
    expect(await s.flush(LATE + 2 * MIN)).toBe(2);
    expect(await s.flush(LATE + 5 * H)).toBe(0);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toStartWith("hub: 2 jobs waited too long and were dropped. They are kept, and nothing starts again by itself.\n");
    for (const id of ids.slice(0, 2)) expect(s.sent[0]).toContain(`- ${id} "job `);
    expect(s.sent[0]).toContain("for laptop:claude, from atticpc: laptop is offline, last seen 3 days before");
    expect(s.sent[0]).not.toContain(ids[2]!);
    expect(s.sent[0]).toEndWith("Start again: hub runs relaunch <id>\nNot needed: hub runs dismiss <id>\nAll of them: hub runs dropped");
  });

  test("a machine that stays away causes a message an hour at most, and a long list is cut", async () => {
    const s = setup();
    const first = s.drop({ prompt: "first" });
    await s.flush(LATE + 2 * MIN);
    expect(s.sent[0]).toContain(`Start again: hub runs relaunch ${first}`);
    for (let i = 0; i < 12; i++) createRun(s.db, s.c, "atticpc", { to: "laptop:claude", prompt: `job ${i}` }, T0 + i * MIN);
    for (let i = 0; i < 12; i++) expireQueued(s.db, s.c, T0 + 72 * H + i * MIN + 1);
    expireQueued(s.db, s.c, LATE);
    expect(await s.flush(LATE + 30 * MIN)).toBe(0);
    expect(await s.flush(LATE + 62 * MIN)).toBe(12);
    expect(s.sent[1]).toContain("- and 2 more");
    expect(s.sent[1]!.length).toBeLessThan(4000);
  });

  test("a failed send is tried again later; with no channel nothing is lost or marked as told", async () => {
    const s = setup();
    s.drop({ prompt: "a" });
    expect(await s.flush(LATE + 2 * MIN, null)).toBe(0);
    let tries = 0;
    const fails = async () => { tries++; throw new Error("Telegram is down"); };
    await s.flush(LATE + 2 * MIN, fails);
    await s.flush(LATE + 2 * MIN + 10_000, fails);
    expect(tries).toBe(1);
    expect(await s.flush(LATE + 3 * MIN)).toBe(1);
    expect(listDropped(s.db, s.c, false, LATE)[0]!.notified_at).toBe(LATE + 3 * MIN);
  });

  test("a title Telegram won't take holds nothing up, and a message that went out is never sent twice", async () => {
    const s = setup();
    s.drop({ prompt: "x", title: `${"a".repeat(78)}🚀 and more text` });
    await s.flush(LATE + 2 * MIN);
    expect(s.sent[0]!.isWellFormed()).toBe(true);
    expect(s.sent[0]).toContain("🚀…");
    s.drop({ prompt: "y", title: "refused" }, T0 + 10 * H);
    const refuses = async (t: string) => { if (t.includes("refused")) throw new Error("400"); s.sent.push(t); };
    let at = LATE + 11 * H;
    for (let i = 0; i < 5; i++, at += H) await s.flush(at, refuses);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toMatch(/- r\w{6} for laptop:claude, from atticpc/);

    // Sent, but the database is busy when it's written down.
    s.drop({ prompt: "z" }, T0 + 40 * H);
    s.db.exec("CREATE TRIGGER busy BEFORE UPDATE OF notified_at ON dropped_runs BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    await expect(s.flush(LATE + 42 * H)).rejects.toThrow("locked");
    await expect(s.flush(LATE + 44 * H)).rejects.toThrow("locked");
    s.db.exec("DROP TRIGGER busy");
    expect(await s.flush(LATE + 46 * H)).toBe(0);
    expect(s.sent).toHaveLength(3);
    expect(listDropped(s.db, s.c, false, LATE)[0]!.notified_at).toBe(LATE + 42 * H);
  });

  test("a secret that a long title cuts in two doesn't either, in a new job or one from before", async () => {
    const s = setup();
    const token = `hub_${"aB3-".repeat(11)}`;
    const id = s.drop({ prompt: `${"x".repeat(50)} ${token} and more` });
    expect(getRun(s.db, s.c, id, LATE)!.title).toBe(`${"x".repeat(50)} [REDACTED:hub_token] and more`);
    s.db.query("UPDATE runs SET title = ? WHERE id = ?").run(`${"x".repeat(50)}${token.slice(0, 28)}…`, id);
    await s.flush(LATE + 2 * MIN);
    expect(listDropped(s.db, s.c, false, LATE)[0]!.title).toEndWith("[REDACTED]…");
    expect(s.sent[0]).toContain("[REDACTED]…");
    expect(s.sent[0]).not.toContain("aB3-");
  });

  test("a secret in a title doesn't go to Telegram", async () => {
    const s = setup();
    const key = `sk-ant-api03-${"a1B2".repeat(20)}`;
    const login = `hub_${"aB3-".repeat(11)}`;
    s.drop({ prompt: "x", title: `use ${key}` });
    s.drop({ prompt: "y", title: `use${login}` });
    await s.flush(LATE + 2 * MIN);
    expect(s.sent[0]).not.toContain(key);
    expect(s.sent[0]).not.toContain(login);
  });
});

describe("starting one again", () => {
  test("keeps the whole request, links both, and starts only one however often it's asked", () => {
    const s = setup();
    const body = {
      prompt: "fix the build\nand test it", title: "build", model: "haiku", effort: "high", profile: "edit", timeout_minutes: 90, tags: ["fleet"],
      path: "/home/u/app", base: "main", read_paths: ["/home/u/lib"], mode: "ask", publish: true, allow_commands: ["bun test"],
      allow_hosts: ["example.com"], notify: "openclaw:7", no_fallback: true, authorize_paths: true,
    };
    const id = s.drop(body);
    const run = relaunchDropped(s.db, s.c, "atticpc", id, BY, LATE + H);
    const before = getRun(s.db, s.c, id, LATE)!;
    for (const k of ["prompt", "title", "model", "effort", "profile", "timeout_seconds", "tags", "access", "notify", "requester", "target_node", "harness"] as const) {
      expect([k, run[k]]).toEqual([k, before[k]] as never);
    }
    expect(run).toMatchObject({ state: "queued", relaunch_of: id, created_at: LATE + H, model: "haiku", timeout_seconds: 5400 });
    expect(run.route_note).toStartWith(`${id} again, which was dropped 60 min before`);
    expect(s.db.query("SELECT by_person, no_fallback FROM runs WHERE id = ?").get(run.id)).toEqual({ by_person: 1, no_fallback: 1 });
    expect(relaunchDropped(s.db, s.c, "desktop", id, BY, LATE + 2 * H)).toMatchObject({ id: run.id, joined: true });
    expect(s.runs()).toBe(2);
    expect(countDropped(s.db)).toBe(0);
    expect(listDropped(s.db, s.c, true, LATE + 2 * H)[0]).toMatchObject({ resolution: "relaunched", relaunch_id: run.id, resolved_by: "atticpc", sent_again: null });
    // It waits three days of its own, and is kept again if it is dropped again.
    expect(expireQueued(s.db, s.c, LATE + 70 * H)).toEqual([]);
    expect(expireQueued(s.db, s.c, LATE + 74 * H)).toEqual([run.id]);
    expect(countDropped(s.db)).toBe(1);
  });

  test("keeps the tier the job had, and its plain defaults", () => {
    const s = setup();
    const worker = relaunchDropped(s.db, s.c, "atticpc", s.drop({ prompt: "a", tier: "worker" }), BY, LATE);
    expect(worker).toMatchObject({ tier: "worker", model: "sonnet" });
    const plain = s.drop({ prompt: "b" });
    const again = relaunchDropped(s.db, s.c, "atticpc", plain, BY, LATE);
    expect(again).toMatchObject({ tier: "top", model: "opus", profile: "edit", access: getRun(s.db, s.c, plain, LATE)!.access });
  });

  test("the tier survives a move by quota and a target without tiers; an allowlist doesn't widen", () => {
    const s = setup(config({ targets: { "laptop:claude": { max_profile: "edit", tiers: { top: ["opus"], worker: ["sonnet"] }, fallback: ["atticpc:codex:gpt-6"] }, "atticpc:codex": { max_profile: "edit" } } }));
    setQuota(s.db, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    s.db.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'atticpc'").run(T0);
    const moved = s.drop({ prompt: "a", tier: "worker" });
    expect(getRun(s.db, s.c, moved, LATE)).toMatchObject({ target_node: "atticpc", harness: "codex", model: "gpt-6", tier: null });
    expect(relaunchDropped(s.db, s.c, "atticpc", moved, { ...BY, to: "laptop:claude" }, LATE)).toMatchObject({ tier: "worker", model: "sonnet" });
    // So does the time it was given, where the other target allows less.
    s.c.targets!["atticpc:codex"]!.timeout_minutes = 30;
    s.c.targets!["laptop:claude"]!.max_timeout_minutes = 120;
    const long = s.drop({ prompt: "long", timeout_minutes: 90 });
    expect(getRun(s.db, s.c, long, LATE)).toMatchObject({ harness: "codex", timeout_seconds: 1800 });
    expect(relaunchDropped(s.db, s.c, "atticpc", long, { ...BY, to: "laptop:claude" }, LATE).timeout_seconds).toBe(5400);
    const flat = s.drop({ prompt: "b", to: "laptop:codex", tier: "worker" });
    expect(relaunchDropped(s.db, s.c, "atticpc", flat, { ...BY, to: "laptop:claude" }, LATE)).toMatchObject({ tier: "worker", model: "sonnet" });
    // The fallback's model belongs to that target alone.
    s.db.query("UPDATE runs SET harness = 'claude' WHERE id = ?").run(moved);
    s.db.query("UPDATE dropped_runs SET relaunch_id = NULL, resolution = NULL WHERE run_id = ?").run(moved);
    expect(relaunchDropped(s.db, s.c, "atticpc", moved, { ...BY, to: "laptop:claude" }, LATE)).toMatchObject({ tier: "worker", model: "sonnet" });
    const narrow = s.drop({ prompt: "c", mode: "allowlist", profile: "edit" });
    expect(relaunchDropped(s.db, s.c, "atticpc", narrow, { ...BY, to: "desktop:claude" }, LATE).access!.mode).toBe("allowlist");
    // Where no mode exists, one that was asked for is refused; a default one isn't.
    const asked = s.drop({ prompt: "d", mode: "allowlist", profile: "edit" });
    expect(() => relaunchDropped(s.db, s.c, "atticpc", asked, { ...BY, to: "atticpc:openclaw" }, LATE)).toThrow("mode is for claude and codex");
    expect(relaunchDropped(s.db, s.c, "atticpc", s.drop({ prompt: "e" }), { ...BY, to: "atticpc:openclaw" }, LATE).harness).toBe("openclaw");
  });

  test("back on the target it was sent to it runs as it was sent; a named mode is never dropped", () => {
    const s = setup(config({ targets: { "laptop:claude": { max_profile: "edit", tiers: { top: ["opus"], worker: ["sonnet"] }, fallback: ["atticpc:codex:gpt-6"] }, "atticpc:codex": { max_profile: "edit" }, "atticpc:antigravity": { max_profile: "edit" } } }));
    setQuota(s.db, "claude", { state: "limited", until: T0 + H }, "atticpc", T0);
    s.db.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'atticpc'").run(T0);
    const id = s.drop({ prompt: "a", model: "haiku" });
    expect(getRun(s.db, s.c, id, LATE)).toMatchObject({ target_node: "atticpc", harness: "codex", model: "gpt-6" });
    expect(relaunchDropped(s.db, s.c, "atticpc", id, { ...BY, to: "laptop:claude" }, LATE)).toMatchObject({ target_node: "laptop", model: "haiku" });
    const auto = s.drop({ prompt: "b", mode: "auto", profile: "edit" });
    expect(() => relaunchDropped(s.db, s.c, "atticpc", auto, { ...BY, to: "atticpc:antigravity" }, LATE)).toThrow("Antigravity supports allowlist mode");
    const plain = s.drop({ prompt: "c", profile: "edit" });
    expect(relaunchDropped(s.db, s.c, "atticpc", plain, { ...BY, to: "atticpc:antigravity" }, LATE).route_note).toContain("it runs in allowlist mode there, not auto");
  });

  test("a folder given at one relaunch is the job's own at the next", () => {
    const s = setup();
    const first = s.drop({ prompt: "a", path: "/work/a" });
    const second = relaunchDropped(s.db, s.c, "atticpc", first, { ...BY, path: "/work/b" }, LATE);
    expect(second.access?.path).toBe("/work/b");
    const later = LATE + 73 * H;
    expect(expireQueued(s.db, s.c, later)).toEqual([second.id]);
    expect(relaunchDropped(s.db, s.c, "atticpc", second.id, BY, later).access?.path).toBe("/work/b");
  });

  test("quota moving a job off a target without tiers keeps the tier that was asked for", () => {
    const s = setup(config({ targets: { "laptop:codex": { max_profile: "edit", fallback: ["atticpc:claude"] }, "atticpc:claude": { max_profile: "edit", tiers: { top: ["opus"], worker: ["sonnet"] } } } }));
    s.db.query("UPDATE nodes SET last_seen_at = ? WHERE name = 'atticpc'").run(T0);
    setQuota(s.db, "codex", { state: "limited", until: T0 + H }, "atticpc", T0);
    expect(createRun(s.db, s.c, "atticpc", { to: "laptop:codex", prompt: "a", tier: "worker" }, T0)).toMatchObject({ target_node: "atticpc", harness: "claude", tier: "worker", model: "sonnet" });
  });

  test("on another machine: same work there; a named folder must be given anew, and what was read can't move", () => {
    const s = setup();
    const moved = relaunchDropped(s.db, s.c, "atticpc", s.drop({ prompt: "a", model: "haiku" }), { ...BY, to: "desktop:claude" }, LATE);
    expect(moved).toMatchObject({ target_node: "desktop", harness: "claude", model: "haiku" });
    const other = relaunchDropped(s.db, s.c, "atticpc", s.drop({ prompt: "b", model: "haiku" }), { ...BY, to: "laptop:codex" }, LATE);
    expect(other.harness).toBe("codex");
    expect(other.model).toBeNull();
    expect(other.route_note).toContain("claude's model haiku doesn't exist on codex, so laptop:codex chose its own");
    const folder = s.drop({ prompt: "c", path: "/home/u/app", profile: "edit" });
    expect(() => relaunchDropped(s.db, s.c, "atticpc", folder, { ...BY, to: "desktop:claude" }, LATE)).toThrow("say which one on desktop with --path");
    expect(countDropped(s.db)).toBe(1);
    expect(relaunchDropped(s.db, s.c, "atticpc", folder, { ...BY, to: "desktop:claude", path: "/srv/app" }, LATE).access).toMatchObject({ path: "/srv/app" });
    const reads = s.drop({ prompt: "d", read_paths: ["/home/u/lib"] });
    expect(() => relaunchDropped(s.db, s.c, "atticpc", reads, { ...BY, to: "desktop:claude", path: "/srv" }, LATE)).toThrow("send it as a new job");
  });

  test("a job on a repo starts again from the same base, also on another machine that has the repo", () => {
    const c = hubConfigSchema.parse({ ...config(), repos: { app: { policy: "worktree", paths: { laptop: "/l/app", desktop: "/d/app" } } } });
    const s = setup(c);
    const id = s.drop({ prompt: "review", repo: "app", profile: "read", base: "pr:12" });
    expect(formatDroppedDetail({ ...getRun(s.db, s.c, id, LATE)!, dropped: getDropped(s.db, s.c, id, LATE)! }).join("\n")).toContain("from pr:12");
    expect(relaunchDropped(s.db, s.c, "atticpc", id, { ...BY, to: "desktop:claude" }, LATE)).toMatchObject({ target_node: "desktop", repo: "app", profile: "read", access: { base: "pr:12" } });
  });

  test("goes through the checks of a new job from the machine it is started on; refused, it stays in the list", () => {
    const s = setup();
    const id = s.drop({ prompt: "a", notify: "openclaw:7" });
    expect(() => relaunchDropped(s.db, s.c, "laptop", id, { ...BY, to: "desktop:claude" }, LATE)).toThrow("may not dispatch to desktop:claude");
    expect(() => relaunchDropped(s.db, s.c, "atticpc", id, { ...BY, to: "nowhere:claude" }, LATE)).toThrow("no dispatch target");
    expect(countDropped(s.db)).toBe(1);
    // The desktop may send there, but not wake OpenClaw: the work still starts, and says so.
    const run = relaunchDropped(s.db, s.c, "desktop", id, BY, LATE);
    expect(run).toMatchObject({ requester: "desktop", notify: null });
    expect(run.route_note).toContain("desktop may not notify openclaw:7");
  });

  test("a dropped reply goes on in its own thread, with what it added", () => {
    const s = setup();
    const native = "7b9d6923-7eb9-4ea9-8b31-000000000001";
    const asked = createRun(s.db, s.c, "atticpc", { to: "laptop:claude", prompt: "a", profile: "edit", path: "/home/u/app" }, T0).id;
    claimRun(s.db, s.c, "laptop", T0);
    startRun(s.db, s.c, "laptop", asked, { session_native_id: native }, T0);
    finishRun(s.db, s.c, "laptop", asked, { state: "needs_input", question: "which?", session_native_id: native }, T0);
    const reply = replyRun(s.db, s.c, "atticpc", asked, { prompt: "the first", allow_commands: ["bun test"] }, T0).id;
    expireQueued(s.db, s.c, LATE);
    expect(() => relaunchDropped(s.db, s.c, "atticpc", reply, { ...BY, to: "desktop:claude" }, LATE)).toThrow("can only be started again there");
    const run = relaunchDropped(s.db, s.c, "atticpc", reply, BY, LATE);
    expect(run).toMatchObject({ parent_id: asked, prompt: "the first", title: "re: a", access: { path: "/home/u/app", allow_commands: ["bun test"] } });
    expect(getRun(s.db, s.c, asked, LATE)).toMatchObject({ resolution: "replied", resolved_by: run.id });
    // Dropped again, and answered anew meanwhile: relaunching the old answer says so.
    expireQueued(s.db, s.c, LATE + 73 * H);
    const newer = replyRun(s.db, s.c, "atticpc", asked, { prompt: "the second" }, LATE + 74 * H).id;
    s.db.query("UPDATE runs SET state = 'succeeded' WHERE id = ?").run(newer);
    expect(listDropped(s.db, s.c, false, LATE + 75 * H)[0]).toMatchObject({ id: run.id, thread_went_on: newer });
    expect(relaunchDropped(s.db, s.c, "atticpc", run.id, BY, LATE + 75 * H).route_note).toContain(`its thread went on meanwhile (${newer})`);
  });

  test("only for a person, only for a dropped job, and a dismissed one can still be started", () => {
    const s = setup();
    const id = s.drop({ prompt: "a" });
    for (const body of [undefined, {}, { by_person: false }, { by_person: "true" }]) {
      expect(() => relaunchDropped(s.db, s.c, "atticpc", id, body, LATE)).toThrow("by a person");
      expect(() => dismissDropped(s.db, s.c, "atticpc", id, body, LATE)).toThrow("by a person");
    }
    const live = createRun(s.db, s.c, "atticpc", { to: "laptop:claude", prompt: "live" }, LATE).id;
    expect(() => relaunchDropped(s.db, s.c, "atticpc", live, BY, LATE)).toThrow("wasn't dropped");
    expect(() => dismissDropped(s.db, s.c, "atticpc", "rzzzzzz", BY, LATE)).toThrow("no run rzzzzzz");
    const far = s.drop({ prompt: "b", to: "desktop:claude" });
    expect(() => dismissDropped(s.db, s.c, "laptop", far, BY, LATE)).toThrow("may not dismiss runs on desktop:claude");
    dismissDropped(s.db, s.c, "desktop", far, BY, LATE);
    expect(dismissDropped(s.db, s.c, "atticpc", id, BY, LATE).resolution).toBe("dismissed");
    expect(countDropped(s.db)).toBe(0);
    const run = relaunchDropped(s.db, s.c, "atticpc", id, BY, LATE + H);
    expect(() => dismissDropped(s.db, s.c, "atticpc", id, BY, LATE + H)).toThrow(`already started again as ${run.id}`);
  });

  test("the list says when the same prompt was sent again meanwhile", () => {
    const s = setup();
    const id = s.drop({ prompt: "a" });
    createRun(s.db, s.c, "atticpc", { to: "desktop:claude", prompt: "a", check: true, profile: "read" }, LATE - 2);
    cancelRun(s.db, s.c, createRun(s.db, s.c, "atticpc", { to: "desktop:claude", prompt: "a" }, LATE - 1).id, LATE - 1, "atticpc");
    expect(listDropped(s.db, s.c, false, LATE)[0]!.sent_again).toBeNull();
    const again = createRun(s.db, s.c, "atticpc", { to: "desktop:claude", prompt: "a" }, LATE).id;
    expect(listDropped(s.db, s.c, false, LATE).find((d) => d.id === id)!.sent_again).toBe(again);
  });
});

describe("the commands", () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    for (const f of cleanup.splice(0)) f();
  });

  async function hub() {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS);
    const c = config();
    const server = createServer({ db, config: c, configVersion: "v1", distDir: mkdtempSync(join(tmpdir(), "hub-dropped-dist-")), port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const { code } = createEnrollCode(db, "atticpc", ["search", "dispatch", "claim"], 10);
    const { token } = (await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) })).json()) as { token: string };
    const saved = process.env.HUB_CONFIG_DIR;
    process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-dropped-config-"));
    writeNodeFile({ server_url: base, node: "atticpc", token });
    cleanup.push(() => {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    });
    const id = createRun(db, c, "atticpc", { to: "laptop:claude", prompt: "fix the build\nand test it", path: "/home/u/app" }, Date.now() - 73 * H).id;
    expireQueued(db, c, Date.now());
    const count = () => (db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
    return { db, c, id, count };
  }

  async function output(f: () => Promise<number>) {
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (...a) => void lines.push(a.join(" "));
    console.error = (...a) => void lines.push(a.join(" "));
    try {
      return { code: await f(), text: () => lines.filter((l) => !/^(GET|POST) \//.test(l)).join("\n") };
    } finally {
      [console.log, console.error] = [log, error];
    }
  }

  test("list, look, start again after a yes, and once only", async () => {
    const { db, id, count } = await hub();
    expect((await output(() => statusRun([]))).text()).toContain("DROPPED   1 job waited too long and needs your decision: hub runs dropped");
    expect((await output(() => runsRun([]))).text()).toBe("no active runs\n1 dropped, waiting for your decision: hub runs dropped");
    const list = (await output(() => droppedCmd([]))).text();
    expect(list).toContain(`${id}  laptop:claude  from atticpc  sent 3d ago, dropped 0s ago  fix the build`);
    const show = (await output(() => runsRun(["show", id]))).text();
    for (const part of ["asked for: folder /home/u/app · mode auto · up to", "  prompt:\n    fix the build\n    and test it", `start it again: hub runs relaunch ${id} [--to <node>]    not needed: hub runs dismiss ${id}`]) expect(show).toContain(part);
    // The prompt is kept as it was sent; a login in it isn't printed.
    const login = `hub_${"aB3-".repeat(11)}`;
    db.query("UPDATE runs SET prompt = prompt || ?, access_json = json_set(access_json, '$.allow_commands', json_array(?)) WHERE id = ?").run(` ${login}`, `curl ${login}`, id);
    const hidden = (await output(() => runsRun(["show", id]))).text();
    expect(hidden).toContain("curl [REDACTED:hub_token]");
    expect(hidden).not.toContain(login);
    expect(hidden).toContain("  prompt: (a secret in it is hidden here; started again, the job gets it as it was sent)\n    fix the build\n    and test it [REDACTED:hub_token]\n");

    let asked = "";
    const no = await output(() => relaunchCmd([id], { person: true, confirm: async (q) => ((asked = q), false) }));
    expect([no.code, count()]).toEqual([1, 1]);
    expect(asked).toBe("start it again on laptop:claude? [y/N] ");
    expect(no.text()).toContain("nothing started");
    const yes = await output(() => relaunchCmd([id, "--to", "desktop", "--path", "/srv/app"], { person: true, confirm: async (q) => ((asked = q), true) }));
    expect([yes.code, count()]).toEqual([0, 2]);
    expect(asked).toBe("start it again on desktop:claude in /srv/app? [y/N] ");
    expect(yes.text()).toMatch(new RegExp(`run r\\w{6} queued → desktop:claude \\(opus, effort high, edit\\), ${id} again`));
    const twice = await output(() => relaunchCmd([id], { person: true, confirm: async () => false }));
    expect([twice.code, count()]).toEqual([0, 2]);
    expect(twice.text()).toContain("nothing new was started");
    expect((await output(() => runsRun(["show", id]))).text()).toMatch(/settled: {3}started again as r\w{6} from atticpc/);
    expect((await output(() => droppedCmd([]))).text()).toBe("no dropped jobs waiting for you");
    expect((await output(() => droppedCmd(["--all"]))).text()).toContain("(started again as r");
  });

  test("a node that may send but not search gets no job to read", async () => {
    const { db, id } = await hub();
    const { code } = createEnrollCode(db, "desktop", ["dispatch"], 10);
    const base = JSON.parse(readFileSync(join(process.env.HUB_CONFIG_DIR!, "node.json"), "utf8")).server_url as string;
    const { token } = (await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h" }) })).json()) as { token: string };
    for (const action of ["relaunch", "dismiss"]) {
      const res = await fetch(`${base}/v1/runs/${id}/${action}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(BY) });
      expect([res.status, await res.json()]).toEqual([403, { error: "missing_scope", scope: "search" }] as never);
    }
    expect(countDropped(db)).toBe(1);
  });

  test("an agent is refused before anything is sent; a person can dismiss", async () => {
    const { db, c, id, count } = await hub();
    for (const cmd of [() => relaunchCmd([id, "--yes"], { person: false }), () => dismissCmd([id], { person: false }), () => runsRun(["relaunch", id, "--yes"])]) {
      const r = await output(cmd);
      expect(r.code).toBe(2);
      expect(r.text()).toContain("Ask the owner to run: hub runs");
    }
    expect([count(), countDropped(db)]).toEqual([1, 1]);
    expect((await output(() => dismissCmd([id], { person: true }))).text()).toBe(`${id}: dismissed`);
    expect(countDropped(db)).toBe(0);
    const live = createRun(db, c, "atticpc", { to: "atticpc:claude", prompt: "x" }, Date.now()).id;
    const r = await output(() => relaunchCmd([live, "--yes"], { person: true }));
    expect([r.code, r.text()]).toEqual([1, `run ${live} wasn't dropped for running out of time (it is queued)`]);
  });
});
