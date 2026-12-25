/**
 * The node side of `hub health`: when the server asks (on agent start, every interval, or on
 * `hub health run`), check each of this node's dispatch harnesses — is the CLI there, what version,
 * is it logged in, does a one-call canary ("Reply with exactly: ok") come back — and the node
 * itself (free disk). For Claude it also asks when the login ends. The canary is a bare CLI call in a scratch folder under the agent's data dir:
 * it is not a hub run, so it never touches the runs table, run lists or reports.
 */
import { existsSync, mkdirSync, statfsSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessHealthReport, HealthCheckRequest, HealthReport } from "../shared/api.ts";
import { CLAUDE_TOKEN_ENV, takeClaudeToken, usableClaudeToken, type ClaudeToken } from "../shared/claude-token.ts";
import { expandPath, resolveHarnessBin, runEnv } from "./exec/harness.ts";
import { killTree } from "./exec/procs.ts";
import { redactText } from "./redact.ts";
import { DEFERRED_TOOLS } from "./exec/types.ts";

export const CANARY_PROMPT = "Reply with exactly: ok";
const VERSION_TIMEOUT_MS = 20_000;
/** How long a stopped process gets to go before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** How long output is still read after a process has exited: something it started may hold the pipe open for good. */
const DRAIN_MS = 2_000;

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process couldn't be started at all. */
  error?: string;
}

export type HealthExec = (
  argv: string[],
  opts: { stdin?: string; timeoutMs: number; env: Record<string, string | undefined>; cwd: string },
) => Promise<ExecResult>;

/** Reads a stream until it ends or `stop` is called, keeping what came so far. */
function collect(stream: ReadableStream<Uint8Array>): { done: Promise<void>; text: () => string; stop: () => void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) return;
      text += decoder.decode(value, { stream: true });
    }
  })().catch(() => {});
  return { done, text: () => text, stop: () => void reader.cancel().catch(() => {}) };
}

/**
 * Runs a command with a hard time limit: when it's up the whole process tree is killed, and the
 * result comes back whatever is left of it (a check that never returned kept an agent from ever
 * checking again).
 */
export const defaultHealthExec: HealthExec = async (argv, opts) => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: opts.cwd,
      env: opts.env as Record<string, string>,
      stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      // Its own process group on Linux: killTree only ever signals a group.
      detached: process.platform !== "win32",
    });
  } catch (err) {
    return { status: null, stdout: "", stderr: "", timedOut: false, error: (err as Error).message };
  }
  const out = collect(proc.stdout as ReadableStream<Uint8Array>);
  const err = collect(proc.stderr as ReadableStream<Uint8Array>);
  const read = Promise.all([out.done, err.done]);
  const status = await settled<number>(proc.exited, opts.timeoutMs);
  const timedOut = status === undefined;
  if (timedOut) {
    await killTree(proc.pid, KILL_GRACE_MS).catch(() => {});
    if ((await settled(proc.exited, KILL_GRACE_MS)) === undefined) proc.kill("SIGKILL");
  }
  if ((await settled(read, DRAIN_MS)) === undefined) {
    // Left behind by a process that has gone, and still holding its output. On Linux its group can only be
    // its own; on Windows the pid may be someone else's by now, and a tree without its root can't be walked.
    if (process.platform !== "win32") await killTree(proc.pid, KILL_GRACE_MS).catch(() => {});
    out.stop();
    err.stop();
  }
  return { status: timedOut ? null : status, stdout: out.text(), stderr: err.text(), timedOut };
};

/** What `p` resolved to, or undefined when it took longer than `ms`. */
async function settled<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Free GiB on the volume holding `dir`, or null when it can't be read. */
export function diskFreeGib(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return Math.round(((Number(s.bavail) * Number(s.bsize)) / 2 ** 30) * 10) / 10;
  } catch {
    return null;
  }
}

const AUTH_RE =
  /oauth|session (has )?expired|token (has )?(expired|revoked)|not logged in|log ?in (required|again)|please (run )?\/?log ?in|unauthori[sz]ed|invalid api key|authentication|\b401\b/i;
const LIMIT_RE = /rate.?limit|usage limit|too many requests|\b429\b|quota (exceeded|exhausted)/i;

function firstLine(text: string, re?: RegExp): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = re ? lines.find((l) => re.test(l)) : undefined;
  // Before it's cut: half a secret no longer looks like one.
  const line = redactText(hit ?? lines[0] ?? "");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * What a canary's output means. Exported for tests. A clean exit that says ok is ok whatever else is
 * printed (a warning on stderr may mention "authentication"); login and limit wording only explains a failure.
 */
export function judgeCanary(r: ExecResult, timeoutS: number): Pick<HarnessHealthReport, "state" | "reason" | "auth" | "canary"> {
  if (r.error) return { state: "down", reason: `canary could not start: ${r.error}`, auth: "unknown", canary: "failed" };
  if (!r.timedOut && r.status === 0 && /\bok\b/i.test(r.stdout)) return { state: "ok", reason: null, auth: "ok", canary: "ok" };
  const all = `${r.stdout}\n${r.stderr}`;
  if (AUTH_RE.test(all)) return { state: "down", reason: `not logged in: ${firstLine(all, AUTH_RE)}`, auth: "failed", canary: "failed" };
  if (r.timedOut) return { state: "down", reason: `canary timed out after ${timeoutS}s`, auth: "unknown", canary: "timed_out" };
  if (LIMIT_RE.test(all)) return { state: "degraded", reason: `rate limited: ${firstLine(all, LIMIT_RE)}`, auth: "ok", canary: "failed" };
  if (r.status !== 0) return { state: "down", reason: `canary failed (exit ${r.status}): ${firstLine(r.stderr || r.stdout) || "no output"}`, auth: "unknown", canary: "failed" };
  return { state: "degraded", reason: `canary replied: ${firstLine(r.stdout) || "nothing"}`, auth: "ok", canary: "failed" };
}

/**
 * The canary's argv (claude and codex only; the others get version checks). As small as a call can be:
 * no tools, no MCP servers, no user settings or hooks, nothing saved as a session (so ingest has
 * nothing to pick up). Flags checked against `claude --help` / `codex exec --help` (2026-12-19).
 */
export function canaryArgv(harness: string, bin: string, cwd: string): string[] | undefined {
  if (harness === "claude") {
    return [
      bin,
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
      DEFERRED_TOOLS.join(","),
      "--permission-mode",
      "manual",
      "--permission-prompts",
      "none",
    ];
  }
  if (harness === "codex") {
    return [bin, "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--ignore-rules", "-C", cwd, "-s", "read-only", "-c", 'approval_policy="never"', "-"];
  }
  return undefined;
}

/**
 * What `claude auth status` (JSON) says of the login: which kind it is and, from 2.1.318, the latest
 * day a stored login ends (`loginExpiresAt`; null for a token, a key, or when it can't tell).
 * undefined when the output isn't that JSON: nothing is known. Exported for tests.
 */
export function parseClaudeLogin(stdout: string): HarnessHealthReport["login"] {
  let data: { authMethod?: unknown; loginExpiresAt?: unknown };
  try {
    data = JSON.parse(stdout) as typeof data;
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || typeof data.authMethod !== "string") return undefined;
  const raw = data.loginExpiresAt;
  const at = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : Number.NaN;
  return { method: data.authMethod.slice(0, 40), expires_at: Number.isFinite(at) && at > 0 ? at : null };
}

/** How long before the latest moment a login may already end: the range Claude Code itself shows. */
const LOGIN_RANGE_MS = 3 * 24 * 60 * 60_000;

/**
 * The first moment a login may end, from `claude auth status --text` ("Sign-in ends: between 2026-11-20
 * and 2026-11-23 (…)", "any day now", "may have ended"). The JSON gives only the latest one, which is
 * days too late to be warned by. Exported for tests.
 */
export function parseLoginStart(text: string, latest: number, now: number): number {
  const line = text.split(/\r?\n/).find((l) => /^\s*sign-in\b/i.test(l)) ?? "";
  const from = /\bbetween (\d{4}-\d{2}-\d{2})\b/.exec(line)?.[1];
  const usual = latest - LOGIN_RANGE_MS;
  // It says a day, in UTC. The moment within it is the usual one, unless Claude's range has changed.
  const said = from ? Date.parse(`${from}T00:00:00Z`) : /any day now|may have ended/i.test(line) ? now : Number.NaN;
  if (!Number.isFinite(said) || (from ? utcDay(said) === utcDay(usual) : utcDay(said) >= utcDay(usual))) return usual;
  return Math.min(latest, said);
}
const utcDay = (ms: number) => Math.floor(ms / 86_400_000);

type HarnessConfig = Record<string, unknown>;

/** The openclaw CLI next to `base` (no extension): on Windows npm installs it as openclaw.cmd. */
export function openclawCandidates(base: string, win: boolean): string[] {
  return win ? [`${base}.cmd`, `${base}.exe`, base] : [base];
}

function findBin(harness: string, cfg: HarnessConfig, pathPrepend: string[], win = process.platform === "win32", exists: (p: string) => boolean = existsSync): { bin?: string; searched: string[] } {
  if (harness === "claude" || harness === "codex" || harness === "antigravity") {
    return resolveHarnessBin(harness, typeof cfg.bin === "string" ? cfg.bin : undefined, process.env, pathPrepend);
  }
  if (harness === "openclaw") return findOpenclaw(cfg, win, exists);
  return { searched: [] };
}

/** Exported for tests. */
export function findOpenclaw(cfg: HarnessConfig, win: boolean, exists: (p: string) => boolean = existsSync, which: (name: string) => string | null = (n) => Bun.which(n)): { bin?: string; searched: string[] } {
  const notify = (cfg.notify ?? {}) as { bin?: unknown };
  const nodeBin = typeof cfg.node_bin === "string" ? expandPath(cfg.node_bin) : undefined;
  if (typeof notify.bin === "string") {
    const bin = expandPath(notify.bin);
    const tries = /\.(cmd|exe|bat)$/i.test(bin) ? [bin] : openclawCandidates(bin, win);
    const hit = tries.find(exists);
    return hit ? { bin: hit, searched: tries } : { searched: tries };
  }
  if (nodeBin) {
    const tries = openclawCandidates(join(dirname(nodeBin), "openclaw"), win);
    const hit = tries.find(exists);
    if (hit) return { bin: hit, searched: tries };
  }
  for (const name of win ? ["openclaw.cmd", "openclaw.exe", "openclaw"] : ["openclaw"]) {
    const onPath = which(name);
    if (onPath) return { bin: onPath, searched: ["PATH"] };
  }
  return { searched: [...(nodeBin ? openclawCandidates(join(dirname(nodeBin), "openclaw"), win) : []), "PATH"] };
}

export interface HealthDeps {
  exec?: HealthExec;
  diskFree?: (dir: string) => number | null;
  /** Finds a harness's CLI; tests replace it. */
  findBin?: (harness: string, cfg: HarnessConfig, pathPrepend: string[]) => { bin?: string; searched: string[] };
  now?: () => number;
  /** This machine's saved Claude token; tests replace it. */
  claudeToken?: (now: number) => ClaudeToken | undefined;
}

/** Checks one harness. Never throws. What the CLI printed goes to the log, the server and Telegram, so it's redacted here. */
export async function checkHarness(
  harness: string,
  cfg: HarnessConfig,
  req: Pick<HealthCheckRequest, "canary" | "canary_timeout_seconds">,
  o: { pathPrepend: string[]; workDir: string },
  deps: HealthDeps = {},
): Promise<HarnessHealthReport> {
  const r = await check(harness, cfg, req, o, deps);
  return { ...r, reason: r.reason && redactText(r.reason), version: r.version && redactText(r.version) };
}

/** What Claude logs in with before anything saved. */
const CLAUDE_LOGIN_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", CLAUDE_TOKEN_ENV];

/**
 * The keys and tokens a Claude run started here gets from its environment. Under systemd it starts from the user's
 * systemd, not from this agent (launchDetached), so one set for either alone would make the check speak for nobody.
 * `env` is the agent's, without `exported`, its token.
 */
async function runLogins(env: Record<string, string | undefined>, exported: string | undefined, exec: HealthExec, cwd: string): Promise<Record<string, string | undefined>> {
  const own: Record<string, string | undefined> = { ...Object.fromEntries(CLAUDE_LOGIN_ENV.map((k) => [k, env[k]])), [CLAUDE_TOKEN_ENV]: exported };
  if (platform() !== "linux" || !process.env.INVOCATION_ID) return own;
  const r = await exec(["systemctl", "--user", "show-environment"], { timeoutMs: 5_000, env, cwd });
  if (r.error || r.timedOut || r.status !== 0) return own;
  // A plain value stands as it is. One systemd had to quote ($'…') isn't read: the agent's own is most likely the same.
  return Object.fromEntries(CLAUDE_LOGIN_ENV.map((k) => {
    const v = new RegExp(`^${k}=(.+)$`, "m").exec(r.stdout)?.[1];
    return [k, v?.startsWith("$'") ? own[k] : v];
  }));
}

async function check(
  harness: string,
  cfg: HarnessConfig,
  req: Pick<HealthCheckRequest, "canary" | "canary_timeout_seconds">,
  o: { pathPrepend: string[]; workDir: string },
  deps: HealthDeps,
): Promise<HarnessHealthReport> {
  const exec = deps.exec ?? defaultHealthExec;
  const now = deps.now ?? Date.now;
  const base: HarnessHealthReport = { harness, state: "down", reason: null, bin: null, version: null, auth: "unknown", canary: "skipped", canary_ms: null };
  const found = (deps.findBin ?? findBin)(harness, cfg, o.pathPrepend);
  if (!found.bin) return { ...base, reason: `CLI not found (looked in ${found.searched.join(", ") || "nowhere"})` };
  base.bin = found.bin;
  const nodeBin = typeof cfg.node_bin === "string" ? expandPath(cfg.node_bin) : undefined;
  const env = { ...runEnv([...(nodeBin ? [dirname(nodeBin)] : []), ...o.pathPrepend]) };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.HUB_RUN_ID;
  // The same login a Claude run here gets (harness.ts), so the check speaks for the runs.
  const token = harness === "claude" ? (deps.claudeToken ?? usableClaudeToken)(now()) : undefined;
  const exported = takeClaudeToken(env);
  if (harness === "claude") {
    for (const [k, v] of Object.entries(await runLogins(env, exported, exec, o.workDir))) v ? (env[k] = v) : delete env[k];
    if (token) env[CLAUDE_TOKEN_ENV] = token.token;
  }

  const v = await exec([found.bin, "--version"], { timeoutMs: VERSION_TIMEOUT_MS, env, cwd: o.workDir });
  if (v.error || v.timedOut || v.status !== 0) {
    const why = v.error ?? (v.timedOut ? "timed out" : `exit ${v.status}: ${firstLine(v.stderr || v.stdout) || "no output"}`);
    return { ...base, reason: `${found.bin} --version failed (${why})` };
  }
  base.version = firstLine(v.stdout || v.stderr) || null;
  if (harness === "claude") {
    // Exits 1 when not logged in; the canary is what judges that. This only says when the login ends.
    const a = await exec([found.bin, "auth", "status"], { timeoutMs: VERSION_TIMEOUT_MS, env, cwd: o.workDir });
    const login = a.error || a.timedOut ? undefined : parseClaudeLogin(a.stdout);
    // Claude can't tell when a token ends; hub knows when it was saved. Only if Claude says it is using one (a key in the environment wins over it); when it didn't say, what the server knew stands.
    if (token && login?.method === "oauth_token") base.login = { method: "hub_token", expires_at: token.expires_at };
    else if (login?.expires_at && login.method === "claude.ai") {
      const t = await exec([found.bin, "auth", "status", "--text"], { timeoutMs: VERSION_TIMEOUT_MS, env, cwd: o.workDir });
      base.login = { ...login, ends_from: parseLoginStart(t.error || t.timedOut ? "" : t.stdout, login.expires_at, now()) };
    } else if (login) base.login = login;
  }

  const argv = req.canary ? canaryArgv(harness, found.bin, o.workDir) : undefined;
  if (!argv) return { ...base, state: "ok" };
  const start = now();
  const r = await exec(argv, { stdin: CANARY_PROMPT, timeoutMs: req.canary_timeout_seconds * 1000, env, cwd: o.workDir });
  const judged = judgeCanary(r, req.canary_timeout_seconds);
  return { ...base, ...judged, canary_ms: Math.max(0, now() - start) };
}

/** The whole check this node reports to POST /v1/health. Harnesses run one after another (canaries are cheap, not free). */
export async function runHealthCheck(
  req: HealthCheckRequest,
  o: { dataDir: string; agentVersion: string; harnesses: Record<string, HarnessConfig>; pathPrepend: string[] },
  deps: HealthDeps = {},
): Promise<HealthReport> {
  const workDir = join(o.dataDir, "health");
  mkdirSync(workDir, { recursive: true });
  const checks: HarnessHealthReport[] = [];
  for (const harness of req.harnesses) {
    const cfg = o.harnesses[harness];
    if (!cfg) {
      checks.push({ harness, state: "down", reason: "not in this node's harnesses (hub.yaml)", bin: null, version: null, auth: "unknown", canary: "skipped", canary_ms: null });
      continue;
    }
    try {
      checks.push(await checkHarness(harness, cfg, req, { pathPrepend: o.pathPrepend, workDir }, deps));
    } catch (err) {
      checks.push({ harness, state: "down", reason: `check failed: ${(err as Error).message}`, bin: null, version: null, auth: "unknown", canary: "skipped", canary_ms: null });
    }
  }
  return {
    trigger: req.trigger,
    agent_version: o.agentVersion,
    disk_free_gib: (deps.diskFree ?? diskFreeGib)(o.dataDir),
    checks,
  };
}

/** One line for the agent log. */
export function healthLogLine(r: HealthReport): string {
  const parts = r.checks.map((c) => `${c.harness}=${c.state}${c.reason ? ` (${c.reason})` : ""}`);
  return `health (${r.trigger}): ${parts.join(", ") || "no harnesses"}; disk ${r.disk_free_gib ?? "?"} GiB free`;
}

