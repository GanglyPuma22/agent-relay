/**
 * One directory per dispatched run, under <dataDir>/runs/<id>/. It is the
 * only state shared by the agent, the run's supervisor and the reconciler,
 * so every write that another process reads is atomic (tmp + rename).
 *
 *   spec.json         the claimed job; written by the agent before launch
 *   supervisor.pid    written by the supervisor when it starts
 *   supervisor.alive  the supervisor's clock, rewritten every ALIVE_EVERY_MS
 *   supervisor.busy   until when that clock may stand still: the supervisor is in git (a large checkout), which blocks it
 *   child.pid         the harness process (group leader on Linux)
 *   child.start       that process's start token (see processStartToken)
 *   events.jsonl      harness stdout, verbatim
 *   stderr.log        harness stderr, verbatim
 *   supervisor.log    the supervisor's own log
 *   final.md          codex -o output
 *   cancel            present = the hub asked for this run to stop
 *   exit.json         the outcome; written once, before any report
 *   reported          present = the hub has the outcome; nothing left to do
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JobSpec, RunChanges, RunRateLimitWire, RunWork, TerminalRunState, Preflight, RunDenial } from "../../shared/api.ts";
import type { RunErrorKind, RunUsage } from "./types.ts";

const RUN_ID = /^r[a-z0-9]{6}$/;
/** How often a supervisor rewrites supervisor.alive, and how old it may get before the supervisor counts as gone. */
export const ALIVE_EVERY_MS = 10_000;
export const ALIVE_STALE_MS = 60_000;
/** Longest one git step of setting a run up may take (a worktree of a large repo, a fetch). */
export const CHECKOUT_TIMEOUT_MS = 10 * 60_000;
/** Longest a supervisor may be silent while it sets a run up: a fetch, a checkout and the small steps around them. */
export const SETUP_BUSY_MS = 2 * CHECKOUT_TIMEOUT_MS + 5 * 60_000;

export interface SpoolSpec {
  job: JobSpec;
  claimed_at: number;
  /** This node's hub.yaml entry for the job's harness (bin, node_bin, helper...), as of the claim. */
  harness_config?: Record<string, unknown>;
  /** hub.yaml redact.extra_patterns, applied to what the run reports. */
  redact_patterns?: string[];
  /** This node's hub.yaml run_path, as of the claim: directories put first on the run's PATH. */
  run_path?: string[];
}

export interface ExitRecord {
  /** An edit run in a git folder: what it left there. */
  changes?: RunChanges;
  state: TerminalRunState;
  exit_code?: number | null;
  final_text?: string;
  error?: string;
  error_kind?: RunErrorKind;
  question?: string;
  session_native_id?: string;
  /** The exact model that ran, when it differs from or refines the job's (a family alias, a Claude alias). */
  model_resolved?: string;
  /** The OpenClaw helper reference (what a reply follows up on). */
  harness_ref?: string;
  usage?: RunUsage;
  cwd?: string;
  branch?: string;
  /** The harness's last usage-limit reading (claude), for the hub's quota ledger. */
  rate_limit?: RunRateLimitWire;
  /** What the node resolved before starting (always sent for a failed preflight or a --check). */
  preflight?: Preflight;
  denials?: RunDenial[];
  /** What its tool calls came to (not for OpenClaw, which doesn't say). */
  work?: RunWork;
  finished_at: number;
}

export function runsDir(dataDir: string): string {
  return join(dataDir, "runs");
}

export class Spool {
  readonly dir: string;
  constructor(
    dataDir: string,
    readonly id: string,
  ) {
    if (!RUN_ID.test(id)) throw new Error(`bad run id: ${id}`);
    this.dir = join(runsDir(dataDir), id);
  }

  path(name: string): string {
    return join(this.dir, name);
  }

  has(name: string): boolean {
    return existsSync(this.path(name));
  }

  writeAtomic(name: string, content: string): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = this.path(`.${name}.${process.pid}.tmp`);
    writeFileSync(tmp, content);
    renameSync(tmp, this.path(name));
  }

  readJson<T>(name: string): T | undefined {
    try {
      return JSON.parse(readFileSync(this.path(name), "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  readPid(name: "supervisor.pid" | "child.pid"): number | undefined {
    try {
      const pid = Number(readFileSync(this.path(name), "utf8").trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  /** A small text file's contents, trimmed, or undefined. */
  text(name: string): string | undefined {
    try {
      return readFileSync(this.path(name), "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** When the supervisor last said it was alive (its own clock), or undefined. */
  aliveAt(): number | undefined {
    const t = Number(this.text("supervisor.alive"));
    return Number.isFinite(t) && t > 0 ? t : undefined;
  }

  /** Until when the supervisor said it may be too busy to rewrite supervisor.alive (its own clock), or undefined. */
  busyUntil(): number | undefined {
    const t = Number(this.text("supervisor.busy"));
    return Number.isFinite(t) && t > 0 ? t : undefined;
  }

  spec(): SpoolSpec | undefined {
    return this.readJson<SpoolSpec>("spec.json");
  }

  exit(): ExitRecord | undefined {
    return this.readJson<ExitRecord>("exit.json");
  }

  /** Last `bytes` of a text file, or "" when it doesn't exist. */
  tail(name: string, bytes = 2000): string {
    try {
      const buf = readFileSync(this.path(name));
      return buf.subarray(Math.max(0, buf.length - bytes)).toString("utf8");
    } catch {
      return "";
    }
  }

  ageMs(now: number): number {
    try {
      return now - statSync(this.dir).mtimeMs;
    } catch {
      return 0;
    }
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Every run spool under <dataDir>/runs. */
export function listSpools(dataDir: string): Spool[] {
  let names: string[];
  try {
    names = readdirSync(runsDir(dataDir));
  } catch {
    return [];
  }
  return names.filter((n) => RUN_ID.test(n)).map((n) => new Spool(dataDir, n));
}
