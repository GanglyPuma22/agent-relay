/**
 * How each harness is started for a dispatched run: where its binary lives
 * on this node, and the argv/stdin/env for a profile. Prompts always go in
 * on stdin (no quoting or command-line length limits).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, normalize } from "node:path";
import { HARNESS_EFFORTS } from "../../config/schema.ts";
import type { JobSpec } from "../../shared/api.ts";
import { CLAUDE_TOKEN_ENV, takeClaudeToken } from "../../shared/claude-token.ts";
import { antigravityInvocation } from "./antigravity.ts";
import { approvalsDir } from "./approvals.ts";
import type { CodexJob } from "./codex-appserver.ts";
import type { HarnessPlan } from "./preflight.ts";
import { selfCommand } from "./procs.ts";
import { jsonMessage } from "./work.ts";
import { hubExecutableDir } from "../../shared/hub-exe.ts";
import { DEFERRED_TOOLS } from "./types.ts";
import { codexFamilyTemplate, isFamilyWord, newestOf } from "../../shared/model-family.ts";

/**
 * A Codex model family alias ("sol", "luna", "astra"): a bare lowercase word.
 * Codex itself refuses these (400), so the node resolves them to the newest
 * model of that family its Codex can serve.
 */
export function isModelFamily(model: string | null | undefined): model is string {
  return isFamilyWord(model);
}

/** The `models` array of `codex debug models` output, or undefined when it isn't one. */
function catalogModels(catalogJson: string): unknown[] | undefined {
  try {
    const models = (JSON.parse(catalogJson) as { models?: unknown } | null)?.models;
    return Array.isArray(models) ? models : undefined;
  } catch {
    return undefined;
  }
}

/** The listed slugs of a `codex debug models` catalog (hidden models left out), or undefined when it isn't one. */
export function codexCatalogSlugs(catalogJson: string): string[] | undefined {
  const models = catalogModels(catalogJson);
  if (!models) return undefined;
  const slugs: string[] = [];
  for (const m of models) {
    const slug = (m as { slug?: unknown })?.slug;
    const visibility = (m as { visibility?: unknown })?.visibility;
    if (typeof slug === "string" && (visibility === undefined || visibility === "list")) slugs.push(slug);
  }
  return slugs;
}

/**
 * The newest listed model of `family` in a `codex debug models` catalog:
 * slugs `gpt-<version>-<family>`, compared by number (the shared resolver in
 * shared/model-family.ts); hidden models and anything with another suffix
 * (previews, experiments) don't count.
 */
export function newestInFamily(catalogJson: string, family: string): string | undefined {
  const template = codexFamilyTemplate(family);
  const slugs = codexCatalogSlugs(catalogJson);
  return template && slugs ? newestOf(slugs, template) : undefined;
}

/** Resolves a family alias with this node's Codex (`codex debug models`); an error says why it couldn't. */
// A reply re-resolves the family, so it can land on a newer model than the run it continues.
// error_kind "model" only when the catalog loaded and lacks the family; a catalog that couldn't be listed or parsed
// is "other", so the server doesn't skip to the next model for what is a node problem.
export function resolveCodexFamily(
  bin: string,
  family: string,
  run?: (bin: string, args: string[]) => { status: number | null; stdout: string; error?: string },
  pathPrepend: string[] = [],
): { model?: string; error?: string; kind?: "model" | "other" } {
  const res = (run ?? catalogRunner(pathPrepend))(bin, ["debug", "models"]);
  if (res.status !== 0) {
    const why = res.error ?? (res.status === null ? "was killed or timed out" : `exited ${res.status}`);
    return { error: `couldn't list this node's Codex models (codex debug models: ${why})`, kind: "other" };
  }
  if (!catalogModels(res.stdout)) return { error: "couldn't read this node's Codex model list (codex debug models printed no models array)", kind: "other" };
  const model = newestInFamily(res.stdout, family);
  return model ? { model } : { error: `this node's Codex lists no "${family}" model`, kind: "model" };
}

function catalogRunner(pathPrepend: string[]) {
  return (b: string, args: string[]) => {
    const env = runEnv(pathPrepend);
    takeClaudeToken(env);
    const r = spawnSync(b, args, {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env,
    });
    return { status: r.status, stdout: r.stdout ?? "", error: r.error?.message };
  };
}

/** The job's effort if `harness`'s CLI takes it (the server already checked; this keeps odd values out of argv). */
function knownEffort(effort: string | null | undefined, harness: string): string | undefined {
  return effort && (HARNESS_EFFORTS[harness] ?? []).includes(effort as never) ? effort : undefined;
}

/** Last line of a run's final message when it stopped to ask something. */
export const NEEDS_INPUT_MARKER = "HUB_NEEDS_INPUT:";
/** Last line of a run's final message when the environment or a permission stopped it and there is nothing to decide. */
export const BLOCKED_MARKER = "HUB_BLOCKED:";

/** `ask`: the run's requester answers what would otherwise be refused (mode "ask"). */
export function runInstructions(id: string, ask = false): string {
  return [
    ask
      ? `This task was dispatched by hub (run ${id}) and runs unattended: nobody can answer questions while it runs.`
      : `This task was dispatched by hub (run ${id}) and runs unattended: nobody can answer questions or approve anything while it runs.`,
    ask
      ? "An action that needs approval is put to the run's requester, who allows or refuses it. Don't look for another way to do a refused action: do the rest of the task and say what was refused."
      : "Actions that need approval are denied automatically. Don't look for another way to do a refused action: do the rest of the task and say what was refused.",
    `If you cannot finish without a decision or information from the user, stop and end your final message with one line: ${NEEDS_INPUT_MARKER} <your question>`,
    `If the environment or a permission stopped the work (a missing tool, host, credential or access) and there is nothing to decide, end your final message with one line instead: ${BLOCKED_MARKER} <what is missing>. Don't report blocked work as done.`,
    `If your final message has to be JSON only, leave the line out and give the object a top-level "hub_blocked" (or "hub_needs_input") string with the same words. Leave that key out when nothing is missing.`,
    "Say in your final message what you actually did, and name anything you were asked for that you didn't do or couldn't check. If nothing you tried would run, the work is blocked, not done.",
    "The run ends when your turn ends: anything still running is stopped then, and nothing wakes you up afterwards. Don't schedule wake-ups or leave work in the background.",
    "Run commands in the foreground and wait for them, with a long enough timeout. For a job that outlasts one command (a cloud build, a deploy), start it in a mode that returns at once (such as a --no-wait flag) and poll it with foreground commands until it finishes. End your turn only when the work is done or you are stopping to report.",
  ].join("\n");
}

/** The question, when the final message ends with the needs-input line. */
export function parseNeedsInput(finalText: string | undefined): string | undefined {
  const m = parseFinalMarker(finalText);
  return m?.state === "needs_input" ? m.question : undefined;
}

/** What is missing, when the final message ends with the blocked line. */
export function parseBlocked(finalText: string | undefined): string | undefined {
  const m = parseFinalMarker(finalText);
  return m?.state === "blocked" ? m.question : undefined;
}

/** How much may follow the marker line (a closing sentence) before it no longer counts as the message's end. */
const MARKER_TRAILING_LINES = 3;
const MARKER_TRAILING_CHARS = 600;
/** A "hub_blocked" filled in to say that nothing is ("no gh login" does say something). */
const NOT_BLOCKED = /^((none|nothing|n\/?a|no|not blocked|not applicable|false|null|ok|-+) *([.!,;:(-].*)?$|no (blockers?|blocks?|problems?|questions?|issues?)\b|nothing (is |was )?(missing|blocked|needed)\b)/i;
const NO_PAYLOAD = /^(none|nothing|n\/?a|no|-+)[.!]?$/i;

/**
 * The state a final message ends with (HUB_BLOCKED or HUB_NEEDS_INPUT), with its payload. The line is
 * asked for as the last one, but agents add a closing sentence after it: it still counts with a few short
 * lines below. With text below, not in a code block, not `quoted`, and not when the next line carries the
 * sentence on in lower case: that is a run telling about the marker, not using it. "none" is no payload:
 * some agents fill the line in to say that nothing is missing.
 */
export function parseFinalMarker(finalText: string | undefined): { state: "needs_input" | "blocked"; question: string } | undefined {
  if (!finalText) return undefined;
  const json = jsonMessage(finalText);
  if (json) {
    for (const [key, state] of [["hub_blocked", "blocked"], ["hub_needs_input", "needs_input"]] as const) {
      const q = typeof json[key] === "string" ? json[key].trim() : "";
      if (q && !NOT_BLOCKED.test(q)) return { state, question: q };
    }
  }
  const lines = finalText.trimEnd().split(/\r?\n/);
  let below = 0;
  let chars = 0;
  for (let i = lines.length - 1; i >= 0 && below <= MARKER_TRAILING_LINES && chars <= MARKER_TRAILING_CHARS; i--) {
    const raw = lines[i]!.trim();
    if (!raw) continue;
    for (const [marker, state, empty] of [
      [BLOCKED_MARKER, "blocked", "(nothing said about what is missing)"],
      [NEEDS_INPUT_MARKER, "needs_input", "(no question given)"],
    ] as const) {
      const q = markerPayload(raw, marker, below > 0);
      if (q === undefined || NO_PAYLOAD.test(q)) continue;
      if (below > 0 && (/^(\t| {4})/.test(lines[i]!) || /^<.*>$/.test(q) || /^\s*[a-z]/.test(lines[i + 1] ?? "") || continuesQuote(lines, i))) return undefined;
      if (below > 0 && insideCodeBlock(lines, i)) return undefined;
      return { state, question: q || empty };
    }
    below++;
    chars += raw.length;
  }
  return undefined;
}

/** Whether line `i` belongs to a quote above it that no empty line has ended (Markdown needs no `>` on such a line). */
function continuesQuote(lines: string[], i: number): boolean {
  while (i > 0 && lines[i - 1]!.trim()) if (/^\s*>/.test(lines[--i]!)) return true;
  return false;
}

/** Whether line `i` stands in a code block, fenced or in HTML. A fence is closed by one of the same character, at least as long, with nothing after it. */
function insideCodeBlock(lines: string[], i: number): boolean {
  let open: string | undefined;
  let quoted = false;
  for (const l of lines.slice(0, i)) {
    // One in a quote ends with the quote.
    if (quoted && !/^\s*>/.test(l)) open = undefined;
    if (open === undefined) quoted = false;
    // One may open behind a list bullet or a quote mark.
    const m = /^((?:\s*(?:[-*+>]|\d+[.)]))*)\s*(`{3,}|~{3,})(.*)$/.exec(l);
    if (!m) continue;
    const [, bullet, fence, rest] = m as unknown as [string, string, string, string];
    if (open === undefined) {
      // Backticks after a backtick fence make it inline code.
      if (fence[0] === "~" || !rest.includes("`")) [open, quoted] = [fence, bullet.includes(">")];
    } else if (fence[0] === open[0] && fence.length >= open.length && !rest.trim() && !(quoted ? /[-*+\d]/ : /[-*+>\d]/).test(bullet)) open = undefined;
  }
  const above = lines.slice(0, i).join("\n");
  return open !== undefined || ["pre", "code", "samp", "blockquote"].some((tag) => above.toLowerCase().lastIndexOf(`<${tag}`) > above.toLowerCase().lastIndexOf(`</${tag}`));
}

function markerPayload(line: string, marker: string, textBelow: boolean): string | undefined {
  // Markdown around the whole line goes; a mark that closes something inside the question stays (allow `cmd`).
  const lead = /^[*_`]+/.exec(line)?.[0] ?? "";
  if (textBelow && lead.includes("`")) return undefined;
  // Only the closing twin of what opened the line (`**` … `**`), so `**… allow \`make test\`**` keeps its code mark.
  const twin = [...lead].reverse().join("");
  const bare = lead ? (line.endsWith(twin) && line.length >= lead.length * 2 ? line.slice(lead.length, -twin.length) : line.slice(lead.length)) : line;
  return bare.startsWith(marker) ? bare.slice(marker.length).trim() : undefined;
}

/** "~", "%USERPROFILE%", "%LOCALAPPDATA%" and "%APPDATA%" in a configured path. */
export function expandPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = value;
  if (out === "~") out = homedir();
  else if (out.startsWith("~/") || out.startsWith("~\\")) out = homedir() + out.slice(1);
  return out.replace(/%(USERPROFILE|LOCALAPPDATA|APPDATA)%/gi, (_, name: string) => env[name.toUpperCase()] ?? homedir());
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(dir, d.name));
  } catch {
    return [];
  }
}

function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Binaries the Windows desktop apps bundle, newest first. The Claude app
 * keeps one claude-code/<version>/ dir per CLI version (MSIX installs under
 * its virtualized AppData); the ChatGPT/Codex app keeps codex.exe under a
 * hashed dir that changes with each update.
 */
export function windowsBundled(name: "claude" | "codex" | "antigravity", env: NodeJS.ProcessEnv): string[] {
  const local = env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  if (name === "antigravity") {
    const bin = join(local, "agy", "bin", "agy.exe");
    return existsSync(bin) ? [bin] : [];
  }
  const roaming = env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  if (name === "claude") {
    const roots = [join(roaming, "Claude", "claude-code")];
    for (const pkg of subdirs(join(local, "Packages"))) {
      if (/[\\/]Claude_[^\\/]+$/.test(pkg)) roots.push(join(pkg, "LocalCache", "Roaming", "Claude", "claude-code"));
    }
    // Newer desktop app layout (seen 2026-11): %LOCALAPPDATA%\Claude-Data\claude_<id>\claude-code\<version>\<hash>\claude.exe.
    // The path changes with every app update, so a pinned hub.yaml bin goes stale; discover it instead.
    for (const data of subdirs(join(local, "Claude-Data"))) {
      if (/[\\/]claude_[^\\/]+$/.test(data)) roots.push(join(data, "claude-code"));
    }
    const found: { path: string; version: string }[] = [];
    for (const root of roots) {
      for (const dir of subdirs(root)) {
        const version = dir.split(/[\\/]/).pop()!;
        const exe = join(dir, "claude.exe");
        if (existsSync(exe)) found.push({ path: exe, version });
        for (const sub of subdirs(dir)) {
          const nested = join(sub, "claude.exe");
          if (existsSync(nested)) found.push({ path: nested, version });
        }
      }
    }
    return found.sort((a, b) => compareVersions(b.version, a.version)).map((f) => f.path);
  }
  const found: string[] = [];
  const root = join(local, "OpenAI", "Codex", "bin");
  for (const candidate of [join(root, "codex.exe"), ...subdirs(root).map((d) => join(d, "codex.exe"))]) {
    if (existsSync(candidate)) found.push(candidate);
  }
  return found.sort((a, b) => mtime(b) - mtime(a));
}

/**
 * The executable for a claude/codex run on this node. `configured` is the
 * harness's `bin` from hub.yaml: an absolute path is used as is; a bare name
 * is looked up on PATH, then in the usual per-user install dirs, then (on
 * Windows) in the desktop apps' bundles.
 */
export function resolveHarnessBin(
  harness: "claude" | "codex" | "antigravity",
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  pathPrepend: string[] = [],
): { bin?: string; searched: string[] } {
  const win = platform() === "win32";
  const executable = harness === "antigravity" ? "agy" : harness;
  const name = configured ? expandPath(configured, env) : win ? `${executable}.exe` : executable;
  if (isAbsolute(name) || /[\\/]/.test(name)) {
    return existsSync(name) ? { bin: name, searched: [name] } : { searched: [name] };
  }
  const searched = ["PATH"];
  const onPath = Bun.which(name, { PATH: runPath(env.PATH, pathPrepend, env) ?? "" });
  if (onPath) return { bin: onPath, searched };
  const exe = win && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;
  const userDirs = [join(homedir(), ".local", "bin", exe)];
  if (!win) userDirs.push(join(homedir(), ".npm-global", "bin", exe));
  for (const p of userDirs) {
    searched.push(p);
    if (existsSync(p)) return { bin: p, searched };
  }
  if (win) {
    const bundled = windowsBundled(harness, env);
    searched.push(`${harness} desktop app bundle`);
    if (bundled[0]) return { bin: bundled[0], searched };
  }
  return { searched };
}

/**
 * PATH for a run. `prepend` (hub.yaml run_path) goes first, as absolute dirs:
 * ~ and %VARS% are expanded here, on the node, and an entry still relative
 * after that is dropped. On Linux the agent runs under systemd's bare PATH,
 * so the user's own tool dirs (~/.local/bin, bun, the newest nvm node, pnpm,
 * cargo) come next when they exist. Windows task PATHs are already the user's.
 */
export function runPath(current: string | undefined, prepend: string[] = [], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const first = prepend.map((d) => expandPath(d.trim(), env)).filter((d) => d && isAbsolute(d)).map((d) => normalize(d));
  const rest = platform() === "win32" ? (current ? [current] : []) : [...userToolDirs(current), ...(current ? [current] : [])];
  return [...new Set([...first, ...rest])].join(delimiter) || undefined;
}

/**
 * This process's environment with a run's PATH: one PATH key only (Windows env names ignore case,
 * and a copied Windows environment spells it `Path`). The hub executable's own folder is appended
 * last, so `hub` (hub.exe next to hubw.exe on Windows) resolves inside every run without
 * changing which of the user's own tools win.
 */
export function runEnv(pathPrepend: string[] = [], base: NodeJS.ProcessEnv = process.env, hubDir: string | undefined = hubExecutableDir()): Record<string, string | undefined> {
  const pathKey = Object.keys(base).find((k) => k.toUpperCase() === "PATH");
  const current = pathKey === undefined ? undefined : base[pathKey];
  let path = runPath(current, pathPrepend, base);
  if (hubDir && !(path ?? "").split(delimiter).includes(hubDir)) path = path ? `${path}${delimiter}${hubDir}` : hubDir;
  const env: Record<string, string | undefined> = { ...base, PATH: path };
  for (const k of Object.keys(env)) if (k !== "PATH" && k.toUpperCase() === "PATH") delete env[k];
  return env;
}

function userToolDirs(current: string | undefined): string[] {
  const have = new Set((current ?? "").split(delimiter).filter(Boolean));
  const home = homedir();
  const nvm = subdirs(join(home, ".nvm", "versions", "node"))
    .map((d) => ({ d, v: d.split("/").pop()!.replace(/^v/, "") }))
    .sort((a, b) => compareVersions(b.v, a.v))[0];
  return [join(home, ".local", "bin"), join(home, ".bun", "bin"), nvm && join(nvm.d, "bin"), join(home, ".local", "share", "pnpm"), join(home, ".cargo", "bin")]
    .filter((d): d is string => Boolean(d) && existsSync(d!) && !have.has(d!));
}

/**
 * argv that runs hub as a hook of the harness. On Windows the supervisor is hubw.exe (no console),
 * and a hook's answer is its stdout: the console build next to it is the one to start.
 */
export function hookSelf(self: string[] = selfCommand(), os: NodeJS.Platform = platform(), exists: (path: string) => boolean = existsSync): string[] {
  const [exe, ...rest] = self;
  if (os === "win32" && /^hubw\.exe$/i.test(basename(exe!.replaceAll("\\", "/")))) {
    const cli = `${exe!.slice(0, -"hubw.exe".length)}hub.exe`;
    if (exists(cli)) return [cli, ...rest];
  }
  return [exe!, ...rest];
}

export interface Invocation {
  argv: string[];
  stdin: string;
  env: Record<string, string | undefined>;
  /** Codex in mode "ask": argv starts `codex app-server`, and the prompt goes in as a turn, not on stdin (codex-appserver.ts). */
  appServer?: CodexJob;
}

/** argv/stdin/env to run `job` headless with the claude or codex CLI. */
export function buildInvocation(
  job: JobSpec,
  opts: {
    bin: string;
    cwd: string;
    spoolDir: string;
    sessionId: string;
    /** From the preflight: permission rules, extra dirs, sandbox (runs from before `--path` existed have none). */
    plan?: HarnessPlan;
    /** What the run may touch, told to the model up front. */
    accessNote?: string;
    /** hub.yaml nodes.<node>.run_path: directories put first on the run's PATH. */
    pathPrepend?: string[];
    /** argv that runs this hub binary, for the --ask hook; tests pass a fixed one. */
    hookCommand?: string[];
    /** This machine's saved Claude token (shared/claude-token.ts); only a Claude run gets it. */
    claudeToken?: string;
  },
): Invocation {
  const env: Record<string, string | undefined> = { ...runEnv(opts.pathPrepend), HUB_RUN_ID: job.id };
  // The hub CLI the run starts reads this and refuses everything but a research run's read commands (main.ts).
  if (job.profile === "research") env.HUB_RUN_PROFILE = "research";
  else delete env.HUB_RUN_PROFILE;
  // A harness started from inside a Claude Code session would otherwise think it's nested.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  // Claude's own, also when someone exported one for the whole machine: no other harness has a use for it.
  const exported = takeClaudeToken(env);
  if (job.harness === "antigravity") {
    if (!opts.plan) throw new Error("Antigravity requires preflight");
    return antigravityInvocation(job, { ...opts, plan: opts.plan, env, instructions: [runInstructions(job.id), opts.accessNote].filter(Boolean).join("\n\n") });
  }
  if (job.harness === "claude") {
    // A reply continues the session in place (--resume keeps the session id; verified on 2.1.282).
    const session = job.resume
      ? ["--resume", job.resume.native_id]
      : ["--session-id", opts.sessionId, "--name", `hub ${job.id}: ${job.title}`.slice(0, 120)];
    const argv = [
      opts.bin,
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      ...session,
      // Verified on 2.1.282: "manual" allows reads and denies edits/Bash;
      // "acceptEdits" allows edits inside cwd; "auto" has Claude's reviewer
      // decide each action; "none" denies anything that would prompt instead
      // of hanging. The plan's allow rules are what runs unattended.
      "--permission-mode",
      opts.plan?.permissionMode ?? (job.profile === "edit" ? "acceptEdits" : "manual"),
      "--permission-prompts",
      "none",
      // What the env below doesn't remove: tools that only act after the turn has ended.
      "--disallowedTools",
      DEFERRED_TOOLS.join(","),
      "--append-system-prompt",
      [runInstructions(job.id, opts.plan?.ask), opts.accessNote].filter(Boolean).join("\n\n"),
    ];
    // The run ends with the turn, so no background shells, wake-ups or cron (they'd be killed, or never
    // fire), and a foreground command may run nearly as long as the run: 5 minutes short of its
    // timeout, so a command that hits its own limit still leaves time to report. Verified on 2.1.285.
    env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
    env.CLAUDE_CODE_DISABLE_CRON = "1";
    env.BASH_MAX_TIMEOUT_MS = String(Math.max(120_000, job.timeout_seconds * 1000 - 300_000));
    const token = opts.claudeToken ?? exported;
    if (token) env[CLAUDE_TOKEN_ENV] = token;
    if (opts.plan) {
      for (const d of opts.plan.addDirs) argv.push("--add-dir", d);
      const settings: Record<string, unknown> = { permissions: { allow: opts.plan.allow, deny: opts.plan.deny } };
      if (opts.plan.sandbox) {
        // Sandboxed commands run unattended whatever they are, and would inherit Claude's environment.
        const hideToken = env[CLAUDE_TOKEN_ENV] !== undefined && opts.plan.sandbox.enabled === true;
        settings.sandbox = hideToken ? { ...opts.plan.sandbox, credentials: { envVars: [{ name: CLAUDE_TOKEN_ENV, mode: "deny" }] } } : opts.plan.sandbox;
      }
      if (opts.plan.ask) {
        // --ask: Claude runs this hook where it would otherwise refuse for want of an answer; it waits
        // in the spool for the requester's (approvals.ts). Exec form: no shell, so no quoting, on any OS.
        // The supervisor answers every question, so the hook's own limit is the run's.
        const [command, ...first] = opts.hookCommand ?? hookSelf();
        const hook = (timeout: number) => ({
          type: "command",
          command,
          args: [...first, "_approve-hook", approvalsDir(opts.spoolDir), "--wait", String(job.timeout_seconds)],
          timeout,
        });
        settings.hooks = {
          PermissionRequest: [{ hooks: [hook(job.timeout_seconds + 30)] }],
          // A command that asks to leave the sandbox is always a question, whatever the allow rules say.
          ...(opts.plan.askOutsideSandbox ? { PreToolUse: [{ matcher: "Bash", hooks: [hook(30)] }] } : {}),
        };
      }
      const file = join(opts.spoolDir, "claude-settings.json");
      writeFileSync(file, JSON.stringify(settings, null, 2));
      argv.push("--settings", file);
    }
    if (job.model) argv.push("--model", job.model);
    const effort = knownEffort(job.effort, "claude");
    if (effort) argv.push("--effort", effort);
    return { argv, stdin: job.prompt, env };
  }
  if (job.harness === "codex") {
    const sandbox = job.profile === "edit" ? "workspace-write" : "read-only";
    // Mode "ask" runs through `codex app-server`: the thread's sandbox, approval policy and
    // reviewer are set when it starts, the prompt is a turn, and what the sandbox blocks is put to the requester.
    const ask = opts.plan?.ask === true;
    // `exec resume` has no -s/-C: the sandbox goes in as config (enforced on the resumed turn)
    // and the cwd is the spawn cwd.
    // --ignore-rules: the user's own exec rules (~/.codex/rules) let a matching command run outside the
    // sandbox with no approval, in a read run too. A hub run gets what hub gave it, nothing more.
    // app-server has no such switch, which is why ask mode on Codex is opt-in per node.
    const argv = ask
      ? [opts.bin, "app-server"]
      : job.resume
        ? [opts.bin, "exec", "resume", "--json", "--skip-git-repo-check", "--ignore-rules", "-c", `sandbox_mode="${sandbox}"`]
        : [opts.bin, "exec", "--json", "--skip-git-repo-check", "--ignore-rules", "-C", opts.cwd, "-s", sandbox];
    // --auto (edit runs): Codex asks before a blocked command and its reviewer answers. Set as config:
    // `exec resume` has no --approve-for-me, and that flag can't be combined with -s.
    // In ask mode the approval policy and the reviewer are thread settings, and the final message is an event.
    if (!ask) {
      if (opts.plan?.codexAuto && sandbox === "workspace-write") argv.push("-c", 'approval_policy="on-request"', "-c", 'approvals_reviewer="auto_review"');
      else argv.push("-c", 'approval_policy="never"');
      argv.push("-o", join(opts.spoolDir, "final.md"));
    }
    const roots = [...(opts.plan?.codexWritableRoots ?? [])];
    if (opts.plan && sandbox === "workspace-write" && process.platform !== "win32") {
      // workspace-write also allows /tmp and $TMPDIR by default; give the run its own temp dir instead.
      const tmp = join(opts.spoolDir, "tmp");
      mkdirSync(tmp, { recursive: true });
      env.TMPDIR = tmp;
      roots.push(tmp);
      argv.push("-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true");
    }
    if (roots.length) {
      // A TOML inline array; JSON string escaping is valid TOML basic-string escaping.
      argv.push("-c", `sandbox_workspace_write.writable_roots=[${roots.map((r) => JSON.stringify(r)).join(",")}]`);
    }
    // Said either way: left out, the user's own config.toml could turn the network on inside the sandbox.
    argv.push("-c", `sandbox_workspace_write.network_access=${opts.plan?.codexNetwork ? "true" : "false"}`);
    const effort = knownEffort(job.effort, "codex");
    const text = `${job.prompt}\n\n---\n${[runInstructions(job.id, ask), opts.accessNote].filter(Boolean).join("\n\n")}\n`;
    if (ask) {
      return {
        argv,
        stdin: "",
        env,
        appServer: { cwd: opts.cwd, prompt: text, sandbox, ...(job.model ? { model: job.model } : {}), ...(effort ? { effort } : {}), ...(job.resume ? { resumeThreadId: job.resume.native_id } : {}) },
      };
    }
    if (job.model) argv.push("-m", job.model);
    if (effort) argv.push("-c", `model_reasoning_effort="${effort}"`);
    if (job.resume) argv.push(job.resume.native_id);
    argv.push("-");
    return { argv, stdin: text, env };
  }
  throw new Error(`no CLI invocation for harness ${job.harness}`);
}
