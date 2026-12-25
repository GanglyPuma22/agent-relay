/**
 * Mode "ask" on a Claude run: an action Claude would refuse for want of an
 * answer is put to the run's requester instead (`hub runs approve`).
 *
 * Claude runs a PermissionRequest hook just before it would prompt; in a
 * headless run that is the moment it would otherwise refuse. The run's own
 * settings file points that hook at `hub _approve-hook`, which leaves the
 * question in the run's spool and waits there for the answer:
 *
 *   approvals/q-<ms>-<pid>-<rand>.json         a question, written by the hook
 *   approvals/q-<ms>-<pid>-<rand>.answer.json  its answer, written by the supervisor
 *
 * The supervisor takes the questions one at a time, oldest first, sends each
 * to the hub with its progress reports and writes down the answer the reply
 * carries. Claude's deny rules still win over an "allow" from a hook, so what
 * hub denies in every mode never gets asked in its plain form.
 *
 * The rule for what is asked: the requester reads all of it, as it will run.
 * What can't be shown whole (too long, hidden characters, a part that reads as
 * a secret and so never leaves this machine) is refused here, not cut.
 *
 * The answers being files, the spool has to be out of the run's reach: hub's
 * folders are protected paths wherever this node keeps them (preflight.ts), so
 * no file tool writes there and a sandboxed command can't see them. A run
 * without the sandbox already acts as the user through any command it may run.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, posix, win32 } from "node:path";
import type { RunProfile } from "../../shared/api.ts";

/** What the requester sees is what runs: an action too long to show whole is refused, not cut. */
export const MAX_SHOWN_CHARS = 1800;
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const QUESTION_FILE = /^q-\d+-\d+-[a-z0-9]+\.json$/;
/**
 * Characters a screen doesn't show, or shows somewhere else: controls (but tab and newline),
 * zero-width and filler characters, direction marks, and the invisible "tag" block, which a person
 * can't see and a model reading the question can.
 */
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/u;

export interface HookQuestion {
  tool: string;
  input: Record<string, unknown>;
  at: number;
}

export interface HookAnswer {
  behavior: "allow" | "deny";
  message?: string;
  /** false: the refusal is about how the action was put, so asking again another way is welcome. */
  final?: boolean;
}

/** What a run's plan says about a question (preflight.ts). */
export interface QuestionContext {
  profile: RunProfile;
  /** Claude deny rules of the run: `Bash(git push*)`, … */
  deny: string[];
  /** Whether the run's commands are held by the OS sandbox. */
  sandboxed: boolean;
  /**
   * The questions come from Codex's app-server. No deny rules of its own stop the plain form of a
   * denied command, so it reaches the relay and is refused here, besides the rewordings (for Claude
   * its deny rules do the plain form); an `unsupported` input is a question hub won't put to anyone.
   */
  codex?: boolean;
  /**
   * Codex: places a command may not name or run from even if the requester would say yes. A command
   * allowed outside the sandbox acts as the user, where nothing else keeps it out of the places hub
   * guards in every mode.
   */
  paths?: {
    /** The folder the run works in; a relative place is meant from here. */
    cwd: string;
    /** Keys, logins, hub's own folders: nothing is written here. */
    protected: string[];
    /** The original checkout and the read paths: read-only for the run. */
    readonly: string[];
  };
}

export type Described = { tool: string; input: string; reason: string | null } | { refuse: string; final?: boolean };

export function approvalsDir(spoolDir: string): string {
  return join(spoolDir, "approvals");
}

function writeAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const answerFile = (question: string) => question.replace(/\.json$/, ".answer.json");

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The denied command a reworded one amounts to: `git -C . push` says the words of `git push` in
 * order, inside one simple command. Claude's deny rules match from the start of a command, so the
 * plain form never gets asked and this catches the plain rewordings. It is a tripwire, not a wall:
 * a shell has more ways to say a thing (variables, eval, aliases) than a word match can see, and for
 * those the requester reading the whole command is the check.
 */
export function rewordsDenied(command: string, deny: string[]): string | undefined {
  const rules = deny
    .map((d) => /^Bash\((.+)\)$/.exec(d)?.[1]?.split(/[\s*]+/).filter(Boolean))
    .filter((words): words is string[] => !!words && words.length >= 2);
  if (!rules.length) return undefined;
  // One simple command at a time, so `git log | grep push` isn't a push.
  for (const part of command.replace(/["'\\]/g, "").split(/[;&|\n(){}`]|\$\(/)) {
    const words = part.split(/\s+/).filter(Boolean);
    for (const rule of rules) {
      let at = words.findIndex((w) => w === rule[0] || w.endsWith(`/${rule[0]}`));
      if (at < 0) continue;
      const found = rule.slice(1).every((r, n, rest) => {
        // The last word of a rule is a prefix, as in the rule itself (`cd /repo*`).
        at = words.findIndex((w, i) => i > at && (n === rest.length - 1 ? w.startsWith(r) : w === r));
        return at >= 0;
      });
      if (found) return rule.join(" ");
    }
  }
  return undefined;
}

/** The command a shell wrapper runs (`/bin/bash -lc '…'`, as Codex shows it), or the command itself. */
function unwrapShell(command: string): string {
  const m = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command);
  return m ? m[2]! : command;
}

/**
 * The denied command a command starts with (`git push origin x` for `Bash(git push*)`): what Claude's
 * own deny rules stop before a question exists, and Codex's don't. `also` are other readings of the
 * same command (Codex's parsed form of it).
 */
export function startsWithDenied(command: string, deny: string[], also: string[] = []): string | undefined {
  const rules = deny.map((d) => /^Bash\((.+)\)$/.exec(d)?.[1]?.trim()).filter((r): r is string => !!r);
  for (const c of [command, unwrapShell(command), ...also].map((x) => x.trim())) {
    for (const rule of rules) {
      // A rule is a glob from the start of the command: `git push*`, `git *--output*`.
      const re = new RegExp(`^${rule.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}${rule.endsWith("*") ? "" : "$"}`, "s");
      if (re.test(c)) return rule.replace(/\*+$/, "").trim();
    }
  }
  return undefined;
}

/** A path made absolute and normalized; for a path that may not exist yet, its nearest existing parent is resolved for real. */
function resolvedForms(path: string, cwd: string): string[] {
  const os = platform();
  const P = os === "win32" ? win32 : posix;
  const abs = P.resolve(cwd, path);
  const forms = [abs];
  try {
    let head = abs;
    const rest: string[] = [];
    while (!existsSync(head)) {
      const up = P.dirname(head);
      if (up === head) break;
      rest.unshift(P.basename(head));
      head = up;
    }
    forms.push(P.join(realpathSync.native(head), ...rest));
  } catch {
    // no real form to compare: the normalized one stands
  }
  return forms;
}

/** Whether `child` is `dir` or inside it (case-insensitive on Windows). */
function insidePath(child: string, dir: string): boolean {
  const os = platform();
  const P = os === "win32" ? win32 : posix;
  const fold = (x: string) => (os === "win32" ? x.toLowerCase() : x);
  const c = fold(P.resolve(child));
  const d = fold(P.resolve(dir)).replace(/[\\/]+$/, "");
  return c === d || c.startsWith(d + P.sep) || (d === "" && c.startsWith(P.sep));
}

/** A question as the requester reads it, or the reason it's refused here without asking. */
export function describeQuestion(q: HookQuestion, ctx: QuestionContext): Described {
  const i = q.input;
  const whole = (shown: string, what: string): Described | undefined => {
    if (HIDDEN_CHARS.test(shown)) {
      return { refuse: `${what} has characters that don't show on a screen (control or direction marks), so the requester couldn't read it as it would run; write it in plain characters`, final: false };
    }
    if (shown.length > MAX_SHOWN_CHARS) {
      return { refuse: `${what} is too long to show the requester whole (${shown.length} characters, hub shows ${MAX_SHOWN_CHARS}); ask for less at a time`, final: false };
    }
    return undefined;
  };
  if (ctx.codex && typeof i.unsupported === "string") return { refuse: i.unsupported };
  if (FILE_TOOLS.has(q.tool)) {
    if (ctx.profile !== "edit") return { refuse: "a read run doesn't edit files (hub); say what you would have changed" };
    const path = str(i.file_path) ?? str(i.notebook_path);
    if (!path) return { refuse: "no file to show the requester (hub)" };
    // The path has the first line to itself, so what follows it is the change and nothing else.
    if (path.includes("\n")) return { refuse: "a file path with a line break in it can't be shown the requester plainly (hub)" };
    // The whole change, as the tool got it: nothing is summed up, so nothing can ride along unseen.
    const { file_path: _f, notebook_path: _n, ...change } = i;
    const input = `${path}\n${JSON.stringify(change)}`;
    return whole(input, "this change") ?? { tool: q.tool, input, reason: "a file the run can't change by itself (outside its folder, or one Claude guards)" };
  }
  if (q.tool === "Bash" || q.tool === "PowerShell") {
    const command = str(i.command);
    if (!command) return { refuse: "no command to show the requester (hub)" };
    const bad = whole(command, "this command");
    if (bad) return bad;
    // Codex says where the command would run; the requester has to see it to judge the command.
    const cwd = ctx.codex ? str(i.cwd) : undefined;
    if (ctx.codex && (!cwd || cwd.length > 300 || HIDDEN_CHARS.test(cwd) || /[\r\n]/.test(cwd))) {
      return { refuse: "the folder the command would run in can't be shown whole (hub)" };
    }
    // The plain case of a command that names a protected place (keys, logins, hub's own folders) or a
    // read-only one (the original checkout, a read path): outside the sandbox it could change them. A
    // command can reach one without naming it; the requester reading the whole command is the check.
    if (ctx.codex && ctx.paths) {
      const home = homedir();
      const text = command.replace(/(^|[\s"'=:])~(?=\/|\s|$)/g, `$1${home}`).replace(/\$\{?HOME\}?/g, home);
      const named = [...ctx.paths.protected, ...ctx.paths.readonly].find((p) => p.length > 1 && text.includes(p));
      if (named) return { refuse: `a command that names a protected or read-only place (${named}) is refused whoever asks (hub)` };
    }
    // A command started in a protected or read-only folder acts on it without naming it.
    if (ctx.codex && ctx.paths && cwd) {
      const p = ctx.paths;
      const at = resolvedForms(cwd, p.cwd);
      const inside = (dirs: string[]) => dirs.some((d) => resolvedForms(d, p.cwd).some((dd) => at.some((f) => insidePath(f, dd))));
      if (inside(p.protected) || inside(p.readonly)) return { refuse: "a command run from inside a protected or read-only place is refused whoever asks (hub)" };
    }
    if (ctx.codex) {
      const plain = startsWithDenied(command, ctx.deny, Array.isArray(i.parsed) ? i.parsed.filter((x): x is string => typeof x === "string") : []);
      if (plain) return { refuse: `hub denies \`${plain}\` in this run whoever asks` };
    }
    const denied = rewordsDenied(command, ctx.deny);
    if (denied) return { refuse: `hub denies \`${denied}\` in this run whoever asks, and this reads as another way to say it` };
    const where = !ctx.sandboxed
      ? "this run has no sandbox: the command runs as the user, with the network"
      : i.dangerouslyDisableSandbox === true
        ? "runs outside the sandbox: as the user, with the network"
        : "runs inside the sandbox";
    // The note is the run's own words, printed beside the command: it gets the same check, so it can't
    // clear the screen or reorder what the requester is reading.
    const said = str(i.description);
    const note = !said ? undefined : HIDDEN_CHARS.test(said) ? "the agent's note is left out (it has characters that don't show)" : `the agent's note: ${oneLine(said, 300)}`;
    return { tool: q.tool, input: command, reason: [where, note].filter(Boolean).join("; ") + (cwd ? `; in ${cwd}` : "") };
  }
  // Any other tool: every argument, not the one that looks like the point.
  const input = JSON.stringify(i);
  return whole(input, `this ${q.tool} call`) ?? { tool: q.tool, input, reason: null };
}

/** Where the relay gets a run's questions and puts its answers: the spool (Claude's hook) or memory (Codex). */
export interface QuestionSource {
  /** The oldest question without an answer. */
  next(): { name: string; question: HookQuestion } | undefined;
  answer(name: string, a: HookAnswer): void;
}

/**
 * Questions that arrive in this process, not through the spool: Codex's app-server asks the client
 * that started it. `ask` waits for the answer the relay gives.
 */
export class MemoryInbox implements QuestionSource {
  private seq = 0;
  private readonly waiting = new Map<string, { question: HookQuestion; resolve: (a: HookAnswer) => void; answered: boolean }>();

  ask(question: HookQuestion): Promise<HookAnswer> {
    return new Promise((resolve) => {
      this.waiting.set(`m${String(++this.seq).padStart(6, "0")}`, { question, resolve, answered: false });
    });
  }

  next(): { name: string; question: HookQuestion } | undefined {
    for (const [name, w] of this.waiting) if (!w.answered) return { name, question: w.question };
    return undefined;
  }

  answer(name: string, a: HookAnswer): void {
    const w = this.waiting.get(name);
    if (!w || w.answered) return;
    w.answered = true;
    this.waiting.delete(name);
    w.resolve(a);
  }

  /** The run is over: whatever is still waiting is refused, so nothing hangs on it. */
  close(message: string): void {
    for (const name of [...this.waiting.keys()]) this.answer(name, { behavior: "deny", message, final: true });
  }
}

/** The supervisor's side: the questions waiting in a run's spool. */
export class ApprovalInbox implements QuestionSource {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /** The oldest question without an answer. */
  next(): { name: string; question: HookQuestion } | undefined {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return undefined;
    }
    const answered = new Set(names.filter((n) => n.endsWith(".answer.json")));
    for (const name of names.filter((n) => QUESTION_FILE.test(n) && !answered.has(answerFile(n))).sort()) {
      const q = readJson<HookQuestion>(join(this.dir, name));
      if (q && typeof q.tool === "string" && q.input && typeof q.input === "object") return { name, question: q };
      // Not a question this version understands: answered, so the hook isn't left waiting.
      this.answer(name, { behavior: "deny", message: "hub couldn't read the question." });
    }
    return undefined;
  }

  answer(name: string, a: HookAnswer): void {
    writeAtomic(join(this.dir, answerFile(name)), a);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Ends every refusal the hook hands Claude (the run's own report leaves it out). */
export const REFUSED_TAIL = "Don't look for another way to do it: do the rest of the task and say what was refused.";

/**
 * `hub _approve-hook <dir>`: one hook event from Claude, read from stdin. Returns what to print (the
 * hook's JSON output), or undefined for no opinion.
 *
 * PermissionRequest: asks, and waits for the supervisor's answer; no answer by `waitMs` is a refusal.
 * PreToolUse: a command that asks to leave the sandbox always goes to a question, whatever the allow
 * rules say (they were written for commands that stay inside it).
 */
export async function approveHook(
  event: unknown,
  dir: string,
  opts: { waitMs: number; pollMs?: number; now?: () => number },
): Promise<Record<string, unknown> | undefined> {
  const e = (event && typeof event === "object" ? event : {}) as Record<string, unknown>;
  const tool = str(e.tool_name);
  const input = (e.tool_input && typeof e.tool_input === "object" ? e.tool_input : {}) as Record<string, unknown>;
  if (e.hook_event_name === "PreToolUse") {
    if (input.dangerouslyDisableSandbox !== true) return undefined;
    return {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "hub: a command outside the sandbox needs the requester's answer" },
    };
  }
  if (e.hook_event_name !== "PermissionRequest" || !tool) return undefined;
  const decision = (a: HookAnswer) => ({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision:
        a.behavior === "allow"
          ? { behavior: "allow" }
          : { behavior: "deny", message: `${a.message ?? "Refused by the requester (hub)."}${a.final === false ? "" : ` ${REFUSED_TAIL}`}` },
    },
  });
  // Asked in a file: a Claude token mustn't get into it. Nobody could be shown the whole of it either. By its shape:
  // Claude Code gives its hooks no token to compare with, and the saved one may have been replaced since.
  if (/sk-ant-oat[\w-]{30}/.test(JSON.stringify([tool, input]))) {
    return decision({ behavior: "deny", message: "It holds this machine's Claude token, which hub shows to nobody, so nobody can be asked. Ask again without it.", final: false });
  }
  const now = opts.now ?? Date.now;
  const name = `q-${String(now()).padStart(13, "0")}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  try {
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, name), { tool, input, at: now() } satisfies HookQuestion);
  } catch (err) {
    return decision({ behavior: "deny", message: `hub couldn't ask the requester (${(err as Error).message}).` });
  }
  const until = now() + opts.waitMs;
  while (now() < until) {
    const a = readJson<HookAnswer>(join(dir, answerFile(name)));
    if (a && (a.behavior === "allow" || a.behavior === "deny")) return decision(a);
    await sleep(opts.pollMs ?? 250);
  }
  return decision({ behavior: "deny", message: "Nobody answered in time (hub)." });
}
