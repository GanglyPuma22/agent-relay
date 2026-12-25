/**
 * Minimal OpenAI-compatible chat client for `hub ask`: JSON-mode requests
 * to an ordered list of targets (opencode-go first, OpenRouter as the
 * fallback in the default config). A target that errors, times out, or
 * returns something that isn't the expected JSON is skipped for the next
 * one. Errors and call records carry names, HTTP status, finish reason, time
 * and token counts only — never the key, the prompt, or the model's text.
 */
import type { z } from "zod";
import { USER_AGENT } from "../version.ts";

export interface LlmTarget {
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  sessionHeader?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type Thinking = "none" | "low" | "medium" | "high" | "max";

export interface ChatJsonOptions {
  /** Sent in each target's `sessionHeader`, if it has one; stable across one ask's rounds. */
  sessionId: string;
  timeoutMs: number;
  maxTokens?: number;
  /** Sent as `reasoning_effort`; omitted, the model does what it does by default. */
  thinking?: Thinking;
  /** `performance.now()` after which no call is waited for. */
  deadline?: number;
  fetch?: typeof fetch;
  /** Every call, failed or not. */
  onCall?: (call: CallRecord) => void;
}

/** What one call to a model came to. */
export interface CallRecord {
  target: string;
  model: string;
  thinking?: Thinking;
  /** "ok", or why the reply couldn't be used. */
  result: string;
  ms: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Part of completion_tokens. */
  thinking_tokens?: number;
}

export interface ChatJsonResult<T> {
  value: T;
  target: string;
  model: string;
  ms: number;
  usage?: Usage;
}

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly attempts: { target: string; error: string }[],
  ) {
    super(message);
  }
}

/** Models sometimes wrap JSON in a ```json fence even in JSON mode. */
function extractJson(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return JSON.parse(fenced ? fenced[1]! : trimmed);
}

/** `cutOff`: the reply ran into its token limit. */
class CallError extends Error {
  constructor(message: string, readonly cutOff: boolean, readonly usage?: Usage) {
    super(message);
  }
}

async function callOnce(
  target: LlmTarget,
  messages: ChatMessage[],
  opts: ChatJsonOptions,
): Promise<{ content: string; stopped: string; cutOff: boolean; usage?: Usage }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${target.apiKey}`,
    "content-type": "application/json",
    "user-agent": USER_AGENT,
  };
  if (target.sessionHeader) headers[target.sessionHeader] = opts.sessionId;
  const res = await (opts.fetch ?? fetch)(`${target.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: target.model,
      // Text cut in the middle of an emoji isn't valid; a strict provider refuses the whole call.
      messages: messages.map((m) => ({ ...m, content: m.content.toWellFormed() })),
      response_format: { type: "json_object" },
      temperature: 0.2,
      // The one switch both opencode-go and OpenRouter take (measured 2026-12-22).
      ...(opts.thinking ? { reasoning_effort: opts.thinking } : {}),
      max_tokens: opts.maxTokens ?? 2000,
    }),
    signal: AbortSignal.timeout(Math.max(1, Math.min(opts.timeoutMs, (opts.deadline ?? Infinity) - performance.now()))),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    usage?: Usage;
  };
  const choice = body.choices?.[0];
  const out = body.usage?.completion_tokens;
  const thinking = body.usage?.completion_tokens_details?.reasoning_tokens;
  // Without this, a reply cut off while thinking and one the provider blanked look the same.
  const stopped = `${choice?.finish_reason ?? "no finish reason"}${out === undefined ? "" : `, ${out} tokens${thinking ? `, ${thinking} of them thinking` : ""}`}`;
  const content = choice?.message?.content;
  const cutOff = choice?.finish_reason === "length";
  if (typeof content !== "string" || !content.trim()) throw new CallError(`empty completion (${stopped})`, cutOff, body.usage);
  return { content, stopped, cutOff, usage: body.usage };
}

/**
 * Sends `messages` to each target in turn until one returns JSON matching `schema`. A reply that ran
 * into its token limit or the timeout was most likely still thinking, so that target is asked once
 * more with thinking off, which answers in seconds: at once after the limit, last after a timeout.
 * An API that refuses a request with that switch in it is asked once more without it.
 */
export async function chatJson<T>(
  targets: LlmTarget[],
  messages: ChatMessage[],
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  opts: ChatJsonOptions,
): Promise<ChatJsonResult<T>> {
  const attempts: { target: string; error: string }[] = [];
  const queue = targets.map((target) => ({ target, thinking: opts.thinking, last: false }));
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { target, thinking, last } = next;
    const start = performance.now();
    const done = (result: string, usage?: Usage) =>
      opts.onCall?.({
        target: target.name,
        model: target.model,
        thinking,
        result,
        ms: Math.round(performance.now() - start),
        prompt_tokens: usage?.prompt_tokens,
        completion_tokens: usage?.completion_tokens,
        thinking_tokens: usage?.completion_tokens_details?.reasoning_tokens,
      });
    try {
      const { content, stopped, cutOff, usage } = await callOnce(target, messages, { ...opts, thinking });
      let parsed: unknown;
      try {
        parsed = extractJson(content);
      } catch {
        throw new CallError(`completion was not JSON (${stopped})`, cutOff, usage);
      }
      const checked = schema.safeParse(parsed);
      if (!checked.success) throw new CallError(`completion JSON had the wrong shape (${stopped})`, false, usage);
      done("ok", usage);
      return { value: checked.data, target: target.name, model: target.model, ms: Math.round(performance.now() - start), usage };
    } catch (err) {
      const e = err as Error;
      const timedOut = e.name === "TimeoutError";
      const error = timedOut ? "timeout" : e.message;
      const call = e instanceof CallError ? e : undefined;
      const again = thinking !== "none" && !last && (timedOut || call?.cutOff);
      const refused = thinking !== undefined && !last && /^HTTP 4(00|22)$/.test(error);
      done(again ? `${error}; asking again without thinking` : refused ? `${error}; asking again without reasoning_effort` : error, call?.usage);
      attempts.push({ target: target.name, error });
      // After a timeout the others go first: this one may not be answering at all.
      if (again) queue[timedOut ? "push" : "unshift"]({ target, thinking: "none", last: true });
      if (refused) queue.unshift({ target, thinking: undefined, last: true });
    }
    if (opts.deadline !== undefined && performance.now() >= opts.deadline) break;
  }
  throw new LlmError(
    `all models failed: ${attempts.map((a) => `${a.target}: ${a.error}`).join("; ")}`,
    attempts,
  );
}
