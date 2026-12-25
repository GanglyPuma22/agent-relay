/**
 * What a claude/codex run may touch, worked out on the node before
 * any model starts. The preflight resolves the requested paths for real
 * (symlinks included), checks them against this node's path_roots and the
 * protected paths, records the git state of the original checkout, prepares
 * the working directory (a fresh worktree, the directory itself, or scratch),
 * and turns all of that into a plan the harness is started with.
 *
 * What is enforced, and by what, is spelled out in `Preflight.isolation`:
 *   - os_enforced: an OS sandbox limits writes (codex on Linux: Landlock;
 *     claude on Linux: bubblewrap, when bwrap and socat are installed);
 *   - read_only_os: an OS sandbox forbids writes (codex read runs on Linux);
 *   - policy_only: the harness's permission rules decide; a command they let
 *     through (a test, a build) can still write wherever the user can.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import type { GitState, JobAccess, JobSpec, Preflight, PreflightCode, RunMode } from "../../shared/api.ts";
import { antigravityCommandProblem, antigravityWorkspaceProblem } from "./antigravity.ts";
import { expandPath } from "./harness.ts";
import { CHECKOUT_TIMEOUT_MS } from "./spool.ts";

/** Never a run's target, never readable through the harness's file tools, and denied to the OS sandbox. */
export const BUILTIN_PROTECTED_PATHS = [
  "~/.keys",
  "~/.gemini/config",
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.config/hub",
  "~/.local/share/hub",
  "~/.claude/.credentials.json",
  "~/.codex/auth.json",
  "~/.openclaw/openclaw.json",
  "~/.openclaw/credentials",
  "~/.git-credentials",
  "%APPDATA%/hub",
  "%LOCALAPPDATA%/hub",
];

/** GitHub login: readable only with --publish (git push and gh use it). */
export const GITHUB_CREDENTIALS = ["~/.config/gh", "%APPDATA%/GitHub CLI"];

/** Commands a run may use unattended, by profile (Claude permission-rule prefixes). */
const GIT_READ = ["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "grep", "describe", "remote -v", "stash list", "worktree list", "merge-base"];
/** `git branch` only in listing forms: `git branch -D/-f/-m` would change the original's branches. */
const GIT_BRANCH_READ = ["git branch", "git branch -a", "git branch -r", "git branch -v", "git branch -vv", "git branch --show-current", "git branch --list *", "git branch --contains *"];
/**
 * Worktree-local writes. Not `stash` (refs/stash is shared with the original checkout, so a run
 * could pop or drop the user's stashes), `branch -D/-f`, `update-ref`, `worktree`, or `clean`.
 */
const GIT_WRITE = ["add", "commit", "checkout", "switch", "restore", "fetch", "merge", "rebase", "cherry-pick", "reset", "rm", "mv", "apply", "clone"];
const GH_READ = ["pr view", "pr diff", "pr list", "pr checks", "pr status", "issue view", "issue list", "repo view", "run list", "run view"];
/**
 * What the machine is and what's installed: allowed in every Claude run. Each entry is a whole command,
 * not a prefix, unless every argument it takes is harmless. Read deny rules don't bind Bash, so a prefix
 * like `date *` would let `date -f <file>` print a protected file, and `ps *` would let `ps e` print other
 * processes' environments. File contents stay with the Read tool, which the deny rules do cover.
 * Process lists name the programs only: `ps aux` and `ps -ef` print every process's arguments, and
 * a key passed on some other command line is not this run's to read.
 */
const INSPECT_COMMANDS = [
  "hostname",
  "hostname -f",
  "hostname -s",
  "whoami",
  "id",
  "date",
  "date -u",
  "uptime",
  "nproc",
  "arch",
  "uname",
  "uname *",
  "lscpu",
  "lsblk",
  "df",
  "df -h",
  "free",
  "free -h",
  "free -m",
  "ps",
  "ps -e",
  "ps -eo pid,comm",
  "ps -eo pid,ppid,comm,etime",
  "lsb_release -a",
  "cat /etc/os-release",
  "nvidia-smi",
  "which *",
  "command -v *",
  "type *",
];
/**
 * `<tool> --version` for these, and nothing else of them. Not yarn or pnpm: they hand over to the
 * copy the project names (`yarnPath` in .yarnrc.yml is a script in the repo), so even their version
 * check can run the repo's code.
 */
const VERSION_TOOLS = [
  "node", "npm", "npx", "bun", "deno", "python", "python3", "pip", "pip3", "uv", "git", "gh", "codex", "claude", "hub",
  "go", "cargo", "rustc", "java", "docker", "make", "gcc", "cmake", "curl", "jq", "rg", "tailscale", "pio", "openclaw",
];
/** The same for Claude's PowerShell tool (Windows): whole commands only. */
const INSPECT_POWERSHELL = ["hostname", "whoami", "Get-Date", "Get-Location", "$PSVersionTable", "Get-Process", "Get-PSDrive", "nvidia-smi"];
const TEST_COMMANDS = [
  "python3 -m pytest",
  "python -m pytest",
  "pytest",
  "uv run pytest",
  "python3 -m unittest",
  "npm test",
  "npm run test",
  "npm run lint",
  "npm run build",
  "npm run typecheck",
  "bun test",
  "bun run test",
  "bun run typecheck",
  "pnpm test",
  "go test",
  "cargo test",
  "make test",
];
const PUBLISH_COMMANDS = ["git push", "gh pr comment", "gh pr edit", "gh pr create", "gh pr review"];
/**
 * A research run's look at Hub's own index, with the node's own hub login (which the run can't read; the
 * hub CLI does). Only these read subcommands: not `hub d`/`runs`/`note`/`quota`/`admin` or anything else.
 * `hub show --raw` is the original, unredacted transcript and `--out` writes a file, so both are denied.
 */
const RESEARCH_HUB_COMMANDS = ["hub search", "hub show", "hub ask"];
const RESEARCH_HUB_DENY = ["hub *--raw*", "hub *--out*"];
/**
 * Git state a worktree shares with the original checkout (stashes, branches, refs, other worktrees):
 * denied in every mode, so auto mode's reviewer can't approve dropping the user's work either.
 */
const SHARED_GIT_DENY = [
  "git stash drop",
  "git stash pop",
  "git stash clear",
  "git branch -d",
  "git branch -D",
  "git branch --delete",
  "git branch -f",
  "git branch --force",
  "git branch -m",
  "git branch -M",
  "git branch --move",
  "git update-ref",
  "git worktree remove",
  "git worktree prune",
  "git reflog expire",
  "git gc",
];
/**
 * An --in-place run works on the user's own checkout, uncommitted work and all: only git writes
 * that can't throw that work away, and the ones that can are denied in every mode.
 */
const GIT_WRITE_IN_PLACE = ["add", "commit", "fetch", "apply"];
const IN_PLACE_GIT_DENY = ["git reset", "git checkout", "git switch", "git restore", "git clean", "git stash", "git rebase", "git merge", "git cherry-pick", "git rm", "git mv", "git pull", "git am"];
/** Denied even with --publish: nobody asked a run to merge, release or delete. */
const NEVER_COMMANDS = ["gh pr merge", "gh release", "gh repo delete", "gh repo edit", "gh secret", "gh auth", "gh api", "git push ."];

/**
 * What hub denies in every mode, as Claude deny rules (`Bash(git push*)`): never-commands and shared git
 * state always, publishing unless the run may, and the destructive git writes of an in-place run.
 */
function neverDeny(strategy: Preflight["strategy"], publish: boolean): string[] {
  return [
    ...NEVER_COMMANDS.map((x) => `Bash(${x}*)`),
    ...SHARED_GIT_DENY.map((x) => `Bash(${x}*)`),
    ...(strategy === "in_place" ? IN_PLACE_GIT_DENY.map((x) => `Bash(${x}*)`) : []),
    ...(!publish ? PUBLISH_COMMANDS.map((x) => `Bash(${x}*)`) : []),
  ];
}

export interface HarnessPlan {
  antigravity?: { protected: string[]; reads: string[]; readonly: string[]; commands: string[] };
  /** Claude: --add-dir entries (file-tool access beyond the cwd). */
  addDirs: string[];
  /** Claude permission rules. */
  allow: string[];
  deny: string[];
  /** Claude: --permission-mode. */
  permissionMode: "manual" | "acceptEdits" | "auto";
  /** Claude: the OS sandbox settings, when the sandbox is used. */
  sandbox: Record<string, unknown> | null;
  /** Codex: extra writable roots and network. */
  codexWritableRoots: string[];
  codexNetwork: boolean;
  /** Codex: approval requests go to its reviewer instead of being refused (--auto, edit runs). */
  codexAuto: boolean;
  /** Codex --ask: places a command the requester may not be asked to allow can't name or run from (protected places; the original checkout and read-only paths). */
  codexProtected: string[];
  codexReadonly: string[];
  /**
   * What would be refused for want of an answer is put to the requester (--ask; see approvals.ts).
   * Claude: through its permission hook. Codex: through `codex app-server` (codex-appserver.ts), and
   * `deny` then only lists what the relay refuses on the node, since Codex takes no deny rules.
   */
  ask: boolean;
  /** Claude, --ask with the OS sandbox: a command may ask to run outside it, and that always goes to the requester. */
  askOutsideSandbox: boolean;
}

export interface PreparedRun {
  preflight: Preflight;
  plan: HarnessPlan;
  cwd?: string;
  branch?: string;
}

/**
 * The file text with every string's contents and every comment blanked to spaces (same length; quote
 * characters and newlines stay), so what is left is only the code. Undefined: a string is never closed.
 */
function maskRules(text: string): string | undefined {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "#") {
      for (; i < text.length && text[i] !== "\n"; i++) out += text[i] === "\r" ? "\r" : " ";
      if (i < text.length) out += "\n";
    } else if (ch === '"' || ch === "'") {
      out += ch;
      let closed = false;
      for (i++; i < text.length; i++) {
        const c = text[i]!;
        if (c === "\\") {
          out += i + 1 < text.length && text[i + 1] === "\n" ? " \n" : "  ";
          i++;
        } else if (c === ch) {
          out += c;
          closed = true;
          break;
        } else out += c === "\n" ? "\n" : " ";
      }
      if (!closed) return undefined;
    } else out += ch;
  }
  return out;
}

/**
 * How many rules in one rules file allow commands or hosts, or why the file can't be read (a phrase for the
 * refusal). Calls like prefix_rule(pattern=[...], decision="allow") and network_rule(host=..., decision="allow");
 * no decision means allow. Comments
 * and strings are blanked first, so only a rule's own `decision=` argument counts.
 */
function countAllowRules(text: string): number | string {
  const masked = maskRules(text);
  if (masked === undefined) return "isn't in a form hub can read (a string is not closed)";
  const start = /(prefix_rule|network_rule|host_executable)\s*\(/y;
  let allows = 0;
  let pos = 0;
  for (;;) {
    while (pos < masked.length && /\s/.test(masked[pos]!)) pos++;
    if (pos >= masked.length) return allows;
    start.lastIndex = pos;
    const m = start.exec(masked);
    // Anything but a rule call is text hub can't tell the effect of.
    if (!m || (pos > 0 && /\w/.test(masked[pos - 1]!))) return "isn't in a form hub can read (prefix_rule(...) lines)";
    const open = pos + m[0].length;
    let depth = 1;
    let end = open;
    for (; end < masked.length && depth > 0; end++) {
      if (masked[end] === "(") depth++;
      else if (masked[end] === ")") depth--;
    }
    if (depth > 0) return "isn't in a form hub can read (a rule is cut off)";
    // host_executable only names where a program lives: it allows nothing. A network rule allows a host.
    if (m[1] === "prefix_rule" || m[1] === "network_rule") {
      const call = masked.slice(open, end - 1);
      const d = /\bdecision\s*=\s*(["'])/.exec(call);
      if (d) {
        const from = open + d.index + d[0].length;
        const value = text.slice(from, masked.indexOf(d[1]!, from));
        if (value === "allow") allows++;
        else if (value !== "prompt" && value !== "forbidden") return `isn't in a form hub can read (unknown decision "${value}")`;
      } else allows++;
    }
    pos = end;
  }
}

/** Where Codex keeps its system layer. */
function codexSystemDir(): string {
  return platform() === "win32" ? join(process.env.ProgramData ?? "C:\\ProgramData", "OpenAI", "Codex") : "/etc/codex";
}

/** `.codex/` in each project folder and in every folder above it. */
function projectCodexDirs(projects: string[]): string[] {
  const dirs: string[] = [];
  for (const project of projects) {
    for (let at = resolve(project); ; at = resolve(at, "..")) {
      dirs.push(join(at, ".codex"));
      if (resolve(at, "..") === at) break;
    }
  }
  return dirs;
}

/**
 * Why a Codex ask run can't start on a node whose Codex home has exec rules that allow commands or hosts, or
 * undefined when it can. `codex app-server` loads the `rules/*.rules` of every config layer and has no switch to ignore
 * them, and a command an allow rule matches runs outside the sandbox with no question, so the
 * run could not be made to ask for it. Files that can't be read or understood count as a refusal.
 */
export function codexRulesProblem(home: string, projects: string[] = []): string | undefined {
  // Codex reads rules from every config layer: its home, the system's, and `.codex/` in the project
  // folder and the folders above it. hub can't tell which project layers Codex trusts, so all count.
  const dirs = [join(home, "rules"), join(codexSystemDir(), "rules"), ...projectCodexDirs(projects).map((d) => join(d, "rules"))];
  const found: string[] = [];
  for (const dir of [...new Set(dirs)]) {
    let names: string[];
    try {
      names = readdirSync(dir).filter((n) => n.endsWith(".rules")).sort();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return `${dir} can't be read (${(err as Error).message})`;
    }
    for (const name of names) {
      const file = join(dir, name);
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (err) {
        return `${file} can't be read (${(err as Error).message})`;
      }
      const read = countAllowRules(text);
      if (typeof read === "string") return `${file} ${read}, so it can't tell what it allows`;
      if (read) found.push(`${read} in ${file}`);
    }
  }
  if (!found.length) return undefined;
  const total = found.reduce((n, f) => n + Number(f.split(" ")[0]), 0);
  return `this node's Codex has ${total} exec rule${total === 1 ? "" : "s"} that allow commands or hosts (${found.join("; ")}); codex app-server loads them and can't be told to ignore them, so a command one of them matches runs outside the sandbox with no question and an ask run can't be made to ask for it. Move those rules out, or send the run without --ask`;
}

/** Codex plugin hook files are searched this deep, and this many directory entries at most. */
const PLUGIN_WALK_DEPTH = 6;
const PLUGIN_WALK_ENTRIES = 20_000;

/**
 * Why a Codex ask run can't start on a node where a Codex config layer mentions a PermissionRequest
 * hook, or undefined when none does. Codex resolves that hook before it asks its client, so a hook
 * that answers "allow" means hub is never asked; hub can't tell what a hook does, so any mention
 * refuses. Plain text search over the config files of every layer (home, system and managed files,
 * `.codex/` of the project and the folders above it) and over every JSON, TOML and YAML file of every
 * plugin: a plugin's manifest can declare hooks inline or point at a file of any name.
 */
export function codexHooksProblem(home: string, projects: string[] = []): string | undefined {
  const system = codexSystemDir();
  const files = [join(home, "config.toml"), join(home, "hooks.json")];
  // The system layer also holds the managed files, which can declare hooks.
  for (const n of ["config.toml", "hooks.json", "requirements.toml", "managed_config.toml"]) files.push(join(system, n));
  for (const d of projectCodexDirs(projects)) files.push(join(d, "config.toml"), join(d, "hooks.json"));
  const plugins = join(home, "plugins");
  const walk: string[] = [];
  let visited = 0;
  const queue: [string, number][] = [[plugins, 0]];
  while (queue.length) {
    const [dir, depth] = queue.shift()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return `${dir} can't be read (${(err as Error).message}), so hub can't tell whether a plugin has a PermissionRequest hook`;
    }
    for (const e of entries) {
      if (++visited > PLUGIN_WALK_ENTRIES) return `${plugins} is too large to check for a PermissionRequest hook (more than ${PLUGIN_WALK_ENTRIES} entries); a Codex PermissionRequest hook answers before hub is asked, so hub can't start an ask run`;
      if (e.isDirectory()) {
        if (depth < PLUGIN_WALK_DEPTH) queue.push([join(dir, e.name), depth + 1]);
      } else if (/\.(json|toml|ya?ml)$/i.test(e.name)) walk.push(join(dir, e.name));
    }
  }
  for (const file of [...new Set([...files, ...walk])]) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return `${file} can't be read (${(err as Error).message}), so hub can't tell whether it has a PermissionRequest hook`;
    }
    // A commented-out mention in a TOML file isn't a hook.
    if (file.endsWith(".toml")) text = text.split(/\r?\n/).map(tomlWithoutComment).join("\n");
    if (text.includes("PermissionRequest")) {
      return `${file} mentions a PermissionRequest hook; Codex runs it before it asks hub, so a hook that allows a command means hub is never asked. Remove or disable the hook, or send the run without --ask`;
    }
  }
  return undefined;
}

/** One TOML line without its comment: a `#` outside a quoted string starts one. */
function tomlWithoutComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

/** Everything in the node's Codex configuration that could answer an approval before hub is asked. */
export function codexAskProblems(home: string, projects: string[]): string[] {
  return [codexRulesProblem(home, projects), codexHooksProblem(home, projects)].filter((x): x is string => !!x);
}

export interface PreflightOptions {
  workRoot: string;
  /** Codex's home on this node (default: $CODEX_HOME or ~/.codex); injectable for tests. */
  codexHome?: string;
  /** The harness binary resolved on this node, or null when it isn't installed (and where it looked). */
  harnessBin: string | null;
  harnessSearched?: string[];
  /** Whether a program is on PATH (injectable for tests). */
  onPath?: (name: string) => boolean;
  /** Runs git; injectable for tests. */
  git?: (args: string[], cwd?: string) => { ok: boolean; out: string; err: string };
  os?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /**
   * Where this node really keeps hub's own files (its token, and the run's spool, where an ask
   * run's answers are written): protected like the built-in places, which HUB_CONFIG_DIR and
   * HUB_DATA_DIR can move them out of.
   */
  hubDirs?: string[];
}

class Fail extends Error {
  constructor(
    readonly code: PreflightCode,
    message: string,
  ) {
    super(message);
  }
}

export function defaultGit(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): { ok: boolean; out: string; err: string } {
  // Setting up a large repo takes minutes; the supervisor has said it may go quiet meanwhile (spool.ts, supervisor.busy).
  const slow = args.includes("worktree") || args.includes("fetch");
  const res = spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true, timeout: slow ? CHECKOUT_TIMEOUT_MS : 120_000 });
  // trimEnd only: `git status --porcelain` lines start with a meaningful space.
  return { ok: res.status === 0, out: (res.stdout ?? "").trimEnd(), err: (res.stderr || res.error?.message || "").trim() };
}

export function programOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const exts = platform() === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      if (existsSync(join(dir, name + ext.toLowerCase())) || existsSync(join(dir, name + ext))) return true;
    }
  }
  return false;
}

/** The real, absolute form of a path that exists; else its lexical absolute form. */
function real(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function norm(p: string, os: NodeJS.Platform): string {
  return os === "win32" ? p.toLowerCase().replace(/\//g, "\\") : p;
}

/** True when `child` is `parent` or inside it (both real paths). */
export function within(child: string, parent: string, os: NodeJS.Platform = platform()): boolean {
  const c = norm(child, os);
  const p = norm(parent, os).replace(/[\\/]+$/, "");
  if (c === p) return true;
  const path = os === "win32" ? win32 : posix;
  const rel = path.relative(p, c);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** A Claude permission-rule path: POSIX form, "//" = from the filesystem root (Windows: //c/Users/...). */
export function claudeRulePath(p: string, os: NodeJS.Platform = platform()): string {
  if (os === "win32") {
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
    if (m) return `//${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`.replace(/\/+$/, "");
  }
  return `/${p}`.replace(/\/+$/, "");
}

function gitState(git: NonNullable<PreflightOptions["git"]>, dir: string): GitState | null {
  const top = git(["-C", dir, "rev-parse", "--show-toplevel"]);
  if (!top.ok) return null;
  const common = git(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const head = git(["-C", dir, "rev-parse", "HEAD"]);
  const branch = git(["-C", dir, "symbolic-ref", "-q", "--short", "HEAD"]);
  const upstream = git(["-C", dir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  let ahead: number | null = null;
  let behind: number | null = null;
  if (upstream.ok) {
    const counts = git(["-C", dir, "rev-list", "--left-right", "--count", "HEAD...@{u}"]);
    const m = /^(\d+)\s+(\d+)$/.exec(counts.out);
    if (m) [ahead, behind] = [Number(m[1]), Number(m[2])];
  }
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const status = git(["-C", dir, "status", "--porcelain=v1", "--untracked-files=all"]);
  for (const line of status.out.split(/\r?\n/)) {
    if (line.length < 2) continue;
    if (line.startsWith("??")) untracked++;
    else {
      if (line[0] !== " ") staged++;
      if (line[1] !== " ") unstaged++;
    }
  }
  return {
    top: real(top.out),
    common_dir: real(common.ok ? common.out : join(top.out, ".git")),
    branch: branch.ok && branch.out ? branch.out : null,
    head: head.ok ? head.out : "",
    upstream: upstream.ok ? upstream.out : null,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
  };
}

/**
 * Fetches `ref` from origin and returns its commit. Into a ref of this run's own, which goes again at once:
 * FETCH_HEAD is shared, so another run fetching in the same repo could swap its commit for this one's.
 */
function fetchCommit(git: NonNullable<PreflightOptions["git"]>, top: string, ref: string, id: string): { commit?: string; err: string } {
  const own = `refs/hub/base/${id}`;
  const drop = () => git(["-C", top, "update-ref", "-d", own]);
  drop(); // one left by a supervisor that was cut off
  const f = git(["-C", top, "fetch", "--no-tags", "origin", `+${ref}:${own}`]);
  // The ref counts, not how fetch ended: it also fails when another fetch holds the lock on origin/<branch>,
  // which it updates on the side, with this run's ref in place.
  const c = git(["-C", top, "rev-parse", "--verify", `${own}^{commit}`]);
  drop();
  return { commit: c.ok ? c.out : undefined, err: (f.ok ? c : f).err.split(/\r?\n/).pop() ?? "" };
}

/**
 * Resolves --base to a commit, fetching what is named on origin. `branchFirst` (--repo): a plain name is
 * origin's branch of that name, else what this checkout has. Without it (--path): this checkout's own first.
 */
function resolveBase(
  git: NonNullable<PreflightOptions["git"]>,
  top: string,
  spec: string | null,
  o: { id: string; branchFirst: boolean },
): { spec: string; commit: string } {
  const local = (ref: string) => {
    const c = git(["-C", top, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    return c.ok ? c.out : undefined;
  };
  if (!spec) {
    const head = git(["-C", top, "rev-parse", "--verify", "HEAD^{commit}"]);
    if (!head.ok) throw new Fail("base_unresolved", `the checkout has no commit to start from (${head.err})`);
    return { spec: "HEAD", commit: head.out };
  }
  const pr = /^pr:(\d+)$/.exec(spec);
  if (pr) {
    const f = fetchCommit(git, top, `refs/pull/${pr[1]}/head`, o.id);
    if (!f.commit) throw new Fail("base_unresolved", `couldn't fetch PR #${pr[1]} from origin: ${f.err}`);
    return { spec, commit: f.commit };
  }
  // origin/<branch> means origin's branch as it is now, not as it was at the checkout's last fetch.
  const remote = /^origin\/(.+)$/.exec(spec);
  if (remote) {
    const f = fetchCommit(git, top, remote[1]!, o.id);
    if (f.commit) return { spec, commit: f.commit };
    const stale = local(spec);
    if (!stale) throw new Fail("base_unresolved", `couldn't fetch ${spec}: ${f.err}`);
    return { spec: `${spec} (fetch failed; last fetched copy)`, commit: stale };
  }
  const isSha = (commit: string | undefined) => /^[0-9a-f]{7,64}$/i.test(spec) && !!commit?.startsWith(spec.toLowerCase());
  if (o.branchFirst && spec !== "HEAD") {
    const f = fetchCommit(git, top, `refs/heads/${spec}`, o.id);
    if (f.commit) return { spec: `origin/${spec}`, commit: f.commit };
    // No such branch, or did the fetch fail? Then a copy made earlier is used, and said to be one.
    const here = local(spec);
    if (isSha(here)) return { spec, commit: here! };
    const there = git(["-C", top, "ls-remote", "origin", `refs/heads/${spec}`]);
    if (!there.ok || there.out) {
      const stale = local(`refs/remotes/origin/${spec}`);
      if (stale) return { spec: `origin/${spec} (fetch failed; last fetched copy)`, commit: stale };
      if (here) return { spec: `${spec} (fetch failed; this checkout's own copy)`, commit: here };
      throw new Fail("base_unresolved", `couldn't fetch ${spec} from origin: ${f.err}`);
    }
    if (here) return { spec: `${spec} (not a branch on origin; this checkout's own)`, commit: here };
  } else {
    const here = local(spec);
    if (here) return { spec, commit: here };
  }
  const f = fetchCommit(git, top, spec, o.id);
  if (!f.commit) throw new Fail("base_unresolved", `no commit "${spec}" here or on origin`);
  return { spec, commit: f.commit };
}

function defaultAccess(job: JobSpec): JobAccess {
  return {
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
    claude_sandbox: job.harness === "claude" ? "off" : "auto",
    sandbox_domains: [],
  };
}

/**
 * Runs the preflight for `job` and, unless it's a --check or something failed,
 * prepares the working directory. Never throws: problems come back in
 * `preflight.problems` (with `ok: false`).
 */
export function preparePreflight(job: JobSpec, o: PreflightOptions): PreparedRun {
  const os = o.os ?? platform();
  const env = o.env ?? process.env;
  const git = o.git ?? ((args: string[], cwd?: string) => defaultGit(args, cwd, env));
  const onPath = o.onPath ?? ((n: string) => programOnPath(n, env));
  const codexHome = o.codexHome ?? env.CODEX_HOME ?? join(homedir(), ".codex");
  // Runs from a hub older than `--path`, and `repo` runs, carry no access; they keep their old behavior.
  const a = job.access ?? defaultAccess(job);
  const mode: RunMode = a.mode;
  const pf: Preflight = {
    ok: true,
    problems: [],
    strategy: "scratch",
    cwd: null,
    branch: null,
    target: null,
    git: null,
    base: null,
    harness: { name: job.harness, model: job.model, profile: job.profile, mode },
    isolation: { writes: "policy_only", detail: "" },
    access: { write: [], read: [], protected: [], network: "", commands: [] },
  };
  const plan: HarnessPlan = {
    addDirs: [],
    allow: [],
    deny: [],
    permissionMode: job.profile === "edit" ? (mode === "auto" ? "auto" : "acceptEdits") : "manual",
    sandbox: null,
    codexWritableRoots: [],
    codexNetwork: false,
    codexProtected: [],
    codexReadonly: [],
    codexAuto: false,
    ask: false,
    askOutsideSandbox: false,
  };
  const fail = (code: PreflightCode, message: string): PreparedRun => {
    pf.ok = false;
    pf.problems.push({ code, message });
    return { preflight: pf, plan };
  };
  const expand = (p: string) => expandPath(p.replace(/\//g, os === "win32" ? "\\" : "/"), env);

  if (!o.harnessBin) {
    return fail("harness_missing", `${job.harness} CLI not found on this node (looked in: ${(o.harnessSearched ?? []).join(", ") || "PATH"})`);
  }

  // Protected paths: the built-ins, this node's own, hub's own files wherever they are, and (without --publish) the GitHub login.
  const protectedPaths = [
    ...new Set([
      ...[...BUILTIN_PROTECTED_PATHS, ...a.protected_paths].filter((p) => os === "win32" || !p.startsWith("%")).map((p) => real(expand(p))),
      ...(o.hubDirs ?? []).map(real),
    ]),
  ];
  const githubCreds = GITHUB_CREDENTIALS.filter((p) => os === "win32" || !p.startsWith("%")).map((p) => real(expand(p)));
  pf.access.protected = a.publish ? protectedPaths : [...protectedPaths, ...githubCreds];
  const roots = a.path_roots.map((r) => real(expand(r)));
  const repoRules = (a.repo_rules ?? []).map((x) => ({ ...x, path: real(expand(x.path)) }));

  /** Resolves one requested path and checks it against roots and protected paths. */
  const place = (requested: string, what: string): { real: string; root: string | null } => {
    const abs = expand(requested);
    if (!existsSync(abs)) throw new Fail("path_missing", `${what} ${requested} doesn't exist on this node`);
    if (!statSync(abs).isDirectory()) throw new Fail("path_not_dir", `${what} ${requested} isn't a directory`);
    const r = real(abs);
    if (protectedPaths.some((p) => within(r, p, os))) throw new Fail("path_protected", `${what} ${requested} is (inside) a protected path`);
    for (const rule of repoRules) {
      // Inside the repo, or a folder that contains it.
      if (!within(r, rule.path, os) && !within(rule.path, r, os)) continue;
      if (rule.policy === "forbidden") throw new Fail("path_protected", `${what} ${requested} is (or holds) hub.yaml repo "${rule.name}", which is forbidden for dispatch`);
      if (what === "path" && job.profile === "edit") {
        throw new Fail("path_protected", `${what} ${requested} is (or holds) hub.yaml repo "${rule.name}", which is read-only for dispatch; use --profile read`);
      }
      if (what === "path" && a.base) {
        throw new Fail("path_protected", `${what} ${requested} is (or holds) hub.yaml repo "${rule.name}", which is read-only for dispatch, and --base makes a worktree, which writes into its .git; leave --base out`);
      }
    }
    const root = roots.find((x) => within(r, x, os)) ?? null;
    if (!root) {
      if (!a.task_paths && a.authorize_paths) throw new Fail("task_paths_disabled", `this node takes only paths under its path_roots`);
      if (!a.authorize_paths) {
        const where = roots.length ? `outside this node's path_roots (${roots.join(", ")})` : "not under a path_root (this node has none)";
        throw new Fail("path_outside_roots", `${what} ${requested} is ${where}; pass --authorize-paths to allow it for this task`);
      }
    }
    return { real: r, root };
  };

  // A reply works in its thread's folder.
  const dirId = job.resume ? job.resume.workdir_id : job.id;
  /** This run's worktree of `g` on hub/<run>, from --base; `sub`: the folder inside it to work in. */
  const planWorktree = (g: GitState, sub: string): void => {
    const wt = join(o.workRoot, dirId);
    pf.strategy = "worktree";
    pf.branch = `hub/${dirId}`;
    pf.cwd = sub ? join(wt, sub) : wt;
    // A reply (or a restarted supervisor) finds its worktree already there.
    if (existsSync(join(wt, ".git"))) return;
    if (job.resume) throw new Fail("worktree_failed", `the worktree of thread ${dirId} (${wt}) is gone; start a new run`);
    const base = resolveBase(git, g.top, a.base, { id: dirId, branchFirst: !!job.repo });
    const rel = git(["-C", g.top, "rev-list", "--left-right", "--count", `HEAD...${base.commit}`]);
    const m = /^(\d+)\s+(\d+)$/.exec(rel.out);
    pf.base = { ...base, head_ahead: m ? Number(m[1]) : null, head_behind: m ? Number(m[2]) : null };
  };

  try {
    const reads: string[] = [];
    for (const rp of a.read_paths) reads.push(place(rp, "read path").real);

    if (a.path) {
      const t = place(a.path, "path");
      const g = gitState(git, t.real);
      pf.git = g;
      pf.target = { path: a.path, real_path: t.real, kind: g ? "git" : "dir", root: t.root, task_authorized: !t.root };
      if (job.profile !== "edit" && !a.base) {
        pf.strategy = "read_in_place";
        pf.cwd = t.real;
      } else if (a.in_place) {
        pf.strategy = "in_place";
        pf.cwd = t.real;
      } else {
        if (!g) {
          throw new Fail("not_git", `${a.path} isn't a git repository, so ${job.profile === "edit" ? "it can't get an isolated worktree; add --in-place to edit it directly" : "--base means nothing there; leave it out to read the folder as it is"}`);
        }
        // A path inside the repo keeps its place inside the worktree.
        planWorktree(g, relative(g.top, t.real));
      }
      reads.unshift(t.real);
    } else if (job.repo && job.repo_path) {
      // A hub.yaml repo: its entry is the authorization. Without --base, workdir.ts sets it up from the checkout's HEAD.
      const rp = real(expand(job.repo_path));
      const g = gitState(git, rp);
      pf.git = g;
      pf.target = { path: job.repo_path, real_path: rp, kind: g ? "git" : "dir", root: `hub.yaml repo ${job.repo}`, task_authorized: false };
      if (a.base) {
        // The hub refuses this; checked here too, since a worktree writes into the repo's .git.
        if (job.repo_policy !== "worktree") throw new Fail("path_protected", `repo ${job.repo} is read-only for dispatch, and --base makes a worktree, which writes into its .git; leave --base out`);
        if (!existsSync(rp)) throw new Fail("path_missing", `repo ${job.repo}: ${rp} doesn't exist on this node`);
        if (!g) throw new Fail("not_git", `repo ${job.repo}: ${rp} isn't a git checkout`);
        planWorktree(g, "");
      } else {
        pf.strategy = job.repo_policy === "readonly" ? "read_in_place" : "worktree";
        if (pf.strategy === "worktree") pf.branch = `hub/${dirId}`;
      }
      reads.unshift(rp);
    }

    // What the run may write, read and run.
    const write = pf.strategy === "worktree" ? [join(o.workRoot, dirId)] : pf.strategy === "in_place" ? [pf.cwd!] : [];
    if (pf.strategy === "scratch" && job.profile === "edit") write.push(join(o.workRoot, dirId));
    // The worktree's commits land in the repo's .git. Only what a commit on hub/<id> needs is writable:
    // not refs/stash, other branches, config or hooks, which the original checkout shares.
    if (pf.strategy === "worktree" && pf.git) write.push(...commitRoots(pf.git.common_dir, dirId));
    pf.access.write = job.profile === "edit" ? write : [];
    pf.access.read = [...new Set(reads)];
    const worktree = pf.strategy === "worktree" ? join(o.workRoot, dirId) : undefined;
    buildPlan(job, a, pf, plan, { os, onPath, protectedPaths: pf.access.protected, reads: pf.access.read, write: pf.access.write, worktree, codexHome });
    if (!pf.ok) return { preflight: pf, plan };

    // Everything checked: set the working directory up (a --check stops here).
    if (a.check) return { preflight: pf, plan };
    if (worktree && pf.git && pf.base) {
      const wt = worktree;
      mkdirSync(o.workRoot, { recursive: true });
      const add = git(["-C", pf.git.top, "worktree", "add", "-b", pf.branch!, wt, pf.base.commit]);
      if (!add.ok) throw new Fail("worktree_failed", `git worktree add failed: ${add.err.split(/\r?\n/).pop()}`);
      // git names the worktree's admin dir after the folder, adding a number on a clash: use the real one.
      const admin = git(["-C", wt, "rev-parse", "--absolute-git-dir"]);
      const predicted = join(pf.git.common_dir, "worktrees", job.id);
      if (admin.ok && real(admin.out) !== predicted) {
        pf.access.write = pf.access.write.map((w) => (w === predicted ? real(admin.out) : w));
        buildPlan(job, a, pf, plan, { os, onPath, protectedPaths: pf.access.protected, reads: pf.access.read, write: pf.access.write, worktree, codexHome });
      }
    }
    if (pf.strategy === "scratch") {
      pf.cwd = join(o.workRoot, dirId);
      mkdirSync(pf.cwd, { recursive: true });
    }
    // A base commit can bring .codex/ rules or hooks the checkout doesn't have: look again where Codex will run.
    // A worktree made just above is left in place (nothing here removes one on failure).
    if (job.harness === "codex" && plan.ask && pf.cwd) {
      for (const message of codexAskProblems(codexHome, [pf.cwd])) {
        pf.ok = false;
        if (!pf.problems.some((p) => p.code === "codex_rules" && p.message === message)) pf.problems.push({ code: "codex_rules", message });
      }
      if (!pf.ok) return { preflight: pf, plan };
    }
    return { preflight: pf, plan, cwd: pf.cwd ?? undefined, branch: pf.branch ?? undefined };
  } catch (err) {
    if (err instanceof Fail) return fail(err.code, err.message);
    return fail("worktree_failed", (err as Error).message);
  }
}

/**
 * Edit denies for everything under `dir` except the writable paths inside it (and the folders on the way
 * to them): each other entry is denied as a whole. Entries created in `dir` after the preflight aren't
 * covered for Claude's file tools; the sandbox still keeps shell commands off them.
 */
function editDeniesAround(dir: string, writable: string[], os: NodeJS.Platform): string[] {
  const deny: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e);
      if (writable.some((w) => within(p, w, os))) continue; // a writable root, or inside one
      if (writable.some((w) => within(w, p, os))) {
        walk(p); // on the way to a writable root
        continue;
      }
      const rp = claudeRulePath(p, os);
      deny.push(`Edit(${rp})`, `Edit(${rp}/**)`);
    }
  };
  walk(dir);
  return deny;
}

/** The parts of a repo's .git that a commit on the worktree's hub/<id> branch writes. */
function commitRoots(commonDir: string, dirId: string): string[] {
  return [
    join(commonDir, "objects"),
    join(commonDir, "refs", "heads", "hub"),
    join(commonDir, "logs", "refs", "heads", "hub"),
    join(commonDir, "worktrees", dirId),
  ];
}

function buildPlan(
  job: JobSpec,
  a: JobAccess,
  pf: Preflight,
  plan: HarnessPlan,
  c: { os: NodeJS.Platform; onPath: (n: string) => boolean; protectedPaths: string[]; reads: string[]; write: string[]; worktree: string | undefined; codexHome: string },
): void {
  const edit = job.profile === "edit";
  const research = job.profile === "research";
  // The hub refuses these; checked here too, since only Claude's allow-list holds the hub CLI to its read commands.
  if (research && (job.harness !== "claude" || a.mode !== "allowlist" || a.allow_commands.length)) {
    pf.ok = false;
    pf.problems.push({ code: "profile_unsupported", message: "a research run is a claude run in allowlist mode with no other commands" });
    return;
  }
  if (job.harness === "antigravity") {
    // Validated on Windows agy 1.4.x. Other platforms need separate authentication/permission probes.
    const problem = c.os !== "win32" ? "Antigravity dispatch currently supports Windows nodes only"
      : a.mode !== "allowlist" || a.publish || a.no_sandbox || a.allow_hosts?.length ? "Antigravity supports allowlist mode without publish or sandbox overrides"
      : !edit && a.allow_commands.length ? "Antigravity read runs cannot grant shell commands"
      : a.allow_commands.map(antigravityCommandProblem).find(Boolean)
        ?? antigravityWorkspaceProblem([pf.cwd, pf.git?.top, ...c.reads].filter((p): p is string => !!p));
    if (problem) {
      pf.ok = false;
      pf.problems.push({ code: "antigravity_policy", message: problem });
      return;
    }
    plan.antigravity = { protected: c.protectedPaths, reads: c.reads,
      readonly: c.reads.filter((r) => !c.write.includes(r)), commands: edit ? a.allow_commands : [] };
    pf.isolation = { writes: "policy_only", detail: edit
      ? "Antigravity file permissions allow workspace edits; only exact command grants run. Granted commands run as the user and can write elsewhere; no OS sandbox is claimed."
      : "Antigravity read-only tool list and write/command deny rules; no OS sandbox is claimed." };
    pf.access.commands = edit ? [...a.allow_commands] : [];
    pf.access.network = "web/browser/MCP tools disabled; explicitly granted commands have the user's network access";
    return;
  }
  if (job.harness === "codex") {
    // Codex sandboxes: Landlock on Linux (enforced), none that confines writes on Windows.
    plan.codexWritableRoots = edit ? c.write.filter((w) => w !== pf.cwd) : [];
    plan.codexNetwork = edit && a.publish;
    // --auto: a blocked command is put to Codex's reviewer (a second model), and one it approves runs
    // outside the sandbox. So the sandbox is then where commands start, not a limit on the run.
    plan.codexAuto = edit && a.mode === "auto";
    // --ask: a blocked command is put to the requester, and one they allow runs outside the sandbox too.
    // Codex takes no deny list, so the node refuses what hub denies in every mode before asking (approvals.ts).
    plan.ask = a.mode === "ask";
    // What Claude's file tools may never write in any mode; a command Codex runs outside its sandbox must not name or start in them either.
    plan.codexProtected = c.protectedPaths;
    // The whole original checkout of a worktree run, not only the part of it the run was pointed at, and
    // the repository's shared .git (elsewhere when the run was pointed at a linked worktree).
    plan.codexReadonly = [...new Set([...c.reads, ...(pf.strategy === "worktree" && pf.git ? [pf.git.top, pf.git.common_dir] : [])])].filter((r) => !c.write.includes(r));
    if (plan.ask) plan.deny = neverDeny(pf.strategy, a.publish);
    // Exec rules that allow commands would let them out of the sandbox unasked: the run doesn't start.
    // Hooks that answer a permission request would do the same (they run before hub is asked).
    if (plan.ask) {
      for (const message of codexAskProblems(c.codexHome, [pf.cwd, pf.git?.top].filter((x): x is string => !!x))) {
        pf.ok = false;
        pf.problems.push({ code: "codex_rules", message });
      }
    }
    const sandboxDetail =
      "codex workspace-write sandbox (Landlock): writes only in the working dir, the listed roots and a per-run temp dir (/tmp excluded); reads are NOT limited";
    const askDetail =
      "With --ask, a command the requester allows runs outside that sandbox, as the user and with the network. codex app-server also loads the user's own exec rules (~/.codex/rules), which would let a command they allow run outside the sandbox with no question; so hub refuses an ask run on a node whose Codex has any";
    pf.isolation =
      c.os !== "linux"
        ? { writes: "policy_only", detail: `codex's Windows sandbox does not confine writes; reads are not limited${plan.ask ? `. ${askDetail}` : ""}` }
        : plan.ask
          ? { writes: "policy_only", detail: `${edit ? sandboxDetail : "codex read-only sandbox (Landlock): no writes; reads are NOT limited"}. ${askDetail}.` }
          : !edit
            ? { writes: "read_only_os", detail: "codex read-only sandbox (Landlock): no writes; reads are NOT limited" }
            : plan.codexAuto
              ? {
                  writes: "policy_only",
                  detail: `${sandboxDetail}. With --auto, a command Codex's reviewer approves runs outside that sandbox, as the user and with the network.`,
                }
              : { writes: "os_enforced", detail: sandboxDetail };
    pf.access.network = plan.codexNetwork ? "unrestricted (--publish)" : plan.codexAuto || plan.ask ? "off inside the sandbox" : "off";
    pf.access.commands = [
      "any, inside the codex sandbox",
      ...(plan.codexAuto ? ["outside the sandbox, each time Codex's reviewer approves one"] : []),
      ...(plan.ask ? ["outside the sandbox (as the user, with the network), each time the requester allows one"] : []),
    ];
    return;
  }

  // Claude: file tools see the cwd, plus --add-dir; permission rules and (on Linux) the OS sandbox do the rest.
  plan.addDirs = c.reads.filter((r) => r !== pf.cwd);
  const allow: string[] = [];
  const gitRead = GIT_READ.flatMap((g) => [`Bash(git ${g})`, `Bash(git ${g} *)`, ...c.reads.flatMap((r) => [`Bash(git -C ${r} ${g})`, `Bash(git -C ${r} ${g} *)`])]);
  allow.push(...gitRead, ...GIT_BRANCH_READ.map((g) => `Bash(${g})`), ...GH_READ.map((g) => `Bash(gh ${g}*)`), "Bash(ls)", "Bash(ls *)", "Bash(pwd)");
  const versions = VERSION_TOOLS.map((t) => `${t} --version`);
  allow.push(...[...INSPECT_COMMANDS, ...versions].map((x) => `Bash(${x})`));
  if (research) allow.push(...RESEARCH_HUB_COMMANDS.flatMap((x) => [`Bash(${x})`, `Bash(${x} *)`]));
  if (c.os === "win32") allow.push(...[...INSPECT_POWERSHELL, ...versions].map((x) => `PowerShell(${x})`));
  if (edit) {
    const gitWrite = pf.strategy === "in_place" ? GIT_WRITE_IN_PLACE : GIT_WRITE;
    allow.push(...gitWrite.flatMap((g) => [`Bash(git ${g})`, `Bash(git ${g} *)`]), ...TEST_COMMANDS.flatMap((t) => [`Bash(${t})`, `Bash(${t} *)`]), "Bash(mkdir *)");
    if (a.publish) allow.push(...PUBLISH_COMMANDS.map((p) => `Bash(${p}*)`));
  }
  allow.push(...a.allow_commands.map((x) => (/^PowerShell\([^()]+\)$/.test(x) ? x : `Bash(${x.replace(/[()]/g, "")})`)));
  const deny: string[] = [];
  for (const p of c.protectedPaths) {
    const rp = claudeRulePath(p, c.os);
    deny.push(`Read(${rp})`, `Read(${rp}/**)`, `Edit(${rp})`, `Edit(${rp}/**)`);
  }
  // The OS sandbox: Linux only, bwrap + socat, and not for read runs (manual mode already refuses writes).
  const wantSandbox = edit && a.claude_sandbox !== "off" && !a.no_sandbox;
  const sandboxOk = c.os === "linux" && c.onPath("bwrap") && c.onPath("socat");
  const sandboxed = wantSandbox && sandboxOk;
  // The original checkout and the read paths are read-only for the file tools.
  // Not a working dir for Bash either: after `cd <original>`, an allowed `git reset` would act on it.
  for (const r of c.reads.filter((x) => !c.write.includes(x))) {
    // Claude turns Edit denies into sandbox write denies, which beat the .git commit roots; so with the
    // sandbox on, a repo holding them is denied entry by entry, leaving those roots writable.
    const holdsCommitRoots = sandboxed && c.write.some((w) => w !== r && within(w, r, c.os));
    deny.push(...(holdsCommitRoots ? editDeniesAround(r, c.write, c.os) : [`Edit(${claudeRulePath(r, c.os)}/**)`]), `Bash(cd ${r}*)`, `Bash(pushd ${r}*)`);
  }
  // A read run's worktree is its own copy, but only to read.
  if (!edit && c.worktree) deny.push(`Edit(${claudeRulePath(c.worktree, c.os)}/**)`);
  // `git diff/log --output=<file>` writes a file.
  deny.push("Bash(git *--output*)");
  deny.push(...neverDeny(pf.strategy, a.publish));
  if (research) deny.push(...RESEARCH_HUB_DENY.map((x) => `Bash(${x})`));
  plan.allow = allow;
  plan.deny = deny;
  pf.access.commands = [
    ...(edit
      ? [pf.strategy === "in_place" ? "git (read; add, commit, fetch, apply)" : "git (read and write)", "gh (read)", "test runners", "mkdir"]
      : ["git (read)", "gh (read)"]),
    ...(research ? ["hub search, hub show (without --raw or --out), hub ask: Hub's conversation index, read-only"] : []),
    "machine facts (hostname, uname, ps, df, free, which, <tool> --version)",
    ...(a.publish ? ["git push, gh pr comment/edit/create/review"] : []),
    ...a.allow_commands,
    ...(a.mode === "auto" ? ["anything else Claude's auto-mode reviewer approves"] : []),
    ...(a.mode === "ask" ? ["anything else the requester allows, asked one action at a time"] : []),
  ];
  plan.ask = a.mode === "ask";

  if (a.allow_hosts?.length && a.task_hosts === false) {
    pf.ok = false;
    pf.problems.push({ code: "task_hosts_disabled", message: "this node no longer takes per-run hosts (nodes.<node>.task_hosts), and this run has some" });
    return;
  }
  if (sandboxed) {
    // --ask: a command the sandbox stops may ask to run outside it, and the requester answers each one
    // (approvals.ts). Not where the node requires the sandbox: there it stays a wall.
    plan.askOutsideSandbox = plan.ask && a.claude_sandbox !== "required";
    plan.sandbox = {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: plan.askOutsideSandbox,
      failIfUnavailable: true,
      // Sandbox paths follow Claude's rule convention: "//" is absolute; a plain "/x" is relative to the settings file.
      filesystem: { allowWrite: c.write.map((p) => claudeRulePath(p, c.os)), denyRead: c.protectedPaths.map((p) => claudeRulePath(p, c.os)) },
      network: { allowedDomains: a.sandbox_domains },
    };
    const sandboxDetail = `claude sandbox (bubblewrap): shell commands can write only to ${c.write.join(", ")}; protected paths are unreadable; network only to ${a.sandbox_domains.join(", ")}`;
    pf.isolation = plan.askOutsideSandbox
      ? { writes: "policy_only", detail: `${sandboxDetail}. With --ask, a command the requester allows to leave the sandbox runs outside it, as the user and with the network.` }
      : { writes: "os_enforced", detail: sandboxDetail };
    pf.access.network = `only ${a.sandbox_domains.join(", ")}${plan.askOutsideSandbox ? " inside the sandbox" : ""}`;
    pf.access.commands.unshift("any shell command, inside the sandbox");
    return;
  }
  if (a.allow_hosts?.length) {
    pf.ok = false;
    pf.problems.push({
      code: "sandbox_unavailable",
      message: `--allow-host needs the claude sandbox, which this run doesn't have (${!edit ? "a read run" : c.os !== "linux" ? "not Linux" : a.claude_sandbox === "off" ? "claude_sandbox: off" : `${!c.onPath("bwrap") ? "bwrap" : "socat"} not installed`}), so the network wouldn't be limited at all`,
    });
    return;
  }
  if (edit && a.no_sandbox && a.claude_sandbox === "required") {
    pf.ok = false;
    pf.problems.push({ code: "sandbox_unavailable", message: "this node requires the claude sandbox (nodes.<node>.claude_sandbox: required), so --no-sandbox is refused" });
    return;
  }
  // Say so explicitly: a sandbox turned on in the user's or the repo's Claude settings would otherwise still apply.
  if (edit && a.no_sandbox) plan.sandbox = { enabled: false };
  if (wantSandbox && a.claude_sandbox === "required") {
    pf.ok = false;
    pf.problems.push({
      code: "sandbox_unavailable",
      message: c.os === "linux" ? "the claude sandbox needs bwrap and socat (apt install bubblewrap socat)" : "the claude sandbox isn't available on this OS",
    });
    return;
  }
  const why = research
    ? "research run: Claude's manual mode refuses edits, and only read commands are allowed (hub's search, show and ask included)"
    : !edit
    ? "read run: Claude's manual mode refuses edits, and only read commands are allowed"
    : c.os !== "linux"
      ? "no OS sandbox for claude on this OS"
      : a.no_sandbox
        ? "--no-sandbox on this run"
        : a.claude_sandbox === "off"
          ? "the claude sandbox is off (nodes.<node>.claude_sandbox)"
          : `the claude sandbox isn't available (${!c.onPath("bwrap") ? "bwrap" : "socat"} not installed)`;
  pf.isolation = {
    writes: "policy_only",
    detail: `${why}. Permission rules keep file edits to ${c.write.join(", ") || "nowhere"}, but an allowed command (a test, a build, git) runs with the user's own rights and could write elsewhere.`,
  };
  pf.access.network = "not limited";
}

/** A short, human summary of a preflight (the --check output and a failed run's error). */
export function describePreflight(pf: Preflight, opts: { check?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(pf.ok ? "preflight: ok" : `preflight: FAILED`);
  for (const p of pf.problems) lines.push(`  ✗ ${p.code}: ${p.message}`);
  if (pf.target) {
    const how = pf.target.root ? `under root ${pf.target.root}` : "authorized for this task (outside path_roots)";
    lines.push(`target:    ${pf.target.real_path} (${pf.target.kind}, ${how})`);
  }
  if (pf.git) {
    const g = pf.git;
    const up = g.upstream ? `${g.upstream}, ${g.ahead ?? "?"} unpublished, ${g.behind ?? "?"} behind` : "no upstream";
    // "branch <name>": a long branch name right after "git:" reads as a secret to the redactor.
    lines.push(`git:       ${g.branch ? `branch ${g.branch}` : "detached"} @ ${g.head.slice(0, 10)} · ${up} · ${g.staged} staged, ${g.unstaged} unstaged, ${g.untracked} untracked (left untouched)`);
  }
  if (pf.base) {
    const rel = pf.base.head_ahead === null ? "" : ` · the checkout's HEAD is ${pf.base.head_ahead} ahead, ${pf.base.head_behind} behind it`;
    lines.push(`base:      ${pf.base.spec} = ${pf.base.commit.slice(0, 10)}${rel}`);
  }
  // A failed preflight set nothing up and gave nothing access.
  if (!pf.ok) return lines.join("\n");
  const planned = opts.check && (pf.strategy === "worktree" || pf.strategy === "scratch") ? " (--check: not created)" : "";
  lines.push(`workdir:   ${pf.strategy}${pf.cwd ? ` ${pf.cwd}` : ""}${pf.branch ? ` (branch ${pf.branch})` : ""}${planned}`);
  lines.push(`harness:   ${pf.harness.name}${pf.harness.model ? ` ${pf.harness.model}` : ""} · ${pf.harness.profile} · ${pf.harness.mode}`);
  lines.push(`writes:    ${pf.isolation.writes} — ${pf.isolation.detail}`);
  if (pf.access.write.length) lines.push(`may write: ${pf.access.write.join(", ")}`);
  if (pf.access.read.length) lines.push(`may read:  ${pf.access.read.join(", ")}`);
  if (pf.access.commands.length) lines.push(`commands:  ${pf.access.commands.join("; ")}`);
  if (pf.access.network) lines.push(`network:   ${pf.access.network}`);
  lines.push(`protected: ${pf.access.protected.length} paths (keys, ssh, logins${pf.access.protected.some((p) => /gh|GitHub CLI/.test(p)) ? ", GitHub login: no --publish" : ""})`);
  return lines.join("\n");
}

