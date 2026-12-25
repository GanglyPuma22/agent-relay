/**
 * What an agent learns about a dispatched run from the harness's own event
 * stream (`claude -p --output-format stream-json`, `codex exec --json`).
 * Parsers are fed one stdout line at a time and never throw.
 */

import type { QuotaWindowWire, RunWork } from "../../shared/api.ts";

export type RunErrorKind = "rate_limit" | "auth" | "model" | "preflight" | "empty" | "other";

export interface RunUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
}

export interface RunObservation {
  /** The harness's session/thread id: claude `session_id`, codex `thread_id`. */
  sessionNativeId?: string;
  /** The model the harness reports using (claude `system/init.model`). */
  model?: string;
  /** Final answer: claude `result.result` on success; codex's last `agent_message`. */
  finalText?: string;
  /** Harness-reported outcome: true = finished OK, false = errored, undefined = no terminal event seen yet. */
  ok?: boolean;
  /** One line, <= 500 chars, when ok === false (or the last error event seen). */
  error?: string;
  errorKind?: RunErrorKind;
  usage?: RunUsage;
  /**
   * Latest rate-limit state the harness reported (claude `rate_limit_event`):
   * `resets_at` in epoch ms, `window` the limit that applies, `windows` the
   * account's usage per window.
   */
  rateLimit?: { status: string; resets_at?: number; window?: string; windows?: QuotaWindowWire[] };
  /** One line, <= 200 chars, describing the most recent step; for progress reports. */
  activity?: string;
  /**
   * The harness started work: a tool call (claude), or any item but a warning (codex). A model
   * failure after that isn't "the model is unavailable", so the hub won't re-run it on another model.
   */
  worked?: boolean;
  /** The last text the agent wrote, whether or not it ended up as the final message (claude). */
  lastText?: string;
  /**
   * Work the agent put off past the end of its turn (its last call was a wake-up or watcher, or a
   * background task never reported back). The run ends with the turn, so that work never finishes.
   */
  deferred?: string;
  /** Harness explicitly finished waiting for user input. */
  needsInput?: string;
  /** Actions the harness refused (permission rules, approval policy, OS sandbox). */
  denials?: { tool: string; input: string; message: string }[];
  /** What the tool calls came to: how many ran, were refused, or couldn't. */
  work?: RunWork;
  /** Lines consumed, and how many of them weren't JSON. */
  lines: number;
  badLines: number;
}

export interface StreamParser {
  /** Feed one line of harness stdout (a trailing \r or \n is tolerated). Never throws. */
  push(line: string): void;
  /** A snapshot copy of what has been learned so far. */
  observe(): RunObservation;
}

/**
 * Claude tools that act after the turn ends (a wake-up, a watcher, a background workflow). A hub run
 * ends with its turn, so they're removed from runs; CLAUDE_CODE_DISABLE_BACKGROUND_TASKS/_CRON don't
 * remove these (2.1.285).
 */
export const DEFERRED_TOOLS = ["ScheduleWakeup", "Monitor", "Workflow"];
