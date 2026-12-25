/**
 * "jev": TypeSafe Jev via OpenRouter's decisions endpoint (not a chat model
 * - a single-shot "choice" decision over criteria). Every failure throws
 * ClassifyError so callers never have to branch on a partial result.
 */
import type { ClassifyInput, ClassifyOutput, Classifier } from "./types.ts";
import { USER_AGENT } from "../../version.ts";
import { ClassifyError } from "./types.ts";

export interface JevClassifierOptions {
  url: string;
  model: string;
  /** Sent as `authorization: Bearer <apiKey>` when given; omitted entirely otherwise. */
  apiKey?: string;
  timeoutMs: number;
  /** Each call's outcome: null, or the error, without text from the provider. */
  onCall?: (error: string | null) => void;
  /** Injectable for tests; never call the real network in a test. */
  fetch?: typeof fetch;
}

interface JevChoiceAnswer {
  type?: string;
  choice?: unknown;
  probabilities?: unknown;
  confidence?: unknown;
}

interface JevResponse {
  answers?: { target?: JevChoiceAnswer };
  usage?: { cost?: unknown };
  error?: { message?: string; code?: string | number };
}

export function makeJevClassifier(opts: JevClassifierOptions): Classifier {
  const name = `jev:${opts.model}`;
  const fetchFn = opts.fetch ?? fetch;

  return {
    name,
    async classify(input: ClassifyInput): Promise<ClassifyOutput> {
      const start = performance.now();
      try {
        const optionIds = new Set(input.options.map((o) => o.id));

        const criteria: Record<string, string> = {};
        for (const o of input.options) criteria[o.id] = o.description;

        // "task" first, then each context key/value; a context key literally
        // named "task" never overrides the real task.
        const state: Record<string, string> = { task: input.task };
        for (const [k, v] of Object.entries(input.context)) {
          if (k === "task") continue;
          state[k] = v;
        }

        const headers: Record<string, string> = { "content-type": "application/json", "user-agent": USER_AGENT };
        if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

        const body = JSON.stringify({
          model: opts.model,
          state,
          questions: {
            target: {
              type: "choice",
              instructions: input.instructions,
              criteria,
            },
          },
        });

        let res: Response;
        try {
          res = await fetchFn(opts.url, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(opts.timeoutMs),
          });
        } catch (err) {
          const e = err as { name?: string } | undefined;
          if (e?.name === "TimeoutError") throw new ClassifyError(`${name}: timeout`);
          throw new ClassifyError(`${name}: network error`);
        }
        const latency_ms = Math.round(performance.now() - start);

        let parsed: JevResponse | null = null;
        try {
          parsed = (await res.json()) as JevResponse;
        } catch {
          parsed = null;
        }

        if (!res.ok) {
          const detail = parsed?.error?.message;
          throw new ClassifyError(
            detail ? `${name}: HTTP ${res.status}: ${detail.slice(0, 200)}` : `${name}: HTTP ${res.status}`,
          );
        }
        if (!parsed) throw new ClassifyError(`${name}: invalid response body`);

        const answer = parsed.answers?.target;
        if (!answer || typeof answer.choice !== "string") {
          throw new ClassifyError(`${name}: malformed response`);
        }
        if (!optionIds.has(answer.choice)) {
          throw new ClassifyError(`${name}: choice not among options`);
        }

        const rawProbs =
          answer.probabilities && typeof answer.probabilities === "object"
            ? (answer.probabilities as Record<string, unknown>)
            : {};
        const probs: Record<string, number> = {};
        for (const [id, v] of Object.entries(rawProbs)) {
          if (!optionIds.has(id)) throw new ClassifyError(`${name}: unknown option id in probabilities`);
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) probs[id] = v;
        }
        for (const id of optionIds) if (!(id in probs)) probs[id] = 0;
        const sum = Object.values(probs).reduce((a, b) => a + b, 0);
        if (sum <= 0) throw new ClassifyError(`${name}: probabilities sum to zero`);
        const probabilities: Record<string, number> = {};
        for (const [id, v] of Object.entries(probs)) probabilities[id] = v / sum;

        const choice = answer.choice;
        const rawConf = answer.confidence;
        const confidence =
          typeof rawConf === "number" && Number.isFinite(rawConf) && rawConf >= 0 && rawConf <= 1
            ? rawConf
            : (probabilities[choice] ?? 0);

        const rawCost = parsed.usage?.cost;
        const cost = typeof rawCost === "number" && Number.isFinite(rawCost) ? rawCost : null;

        opts.onCall?.(null);
        return { choice, probabilities, confidence, latency_ms, cost };
      } catch (err) {
        // What follows the status is the provider's text, which can quote the request.
        opts.onCall?.(err instanceof ClassifyError ? err.message.slice(name.length + 2).replace(/^(HTTP \d+).*/s, "$1") : "unexpected error");
        if (err instanceof ClassifyError) throw err;
        throw new ClassifyError(`${name}: unexpected error`);
      }
    },
  };
}
