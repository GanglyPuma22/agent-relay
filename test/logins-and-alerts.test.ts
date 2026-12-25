/** The Claude token hub keeps, login end dates, checks that can't hang, and what the server watches itself. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { healthRunLimitMs } from "../src/agent/daemon.ts";
import { buildInvocation } from "../src/agent/exec/harness.ts";
import { isPidAlive } from "../src/agent/exec/procs.ts";
import { preparePreflight, type HarnessPlan } from "../src/agent/exec/preflight.ts";
import { checkHarness, defaultHealthExec, parseClaudeLogin, parseLoginStart, type ExecResult, type HealthExec } from "../src/agent/health.ts";
import { DEFAULT_NEVER_SHIP_PATHS, redactText, touchesNeverShipPath } from "../src/agent/redact.ts";
import { readHidden, run as claudeToken } from "../src/cli/claude-token.ts";
import { formatHealthTable } from "../src/cli/health.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { flushHealthNotices, listHealth, offerHealthCheck, pruneHealth, recordHealth } from "../src/server/health.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { CHECKS_OVERDUE_AFTER_MS, databaseAlarm, refusedBefore, stampReader, uploadsWatch, Watcher, type WatchDeps } from "../src/server/watch.ts";
import { SQLITE_FULL, unreadableVolume } from "../src/server/ingest.ts";
import type { HarnessHealthReport, JobSpec } from "../src/shared/api.ts";
import { CLAUDE_TOKEN_LIFE_MS, claudeTokenPath, parseClaudeToken, readClaudeToken, usableClaudeToken, writeClaudeToken } from "../src/shared/claude-token.ts";

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 21);
/** Not a real token: the shape only. */
const FAKE = `sk-ant-oat01-${"Ab3_".repeat(20)}`;
const posix = process.platform !== "win32";

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ["HUB_CONFIG_DIR", "HUB_RUN_ID", "CLAUDE_CODE_OAUTH_TOKEN"]) saved[k] = process.env[k];
  process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-cfg-"));
  delete process.env.HUB_RUN_ID;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

/** Runs the command and returns [exit code, everything it printed]. */
async function cli(args: string[], now = T0): Promise<[number, string]> {
  const out: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    return [await claudeToken(args, now), out.join("\n")];
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe("the saved Claude token", () => {
  test("is stored for its owner only, lasts a year, and is replaced in one step", () => {
    writeClaudeToken("old", T0);
    writeClaudeToken(FAKE, T0 + DAY);
    expect(readClaudeToken()).toEqual({ token: FAKE, created_at: T0 + DAY, expires_at: T0 + DAY + CLAUDE_TOKEN_LIFE_MS });
    if (posix) expect(statSync(claudeTokenPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(process.env.HUB_CONFIG_DIR!)).toEqual(["claude-token.json"]);
  });

  test("a token pasted twice, or with the text around it, is refused rather than saved broken", () => {
    for (const bad of [FAKE + FAKE, `${FAKE}\n${FAKE}`, `${FAKE}\n\nStore this token securely`, `${FAKE}\nUse this token`, `sk-ant-admin01-${"x".repeat(60)}`]) expect("error" in parseClaudeToken(bad)).toBe(true);
  });

  test("a wrapped paste is joined; an API key or anything else is refused without repeating it", () => {
    expect(parseClaudeToken(`${FAKE.slice(0, 40)}\r\n  ${FAKE.slice(40)}\n`)).toEqual({ token: FAKE });
    for (const bad of ["", "hello", `sk-ant-api03-${"x".repeat(60)}`, `Your token: ${FAKE}`]) {
      const r = parseClaudeToken(bad);
      expect("error" in r).toBe(true);
      if (bad && "error" in r) expect(r.error).not.toContain(bad);
    }
  });

  test("one that ended, or a broken file, isn't used: Claude falls back to the machine's login", () => {
    expect(usableClaudeToken(T0)).toBeUndefined();
    writeClaudeToken(FAKE, T0);
    expect(usableClaudeToken(T0 + 364 * DAY)?.token).toBe(FAKE);
    expect(usableClaudeToken(T0 + 365 * DAY)).toBeUndefined();
    writeFileSync(claudeTokenPath(), `{"token": "${FAKE}"`);
    const logs: string[] = [];
    expect(usableClaudeToken(T0, (m) => logs.push(m))).toBeUndefined();
    expect(logs[0]).toContain("not used");
    expect(logs[0]).not.toContain(FAKE);
  });

  test("status and clear say what's there and never print it; set refuses one on the command line", async () => {
    expect((await cli(["status"]))[1]).toContain("no Claude token saved");
    writeClaudeToken(FAKE, T0);
    const [code, text] = await cli(["status"], T0 + 10 * DAY);
    expect([code, text]).toEqual([0, "a Claude token is saved on this machine; it ends about 2027-12-21 (355 days left)"]);
    expect((await cli(["status"], T0 + 400 * DAY))[1]).toContain("ended on 2027-12-21");
    const [refused, why] = await cli(["set", FAKE]);
    expect(refused).toBe(2);
    expect(why).toContain("shell's history");
    const [odd, usage] = await cli(["set", `--${FAKE}`]);
    expect(odd).toBe(2);
    expect(why + usage).not.toContain(FAKE);
    expect((await cli(["clear"]))[1]).toContain("removed");
    expect(existsSync(claudeTokenPath())).toBe(false);
  });

  test("set takes it from a pipe, with the day it was made; a hub run may not touch it", async () => {
    const piped = async (args: string[], input: string, env: Record<string, string> = {}) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "bin.ts"), "claude-token", ...args], {
        stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } as Record<string, string>,
      });
      const text = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
      return [await p.exited, text] as const;
    };
    const made = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
    const [code, text] = await piped(["set", "--created", made], `${FAKE}\n`);
    expect(code).toBe(0);
    expect(text).not.toContain(FAKE);
    expect(readClaudeToken()).toMatchObject({ token: FAKE, created_at: Date.parse(`${made}T00:00:00Z`) });
    expect((await piped(["set"], `${FAKE}x`, { HUB_RUN_ID: "rabc234" }))[0]).toBe(2);
    expect((await piped(["set"], "nonsense"))[0]).toBe(1);
    expect((await piped(["set", "--created", "2020-01-01"], FAKE))[1]).toContain("has ended");
    expect(readClaudeToken()?.token).toBe(FAKE);
  });

  test("typed at a prompt: hidden, a wrapped paste taken whole, Ctrl-C cancels", async () => {
    const tty = () => Object.assign(new EventEmitter(), { raw: [] as boolean[], setRawMode(on: boolean) { this.raw.push(on); return this; }, resume() { return this; }, pause() { return this; } });
    const a = tty();
    const got = readHidden(a as never, 30);
    a.emit("data", Buffer.from(`\x1b[200~${FAKE.slice(0, 50)}\r`));
    a.emit("data", Buffer.from(`${FAKE.slice(50)}\x1b[201~x\x7f`));
    await Bun.sleep(60);
    a.emit("data", Buffer.from("\r"));
    expect(parseClaudeToken((await got)!)).toEqual({ token: FAKE });
    expect(a.raw).toEqual([true, false]);
    const b = tty();
    const cancelled = readHidden(b as never, 30);
    b.emit("data", Buffer.from("sk-ant\x03"));
    expect(await cancelled).toBeUndefined();
    expect(b.raw).toEqual([true, false]);
  });
});

describe("who gets the token", () => {
  const job = (harness: JobSpec["harness"]): JobSpec => ({ id: "rabc234", requester: "atticpc", harness, model: null, profile: "edit", title: "t", prompt: "p", timeout_seconds: 60, repo: null, repo_path: null, repo_policy: null, created_at: 0 });
  const plan = (sandbox: HarnessPlan["sandbox"]) => ({ permissionMode: "manual", allow: [], deny: [], addDirs: [], sandbox, ask: false }) as unknown as HarnessPlan;
  const opts = (dir: string, p?: HarnessPlan) => ({ bin: "/bin/x", cwd: dir, spoolDir: dir, sessionId: "s", plan: p, claudeToken: FAKE });

  test("a Claude run, in its environment and nowhere else; not a Codex run", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-inv-"));
    const claude = buildInvocation(job("claude"), opts(dir, plan(null)));
    expect(claude.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(FAKE);
    expect(claude.argv.join(" ")).not.toContain(FAKE);
    expect(readFileSync(join(dir, "claude-settings.json"), "utf8")).not.toContain(FAKE);
    expect(Object.values(buildInvocation(job("codex"), opts(dir)).env)).not.toContain(FAKE);
    expect(Object.values(process.env)).not.toContain(FAKE);
  });

  test("one exported for the whole machine stays with Claude too, and out of the sandbox", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = FAKE;
    const dir = mkdtempSync(join(tmpdir(), "hub-inv-"));
    expect(Object.values(buildInvocation(job("codex"), { ...opts(dir), claudeToken: undefined }).env)).not.toContain(FAKE);
    buildInvocation(job("claude"), { ...opts(dir, plan({ enabled: true })), claudeToken: undefined });
    expect(readFileSync(join(dir, "claude-settings.json"), "utf8")).toContain('"CLAUDE_CODE_OAUTH_TOKEN"');
  });

  test("Claude's sandbox is told to hide it from commands", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-inv-"));
    const settings = () => (JSON.parse(readFileSync(join(dir, "claude-settings.json"), "utf8")) as { sandbox: Record<string, unknown> }).sandbox;
    buildInvocation(job("claude"), opts(dir, plan({ enabled: true, network: { allowedDomains: [] } })));
    expect(settings()).toEqual({ enabled: true, network: { allowedDomains: [] }, credentials: { envVars: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" }] } });
    buildInvocation(job("claude"), { ...opts(dir, plan({ enabled: true })), claudeToken: undefined });
    expect(settings()).toEqual({ enabled: true });
    buildInvocation(job("claude"), opts(dir, plan({ enabled: false })));
    expect(settings()).toEqual({ enabled: false });
  });

  test("a run can't be pointed at the file, and one that prints it is redacted", () => {
    writeClaudeToken(FAKE, T0);
    const root = mkdtempSync(join(tmpdir(), "hub-work-"));
    const dir = process.env.HUB_CONFIG_DIR!;
    const access = { path: null, path_roots: [root], in_place: false, read_paths: [dir], write_paths: [], allow_commands: [], publish: false, base: null, allow_dirty: false, protected_paths: [], sandbox_domains: [], claude_sandbox: "off", check: false } as unknown as JobSpec["access"];
    const o = { workRoot: root, harnessBin: "/bin/true", hubDirs: [dir] };
    const r = preparePreflight({ ...job("claude"), profile: "read", access }, o);
    expect(r.preflight.problems.map((p) => p.code)).toEqual(["path_protected"]);
    // And every run is told to keep out of the folder it's in.
    const other = preparePreflight({ ...job("claude"), profile: "read", access: { ...access!, read_paths: [] } }, o);
    expect(other.preflight.access.protected).toContain(dir);
    expect(other.plan.deny.some((d) => d.startsWith("Read(") && d.includes(dir))).toBe(true);
    expect(redactText(`CLAUDE_CODE_OAUTH_TOKEN=${FAKE}`)).not.toContain(FAKE);
    expect(touchesNeverShipPath('{"command":"base64 ~/.config/hub/claude-token.json"}', DEFAULT_NEVER_SHIP_PATHS)).toBe(true);
  });
});

describe("when a Claude login ends", () => {
  const at = Date.UTC(2026, 11, 28, 17);
  const ok: ExecResult = { status: 0, stdout: "", stderr: "", timedOut: false };
  const node = async (harness: string, auth: Partial<ExecResult>, token?: string) => {
    const seen: Record<string, string | undefined> = {};
    const exec: HealthExec = async (argv, o) => {
      if (argv.includes("--text")) return { ...ok, stdout: "Login method: Claude account\nSign-in ends: between 2026-12-25 and 2026-12-28 (2026-12-28T17:00:00.000Z)\n" };
      const step = argv[1] === "--version" ? "version" : argv[1] === "auth" ? "auth" : "canary";
      seen[step] = o.env.CLAUDE_CODE_OAUTH_TOKEN;
      return step === "auth" ? { ...ok, ...auth } : { ...ok, stdout: step === "version" ? "1.0" : "ok" };
    };
    const r = await checkHarness(harness, {}, { canary: true, canary_timeout_seconds: 5 }, { pathPrepend: [], workDir: tmpdir() }, {
      exec, findBin: () => ({ bin: "/bin/x", searched: [] }), now: () => T0, claudeToken: () => (token ? { token, created_at: T0, expires_at: T0 + CLAUDE_TOKEN_LIFE_MS } : undefined),
    });
    return { r, seen };
  };

  test.if(process.platform === "linux")("under systemd a key set for the agent alone isn't tested: runs don't get it", async () => {
    const before = { id: process.env.INVOCATION_ID, key: process.env.ANTHROPIC_API_KEY };
    process.env.ANTHROPIC_API_KEY = "agent-only";
    let handed: string | undefined;
    try {
      const seen = async (manager: Partial<ExecResult>) => {
        let key: string | undefined;
        const exec: HealthExec = async (argv, o) => {
          if (argv[0] === "systemctl") return (handed = o.env.CLAUDE_CODE_OAUTH_TOKEN), { ...ok, ...manager };
          key = o.env.ANTHROPIC_API_KEY;
          return { ...ok, stdout: argv[1] === "--version" ? "1.0" : "ok" };
        };
        await checkHarness("claude", {}, { canary: true, canary_timeout_seconds: 5 }, { pathPrepend: [], workDir: tmpdir() }, { exec, findBin: () => ({ bin: "/bin/x", searched: [] }), claudeToken: () => undefined });
        return key;
      };
      delete process.env.INVOCATION_ID;
      expect(await seen({ stdout: "HOME=/h\n" })).toBe("agent-only");
      process.env.INVOCATION_ID = "x";
      expect(await seen({ stdout: "HOME=/h\n" })).toBeUndefined();
      expect(await seen({ stdout: "HOME=/h\nANTHROPIC_API_KEY=agent-only\n" })).toBe("agent-only");
      expect(await seen({ status: 1 })).toBe("agent-only");
      // A bearer token may hold more than letters; one systemd had to quote is taken from the agent.
      expect(await seen({ stdout: "ANTHROPIC_API_KEY=a/b+c~d:e==\n" })).toBe("a/b+c~d:e==");
      expect(await seen({ stdout: "ANTHROPIC_API_KEY=$'a b'\n" })).toBe("agent-only");
      // One only the runs get is tested, and nobody else is handed the agent's token.
      delete process.env.ANTHROPIC_API_KEY;
      process.env.CLAUDE_CODE_OAUTH_TOKEN = FAKE;
      expect(await seen({ stdout: "ANTHROPIC_API_KEY=runs-only\n" })).toBe("runs-only");
      expect(handed).toBeUndefined();
    } finally {
      for (const [k, v] of [["INVOCATION_ID", before.id], ["ANTHROPIC_API_KEY", before.key]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  });

  test("a CLI that quotes the token in its error doesn't get it into the report, even cut in half", async () => {
    for (const pad of ["", "x".repeat(150)]) {
      const exec: HealthExec = async (argv) => (argv[1] === "--version" ? { ...ok, stdout: "1.0" } : { ...ok, status: 1, stderr: `401 unauthorized ${pad} Bearer ${FAKE}` });
      const r = await checkHarness("claude", {}, { canary: true, canary_timeout_seconds: 5 }, { pathPrepend: [], workDir: tmpdir() }, { exec, findBin: () => ({ bin: "/bin/x", searched: [] }), claudeToken: () => undefined });
      expect(r).toMatchObject({ state: "down", auth: "failed" });
      expect(JSON.stringify(r)).not.toContain(FAKE.slice(0, 20));
    }
    // From an older agent, the server does it.
    const s = setup();
    s.report(undefined, T0, { state: "down", reason: `401 Bearer ${FAKE}` });
    expect(JSON.stringify(listHealth(s.db, s.cfg()))).not.toContain(FAKE);
  });

  test("is read from claude auth status", () => {
    expect(parseClaudeLogin(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", loginExpiresAt: new Date(at).toISOString() }))).toEqual({ method: "claude.ai", expires_at: at });
    expect(parseClaudeLogin(JSON.stringify({ authMethod: "api_key", loginExpiresAt: null }))).toEqual({ method: "api_key", expires_at: null });
    expect(parseClaudeLogin(JSON.stringify({ authMethod: "claude.ai" }))).toEqual({ method: "claude.ai", expires_at: null });
    for (const junk of ["", "Logged in as x", "null", "[]", "{}"]) expect(parseClaudeLogin(junk)).toBeUndefined();
  });

  test("the first day it may end comes from the text, or is taken three days early", () => {
    const start = (text: string) => parseLoginStart(text, at, T0);
    expect(start("Sign-in ends: between 2026-12-25 and 2026-12-28 (2026-12-28T17:00:00.000Z)")).toBe(at - 3 * DAY);
    // A range that isn't the usual three days: the day it says.
    expect(start("Sign-in ends: between 2026-12-24 and 2026-12-28 (2026-12-28T17:00:00.000Z)")).toBe(Date.UTC(2026, 11, 24));
    expect(start("Sign-in ends: any day now, by 2026-12-28")).toBe(T0);
    // Said on the day itself, or later: still the same moment, however often it's read.
    for (const at2 of [at - 3 * DAY - H, at - DAY]) expect(parseLoginStart("Sign-in ends: any day now, by 2026-12-28", at, at2)).toBe(at - 3 * DAY);
    expect(parseLoginStart("Sign-in may have ended: between 2026-12-25 and 2026-12-28", at, at - DAY)).toBe(at - 3 * DAY);
    expect(start("Sign-in ends: between 2027-01-01 and 2027-01-02")).toBe(at);
    for (const odd of ["", "Logged in", "Sign-in ends: soon"]) expect(start(odd)).toBe(at - 3 * DAY);
  });

  test("the check uses the same token as the runs, and reports the token's own end", async () => {
    const own = await node("claude", { stdout: JSON.stringify({ authMethod: "claude.ai", loginExpiresAt: new Date(at).toISOString() }) });
    expect(own.r.login).toEqual({ method: "claude.ai", expires_at: at, ends_from: at - 3 * DAY });
    expect(own.seen).toEqual({ version: undefined, auth: undefined, canary: undefined });
    const hub = await node("claude", { stdout: JSON.stringify({ authMethod: "oauth_token", loginExpiresAt: null }) }, FAKE);
    expect(hub.r).toMatchObject({ state: "ok", login: { method: "hub_token", expires_at: T0 + CLAUDE_TOKEN_LIFE_MS } });
    expect(hub.seen.canary).toBe(FAKE);
    // A key in the environment wins over the token, so its end isn't the login's.
    expect((await node("claude", { stdout: JSON.stringify({ authMethod: "api_key" }) }, FAKE)).r.login).toEqual({ method: "api_key", expires_at: null });
    const codex = await node("codex", {}, FAKE);
    expect(codex.r.login).toBeUndefined();
    expect(codex.seen).toEqual({ version: undefined, canary: undefined });
    // An older Claude, or one that hangs there, changes nothing else, and doesn't say the token is what it uses.
    expect((await node("claude", { status: null, timedOut: true })).r).toMatchObject({ state: "ok" });
    const hung = (await node("claude", { status: null, timedOut: true }, FAKE)).r;
    expect(hung).toMatchObject({ state: "ok" });
    expect(hung.login).toBeUndefined();
  });
});

describe.if(posix)("a check can't hang", () => {
  const env = process.env as Record<string, string | undefined>;
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 50 && !ok(); i++) await Bun.sleep(100);
    return ok();
  };

  test("a command that ignores its time limit is killed with what it started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-hang-"));
    const start = Date.now();
    const r = await defaultHealthExec(["sh", "-c", `trap '' TERM; echo begun; sh -c 'echo $$ > ${dir}/pid; exec sleep 60'; sleep 60`], { timeoutMs: 400, env, cwd: dir });
    expect(r).toMatchObject({ timedOut: true, status: null, stdout: "begun\n" });
    expect(Date.now() - start).toBeLessThan(9_000);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    expect(await until(() => !isPidAlive(pid) || /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")))).toBe(true);
  }, 15_000);

  test("a finished command whose child keeps its output open still counts as finished", async () => {
    const start = Date.now();
    const r = await defaultHealthExec(["sh", "-c", "sleep 60 & echo ok"], { timeoutMs: 20_000, env, cwd: tmpdir() });
    expect(r).toEqual({ status: 0, stdout: "ok\n", stderr: "", timedOut: false });
    expect(Date.now() - start).toBeLessThan(9_000);
  }, 15_000);

  test("exit code, stderr, stdin and a missing program come through as before", async () => {
    const r = await defaultHealthExec(["sh", "-c", "cat; echo no >&2; exit 3"], { stdin: "héllo", timeoutMs: 5_000, env, cwd: tmpdir() });
    expect(r).toEqual({ status: 3, stdout: "héllo", stderr: "no\n", timedOut: false });
    expect((await defaultHealthExec(["/nonexistent/x"], { timeoutMs: 1_000, env, cwd: tmpdir() })).error).toBeTruthy();
  });

  test("the agent gives a whole check up after twice its own limits", () => {
    expect(healthRunLimitMs({ harnesses: ["claude", "codex"], canary_timeout_seconds: 90 })).toBe(720_000);
  });
});

// --- the server's side ---------------------------------------------------------------------------

const target = () => ({ enabled: true, max_profile: "edit" as const, timeout_minutes: 60, fallback: [] });
function config(health: HubConfig["health"] = {}): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { laptop: { os: "linux", harnesses: { claude: {} } }, raspi: { os: "linux", harnesses: { claude: {} } } },
    targets: { "laptop:claude": target(), "raspi:claude": target() },
    health,
  };
}
function setup(health: HubConfig["health"] = {}, deps: WatchDeps = {}) {
  const db = openDb(":memory:");
  migrate(db, MIGRATIONS);
  let cfg = config(health);
  const sent: string[] = [];
  const watcher = new Watcher(db, () => cfg, deps, T0);
  /** One pass of the server's 30 s timer. */
  const tick = async (now: number) => {
    watcher.tick(now);
    await flushHealthNotices(db, cfg, async (t) => void sent.push(t), undefined, now);
  };
  const run = async (from: number, to: number) => {
    for (let t = from; t <= to; t += 30_000) await tick(t);
  };
  const report = (login: HarnessHealthReport["login"], now: number, over: Partial<HarnessHealthReport> = {}) =>
    recordHealth(db, cfg, "laptop", { trigger: "schedule", agent_version: "dev", disk_free_gib: 50, checks: [{ harness: "claude", state: "ok", reason: null, bin: "/bin/claude", version: "2", auth: "ok", canary: "ok", canary_ms: 1, ...(login ? { login } : {}), ...over }] }, now, "dev");
  const heard = (node: string, at: number) => db.query("INSERT INTO nodes (name, os, last_seen_at) VALUES (?, 'linux', ?) ON CONFLICT(name) DO UPDATE SET last_seen_at = excluded.last_seen_at").run(node, at);
  const row = (t: string) => listHealth(db, cfg).find((r) => r.target === t);
  return { db, cfg: () => cfg, set: (h: HubConfig["health"]) => (cfg = config(h)), sent, tick, run, report, heard, row };
}

describe("a login that ends soon", () => {
  test("one message 24 hours ahead, even while the machine sleeps, and one when it's renewed", async () => {
    const s = setup();
    const end = T0 + 20 * DAY;
    s.report({ method: "claude.ai", expires_at: end }, T0);
    await s.tick(T0);
    expect(s.row("laptop:claude:login")).toMatchObject({ kind: "login", state: "ok", reason: null });
    expect(s.row("laptop:claude")?.detail.login_method).toBe("claude.ai");
    // No check in between: the laptop was off.
    await s.tick(end - DAY - 60_000);
    expect(s.sent).toEqual([]);
    await s.tick(end - DAY);
    await s.tick(end - 20 * H);
    s.report({ method: "claude.ai", expires_at: end }, end - 20 * H);
    await s.tick(end - 20 * H);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toBe("hub health: the login of laptop:claude ends around 2027-01-10 (in 24 h); log in again there (claude auth login), or save a year-long one: claude setup-token, then hub claude-token set");
    expect(s.row("laptop:claude")?.state).toBe("ok");
    s.report({ method: "hub_token", expires_at: T0 + 379 * DAY }, end - 10 * H);
    await s.tick(end - 10 * H);
    expect(s.sent[1]).toBe("hub health: the login of laptop:claude is renewed, until around 2028-01-04.");
    expect(formatHealthTable({ now: end, enabled: true, interval_hours: 6, targets: listHealth(s.db, s.cfg()), nodes: [] }).join("\n")).toContain("login ends around 2028-01-04 (hub claude-token)");
  });

  test("another login that ends soon while the message about the first is on its way is told too", async () => {
    const s = setup();
    const end = T0 + 10 * H;
    s.report({ method: "hub_token", expires_at: end }, T0);
    const sent: string[] = [];
    const flush = (now: number, during?: () => void) => flushHealthNotices(s.db, s.cfg(), async (t) => (sent.push(t), during?.()), undefined, now);
    await flush(T0, () => s.report({ method: "claude.ai", expires_at: end + 5 * H }, T0 + 1000));
    await flush(T0 + 30_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("(in 14 h); log in again there");
    // One that ends much sooner is another one too, though of the same kind.
    const sooner = setup({ login_warn_hours: 48 });
    sooner.report({ method: "hub_token", expires_at: T0 + 44 * H }, T0);
    await sooner.tick(T0);
    sooner.report({ method: "hub_token", expires_at: T0 + 10 * H }, T0 + H);
    await sooner.tick(T0 + H);
    expect(sooner.sent).toHaveLength(2);
    // Renewed while its warning was on its way: that is told; turned off meanwhile: nothing more is.
    s.report({ method: "claude.ai", expires_at: end + 40 * DAY }, T0 + 60_000);
    await flush(T0 + 60_000);
    expect(sent).toHaveLength(3);
    s.report({ method: "claude.ai", expires_at: end + 9 * DAY }, T0 + 10 * DAY);
    await flush(T0 + 10 * DAY, () => s.report({ method: "claude.ai", expires_at: end + 80 * DAY }, T0 + 10 * DAY + 1000));
    await flush(T0 + 10 * DAY + 30_000);
    expect(sent.slice(3).map((t) => t.includes("is renewed"))).toEqual([false, true]);
  });

  test("a renewal nobody could be told of doesn't swallow the warning about the login after it", async () => {
    const s = setup();
    s.report({ method: "claude.ai", expires_at: T0 + 10 * H }, T0);
    await s.tick(T0);
    // Telegram is away while it's renewed, and still when that one is about to end.
    s.report({ method: "claude.ai", expires_at: T0 + 30 * DAY }, T0 + H);
    s.report({ method: "claude.ai", expires_at: T0 + 30 * DAY }, T0 + 30 * DAY - 10 * H);
    await s.tick(T0 + 30 * DAY - 10 * H);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toContain("log in again there");
  });

  test("a check that could only guess the first day doesn't put off the one known; another login doesn't wait out the last one's retries", async () => {
    const s = setup();
    const end = T0 + 10 * DAY;
    s.report({ method: "claude.ai", expires_at: end, ends_from: end - 5 * DAY }, T0);
    s.report({ method: "claude.ai", expires_at: end, ends_from: end - 3 * DAY }, T0 + H);
    const due = end - 6 * DAY;
    const fails = async () => { throw new Error("away"); };
    for (let i = 0; i < 4; i++) {
      new Watcher(s.db, s.cfg, {}, due + i * H).tick(due + i * H);
      await flushHealthNotices(s.db, s.cfg(), fails, undefined, due + i * H);
    }
    expect(s.row("laptop:claude:login")?.state).toBe("degraded");
    const later = due + 3 * H + 1000;
    s.report({ method: "hub_token", expires_at: later + H }, later);
    await s.tick(later);
    expect(s.sent).toHaveLength(1);
  });

  test("a new login Claude is turned away with isn't called renewed, until it works", async () => {
    const s = setup();
    s.report({ method: "claude.ai", expires_at: T0 + 10 * H }, T0);
    await s.tick(T0);
    const token = { method: "hub_token", expires_at: T0 + 365 * DAY };
    s.report(token, T0 + H, { state: "down", reason: "401 invalid token", canary: "failed", auth: "failed" });
    await s.tick(T0 + H);
    expect(s.sent).toHaveLength(1);
    s.report(token, T0 + 2 * H);
    await s.tick(T0 + 2 * H);
    expect(s.sent.at(-1)).toContain("the login of laptop:claude is renewed");
  });

  test("a new token saved before the owner heard that the old one ended is what they hear of", async () => {
    const s = setup();
    s.report({ method: "hub_token", expires_at: T0 + 10 * H }, T0);
    await s.tick(T0);
    s.report({ method: "claude.ai", expires_at: T0 + 30 * DAY }, T0 + 11 * H);
    s.report({ method: "hub_token", expires_at: T0 + 365 * DAY }, T0 + 12 * H);
    await s.tick(T0 + 12 * H);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toContain("the login of laptop:claude is renewed");
  });

  test("counted to the first day it may end, not the last; and never missed because Hub was off", async () => {
    const s = setup();
    const [from, end] = [T0 + 20 * DAY, T0 + 23 * DAY];
    s.report({ method: "claude.ai", expires_at: end, ends_from: from }, T0);
    await s.tick(from - DAY - 60_000);
    expect(s.sent).toEqual([]);
    await s.tick(from - DAY);
    expect(s.sent[0]).toStartWith("hub health: the login of laptop:claude ends between 2027-01-10 and 2027-01-13; log in again there");
    await s.tick(from + H);
    expect(s.row("laptop:claude:login")?.reason).toStartWith("can end any time now, by 2027-01-13 at the latest");
    await s.tick(end + H);
    expect(s.row("laptop:claude:login")?.reason).toStartWith("ended around 2027-01-13");
    expect(s.sent).toHaveLength(1);
    // The login really ended: the alert there always was still comes.
    for (const t of [end + 2 * H, end + 3 * H]) s.report({ method: "none", expires_at: null }, t, { state: "down", reason: "not logged in: Login expired", canary: "failed", auth: "failed" });
    await s.tick(end + 3 * H);
    expect(s.sent[1]).toStartWith("hub health: laptop:claude is down: not logged in: Login expired");

    // A start that moves by up to a day from check to check is still the same warning, however short the lead.
    const short = setup({ login_warn_hours: 6 });
    for (const [t, f] of [[from - 5 * H, from], [from - 4 * H, from + 17 * H], [from + 3 * H, from], [from + 12 * H, from + 17 * H]] as const) {
      short.report({ method: "claude.ai", expires_at: end, ends_from: f }, t);
      await short.tick(t);
    }
    expect(short.sent).toHaveLength(1);

    // Claude says a longer range, and some checks can't read it: still one warning, and no renewal.
    const wide = setup();
    for (let h = 0; h < 6 * 24; h += 6) {
      const t = end - 6 * DAY + h * H;
      wide.report({ method: "claude.ai", expires_at: end, ends_from: h % 24 === 18 ? end - 3 * DAY : end - 5 * DAY }, t);
      await wide.tick(t);
    }
    expect(wide.sent).toHaveLength(1);

    // Off from before the mark until after it: told on the first look, by a server that starts afresh.
    const off = setup();
    off.report({ method: "claude.ai", expires_at: end, ends_from: from }, T0);
    await off.tick(T0);
    new Watcher(off.db, off.cfg, {}, from - 2 * H).tick(from - 2 * H);
    await flushHealthNotices(off.db, off.cfg(), async (t) => void off.sent.push(t), undefined, from - 2 * H);
    expect(off.sent).toHaveLength(1);
    expect(off.sent[0]).toContain("ends between 2027-01-10 and 2027-01-13");
  });

  test("said once, whatever the checks do: a date that can't be told for a while, or moves by hours, or a changed setting", async () => {
    const s = setup();
    const end = T0 + DAY;
    const steps: [HarnessHealthReport["login"], number][] = [[{ method: "claude.ai", expires_at: end - H }, 0], [{ method: "claude.ai", expires_at: null }, 6], [{ method: "none", expires_at: null }, 12], [{ method: "claude.ai", expires_at: end + 13 * H }, 18], [{ method: "claude.ai", expires_at: end + 17 * H }, 19], [{ method: "claude.ai", expires_at: end - H }, 24]];
    for (const [login, h] of steps) {
      s.report(login, T0 + h * H);
      await s.tick(T0 + h * H);
    }
    expect(s.sent).toHaveLength(1);
    s.set({ login_warn_hours: 0 });
    await s.tick(T0 + 25 * H);
    expect(s.row("laptop:claude:login")?.state).toBe("ok");
    expect(s.sent).toHaveLength(1);
    // Set back: still over, and worth saying again.
    s.set({});
    await s.tick(T0 + 26 * H);
    expect(s.sent).toHaveLength(2);
  });

  test("the year-long token running out in favour of the machine's own login is not called a renewal", async () => {
    const s = setup();
    s.report({ method: "hub_token", expires_at: T0 + 20 * H }, T0);
    await s.tick(T0);
    expect(s.sent[0]).toContain("make a new one there: claude setup-token, then hub claude-token set");
    s.report({ method: "claude.ai", expires_at: T0 + 25 * DAY }, T0 + 4 * DAY);
    await s.tick(T0 + 4 * DAY);
    expect(s.sent[1]).toBe("hub health: the year-long token of laptop:claude has ended; it now uses that machine's own login, until around 2027-01-15.");
  });

  test("a second login that ends soon is told too; a token taken away early isn't called ended", async () => {
    const s = setup();
    s.report({ method: "hub_token", expires_at: T0 + 20 * H }, T0);
    await s.tick(T0);
    s.report({ method: "claude.ai", expires_at: T0 + 40 * H }, T0 + 21 * H);
    await s.tick(T0 + 21 * H);
    s.report({ method: "claude.ai", expires_at: T0 + 40 * H }, T0 + 27 * H);
    await s.tick(T0 + 27 * H);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toContain("the login of laptop:claude ends around 2026-12-22 (in 19 h); log in again there");

    const c = setup();
    c.report({ method: "hub_token", expires_at: T0 + 20 * H }, T0);
    await c.tick(T0);
    c.report({ method: "claude.ai", expires_at: T0 + 25 * DAY }, T0 + 2 * H);
    await c.tick(T0 + 2 * H);
    expect(c.sent).toHaveLength(1);
    expect(c.row("laptop:claude:login")).toMatchObject({ state: "ok" });
  });

  test("a warning that was overtaken while another message was on its way isn't sent", async () => {
    const s = setup();
    for (const t of [T0 - 2, T0 - 1]) s.report(undefined, t, { state: "down", reason: "x" });
    s.report({ method: "claude.ai", expires_at: T0 + H }, T0, { state: "down", reason: "x" });
    const sent: string[] = [];
    await flushHealthNotices(s.db, s.cfg(), async (t) => {
      sent.push(t);
      s.report({ method: "claude.ai", expires_at: T0 + 30 * DAY }, T0 + 1, { state: "down", reason: "x" });
    }, undefined, T0 + 2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toStartWith("hub health: laptop:claude is down");
    // Never told of the warning, so nothing to call off either.
    await s.tick(T0 + 3);
    expect(s.sent).toEqual([]);
  });

  test("a warning doesn't outlive a login that plainly works past it", async () => {
    const s = setup();
    s.report({ method: "claude.ai", expires_at: T0 + DAY }, T0);
    await s.tick(T0);
    // Renewed, but by a Claude too old to say when it ends.
    s.report(undefined, T0 + H);
    expect(s.row("laptop:claude:login")?.state).toBe("degraded");
    s.report(undefined, T0 + 2 * DAY, { state: "down", canary: "failed" });
    expect(s.row("laptop:claude:login")?.state).toBe("degraded");
    s.report(undefined, T0 + 2 * DAY + H);
    expect(s.row("laptop:claude:login")).toBeUndefined();
  });

  test("an agent that doesn't say keeps what was known; one with no end drops it; 0 hours never warns", async () => {
    const s = setup({ login_warn_hours: 0 });
    s.report({ method: "claude.ai", expires_at: T0 + DAY }, T0);
    s.report(undefined, T0 + H);
    await s.tick(T0 + H);
    expect(s.row("laptop:claude:login")?.state).toBe("ok");
    s.report({ method: "api_key", expires_at: null }, T0 + 2 * H);
    expect(s.row("laptop:claude:login")).toBeUndefined();
    for (const bad of [{ method: "x", expires_at: 1e300 }, { method: {}, expires_at: "soon" }, 7]) s.report(bad as never, T0 + 3 * H);
    expect(s.row("laptop:claude:login")).toBeUndefined();
    expect(s.sent).toEqual([]);
  });
});

describe("what the server watches itself", () => {
  test("a disk that stops answering holds nothing up, and is told; a batch SQLite couldn't take is too", async () => {
    const M = 60_000;
    let answer: ((p: undefined) => void) | undefined;
    let looks = 0;
    const hung = uploadsWatch(() => (looks++, new Promise((resolve) => (answer = resolve))));
    const s = setup({}, { uploads: hung.look });
    await s.run(T0, T0 + 4 * M);
    expect([s.sent, looks]).toEqual([[], 1]);
    await s.run(T0 + 4.5 * M, T0 + 8 * M);
    expect(s.sent).toEqual(["hub health: new conversations aren't being saved to Hub: Transcript ingest paused. Hub cannot check free space on the disk, which doesn't answer."]);
    answer!(undefined);
    await Bun.sleep(1);
    expect([hung.look(T0 + 9 * M), looks]).toEqual([undefined, 2]);
    // The next one hangs again: what was found before doesn't count as going well.
    expect(hung.look(T0 + 9.5 * M)).toBeNull();
    // Batches are refused only once it has said nothing for a minute: a disk that is slow each time still gets them.
    expect(hung.space(T0 + 9.5 * M)).toBeUndefined();
    expect(hung.space(T0 + 10 * M)).toMatchObject({ status: 503 });

    const full = uploadsWatch(async () => undefined);
    const problem = { status: 507 as const, error: "insufficient_storage" as const, message: "SQLite ran out of space" };
    const f = setup({}, { uploads: full.look });
    f.sent.length = 0;
    // Refused each minute with a small batch taken in between; then one is taken and none refused.
    for (let t = T0; t <= T0 + 20 * M; t += M / 2) {
      if (t <= T0 + 5 * M) full.ingested(t % M ? undefined : problem, t);
      else if (t === T0 + 6 * M) full.ingested(undefined, t);
      await f.tick(t);
      await Bun.sleep(0);
      if (t === T0 + 5 * M) expect(f.sent).toEqual(["hub health: new conversations aren't being saved to Hub: SQLite ran out of space"]);
      if (t === T0 + 10 * M) expect(f.sent).toHaveLength(1);
    }
    expect(f.sent[1]).toStartWith("hub health: new conversations are being saved to Hub again");
    // Nobody has sent since: still not known to work.
    full.ingested(problem, T0 + 30 * M);
    expect(full.look(T0 + 90 * M)).toEqual({ ...problem, refused: true });
    // A restart doesn't make it work either.
    // (Also when the disk check failed last, and covered it.)
    const both = uploadsWatch(async () => unreadableVolume("disk"), SQLITE_FULL);
    const r = setup({}, { uploads: both.look });
    for (let t = T0; t <= T0 + 4 * M; t += M / 2) (await r.tick(t), await Bun.sleep(0));
    expect(r.row("hub:uploads")?.reason).toContain("cannot check free space");
    expect(refusedBefore(r.db)).toBe(SQLITE_FULL);
    const after = uploadsWatch(async () => undefined, refusedBefore(r.db));
    after.look(T0);
    await Bun.sleep(1);
    expect(after.look(T0 + 90 * M)).toMatchObject(SQLITE_FULL);
    after.ingested(undefined, T0 + 90 * M);
    await Bun.sleep(1);
    expect(after.look(T0 + 91 * M)).toBeUndefined();
    expect(refusedBefore(f.db)).toBeUndefined();
  });

  test("uploads paused: told after 2 minutes, over after 10 good ones, no flapping", async () => {
    let short = false;
    const problem = { status: 507 as const, error: "insufficient_storage" as const, message: "Transcript ingest paused. The Hub database volume has 9.10 GiB free and requires 10 GiB." };
    const s = setup({}, { uploads: () => (short ? problem : undefined) });
    const M = 60_000;
    await s.run(T0, T0 + 5 * M);
    short = true;
    await s.run(T0 + 5 * M + 30_000, T0 + 7 * M);
    expect(s.sent).toEqual([]);
    await s.run(T0 + 7 * M + 30_000, T0 + 10 * M);
    expect(s.sent).toEqual([`hub health: new conversations aren't being saved to Hub: ${problem.message}`]);
    // Just above the limit, then under it again: still the same problem.
    short = false;
    await s.run(T0 + 10 * M + 30_000, T0 + 15 * M);
    short = true;
    await s.run(T0 + 15 * M + 30_000, T0 + 20 * M);
    expect(s.sent).toHaveLength(1);
    short = false;
    await s.run(T0 + 20 * M + 30_000, T0 + 31 * M);
    expect(s.sent[1]).toStartWith("hub health: new conversations are being saved to Hub again");
    expect(s.sent).toHaveLength(2);
    expect((s.db.query("SELECT COUNT(*) AS n FROM health_checks WHERE target = 'hub:uploads'").get() as { n: number }).n).toBe(3);
  });

  test("a backup: late when its stamp file is old or missing, and nothing is watched until asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-stamp-"));
    const stamp = join(dir, "restic.ok");
    const s = setup({ backups: [{ name: "drive", stamp, max_age_hours: 3 }] }, { modifiedAt: (p) => (existsSync(p) ? statSync(p).mtimeMs : undefined) });
    await s.run(T0, T0 + 3 * 60_000);
    expect(s.sent[0]).toContain('the backup "drive" is late: no sign it ever finished');
    const touch = (at: number) => (writeFileSync(stamp, ""), utimesSync(stamp, at / 1000, at / 1000));
    touch(T0);
    await s.tick(T0 + H);
    expect(s.sent[1]).toBe('hub health: the backup "drive" has finished again.');
    await s.run(T0 + 5 * H, T0 + 5 * H + 3 * 60_000);
    expect(s.sent[2]).toBe('hub health: the backup "drive" is late: last finished 5 h ago');
    s.set({});
    pruneHealth(s.db, s.cfg());
    expect(s.row("hub:backup:drive")).toBeUndefined();
    const none = setup();
    await none.run(T0, T0 + 5 * 60_000);
    expect(listHealth(none.db, none.cfg())).toEqual([]);
  });

  test("a backup drive that doesn't answer holds nothing up", async () => {
    let answer: ((at: number) => void) | undefined;
    let looks = 0;
    const read = stampReader(() => (looks++, new Promise<number>((resolve) => (answer = resolve))));
    const s = setup({ backups: [{ name: "drive", stamp: "/mnt/away/ok", max_age_hours: 3 }] }, { modifiedAt: read });
    await s.run(T0, T0 + 4 * 60_000);
    expect(s.row("hub:backup:drive")).toBeUndefined();
    await s.run(T0 + 4.5 * 60_000, T0 + 8 * 60_000);
    expect(s.sent).toHaveLength(1);
    expect(looks).toBe(1);
    answer!(T0);
    await Bun.sleep(1);
    await s.tick(T0 + 9 * 60_000);
    expect(s.sent[1]).toBe('hub health: the backup "drive" has finished again.');
    // The next look hangs: what's known stands, and still gets old.
    expect(looks).toBe(2);
    await s.run(T0 + 4 * H, T0 + 4 * H + 3 * 60_000);
    expect(s.sent[2]).toBe('hub health: the backup "drive" is late: last finished 4 h ago');
    const real = stampReader();
    expect(real(import.meta.path, T0)).toBeNull();
    for (let i = 0; i < 100 && real(import.meta.path, T0) === null; i++) await Bun.sleep(5);
    expect(real(import.meta.path, T0)).toBeGreaterThan(0);
  });

  test("a stamp in the home directory is found there", async () => {
    const asked: string[] = [];
    const s = setup({ backups: [{ name: "drive", stamp: "~/backup/ok" }] }, { modifiedAt: (p, now) => (asked.push(p), now) });
    await s.tick(T0);
    expect(asked[0]).toBe(join(homedir(), "backup/ok"));
  });

  test("a machine that should be on: told after 15 quiet minutes and when it's back; others never", async () => {
    const s = setup({ expect_online: ["raspi"] });
    s.heard("raspi", T0);
    s.heard("laptop", T0);
    await s.run(T0, T0 + 14 * 60_000);
    expect(s.sent).toEqual([]);
    await s.run(T0 + 15 * 60_000 + 30_000, T0 + 3 * H);
    expect(s.sent).toEqual(["hub health: raspi is offline: not heard from for 16 min"]);
    // Back once it stays: not for one heartbeat in between.
    const beat = async (from: number, to: number) => {
      for (let t = from; t <= to; t += 30_000) (s.heard("raspi", t), await s.tick(t));
    };
    await beat(T0 + 3 * H + 30_000, T0 + 3 * H + 60_000);
    await s.run(T0 + 3 * H + 90_000, T0 + 3 * H + 6 * 60_000);
    await beat(T0 + 3 * H + 6.5 * 60_000, T0 + 3 * H + 7 * 60_000);
    await s.run(T0 + 3 * H + 7.5 * 60_000, T0 + 4 * H);
    expect(s.sent).toHaveLength(1);
    await beat(T0 + 4 * H + 30_000, T0 + 4 * H + 5 * 60_000);
    expect(s.sent.slice(1)).toEqual(["hub health: raspi is back online."]);
  });

  test("a server that slept or stalled doesn't report everyone as gone when it wakes", async () => {
    const s = setup({ expect_online: ["raspi"] });
    s.heard("raspi", T0);
    await s.run(T0, T0 + 5 * 60_000);
    await s.tick(T0 + 2 * H);
    s.heard("raspi", T0 + 2 * H + 10_000);
    await s.run(T0 + 2 * H + 30_000, T0 + 2 * H + 60_000);
    expect(s.sent).toEqual([]);
    // And one that really is gone is still told, 15 minutes later.
    await s.run(T0 + 2 * H + 90_000, T0 + 2 * H + 17 * 60_000);
    expect(s.sent).toHaveLength(1);
  });

  test("after the server itself was down, a machine gets its 15 minutes from the start", async () => {
    const s = setup({ expect_online: ["raspi"] });
    s.heard("raspi", T0 - 5 * H);
    await s.run(T0, T0 + 10 * 60_000);
    s.heard("raspi", T0 + 10 * 60_000);
    await s.run(T0 + 10 * 60_000, T0 + 11 * 60_000);
    expect(s.sent).toEqual([]);
    expect(s.row("raspi:online")?.state).toBe("ok");
  });

  test("a database that takes nothing: told once without it, and nothing goes out that can't be marked as sent", async () => {
    const s = setup();
    const said: string[] = [];
    const alarm = databaseAlarm(async (t) => void said.push(t));
    const boom = new Error("database or disk is full");
    for (let i = 0; i < 3; i++) await alarm(boom);
    expect(said).toEqual([]);
    for (let i = 0; i < 5; i++) await alarm(boom);
    expect(said).toEqual(["hub health: Hub can't write to its own database, so nothing new is saved and other alerts may not come: database or disk is full"]);
    await alarm();
    for (let i = 0; i < 4; i++) await alarm(boom);
    expect(said).toHaveLength(2);

    s.report({ method: "claude.ai", expires_at: T0 + H }, T0);
    s.db.run("PRAGMA query_only = 1");
    await expect(flushHealthNotices(s.db, s.cfg(), async (t) => void said.push(t), undefined, T0)).rejects.toThrow();
    expect(said).toHaveLength(2);
    s.db.run("PRAGMA query_only = 0");
    expect(await flushHealthNotices(s.db, s.cfg(), async (t) => void said.push(t), undefined, T0)).toBe(1);
  });

  test("a machine that dozes off before it answers isn't late for the time it slept", async () => {
    const s = setup();
    s.report(undefined, T0);
    for (const woke of [T0 + 20 * H, T0 + 22 * H]) {
      s.heard("laptop", woke);
      for (let t = woke; t <= woke + 3 * 60_000; t += 30_000) await s.tick(t);
    }
    expect(s.sent).toEqual([]);
    expect(s.row("laptop:checks")).toBeUndefined();
  });

  test("one sign of life isn't being back, however long a machine counts as online after it", async () => {
    const s = setup({ expect_online: ["raspi"] });
    s.cfg().auth.online_after_seconds = 300;
    s.heard("raspi", T0);
    await s.run(T0, T0 + 20 * 60_000);
    expect(s.sent).toHaveLength(1);
    s.heard("raspi", T0 + 21 * 60_000);
    await s.run(T0 + 21 * 60_000, T0 + 30 * 60_000);
    expect(s.sent).toHaveLength(1);
  });

  test("nor is one that wakes for a moment every four minutes late with its check", async () => {
    const s = setup();
    s.cfg().auth.online_after_seconds = 300;
    s.report(undefined, T0);
    const woke = T0 + 20 * H;
    for (let t = woke; t < woke + H; t += 4 * 60_000) {
      s.heard("laptop", t);
      await s.run(t, t + 3.5 * 60_000);
    }
    expect(s.sent).toEqual([]);
    expect(s.row("laptop:checks")).toBeUndefined();
  });

  test("online but not answering its health check: told; a machine that just woke up isn't", async () => {
    const s = setup();
    s.report(undefined, T0);
    const late = T0 + 20 * H;
    s.heard("laptop", late);
    await s.tick(late);
    s.report(undefined, late + 60_000);
    await s.tick(late + 90_000);
    expect(s.row("laptop:checks")).toBeUndefined();
    // Now it keeps its heartbeat but never reports again.
    const stuck = late + 60_000 + 7 * H;
    for (let t = stuck; t <= stuck + CHECKS_OVERDUE_AFTER_MS; t += 30_000) {
      s.heard("laptop", t);
      await s.tick(t);
    }
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("laptop doesn't answer health checks: online, but its last health check was 7 h ago");
    s.report(undefined, stuck + H);
    s.heard("laptop", stuck + H);
    await s.tick(stuck + H);
    expect(s.sent[1]).toBe("hub health: laptop answers health checks again.");
  });

  test("an online machine that never answered a check is told too, and nothing lingers once checks are off", async () => {
    const s = setup();
    offerHealthCheck(s.db, s.cfg(), "laptop", false, T0);
    for (let t = T0; t <= T0 + H; t += 30_000) {
      s.heard("laptop", t);
      await s.tick(t);
    }
    expect(s.sent).toEqual(["hub health: laptop doesn't answer health checks: online, but it has never answered one; restart or update hub's agent there"]);
    s.set({ enabled: false });
    expect(s.row("laptop:checks")).toBeUndefined();
  });

  test("a node's report leaves the server's rows alone, and settings are checked", () => {
    const s = setup({}, { uploads: () => undefined });
    s.report({ method: "claude.ai", expires_at: T0 + 90 * DAY }, T0);
    expect(offerHealthCheck(s.db, s.cfg(), "laptop", false, T0 + 7 * H)?.harnesses).toEqual(["claude"]);
    const parse = (health: unknown) => hubConfigSchema.safeParse({ ...config(), health }).success;
    expect(parse({ expect_online: ["raspi"], offline_after_minutes: 30, login_warn_hours: 48, backups: [{ name: "drive", stamp: "~/x/ok", max_age_hours: 3 }] })).toBe(true);
    expect(parse({ expect_online: ["ghost"] })).toBe(false);
    expect(parse({ backups: [{ name: "drive", stamp: "relative/ok" }] })).toBe(false);
    expect(parse({ backups: [{ name: "a", stamp: "/a" }, { name: "a", stamp: "/b" }] })).toBe(false);
  });
});
