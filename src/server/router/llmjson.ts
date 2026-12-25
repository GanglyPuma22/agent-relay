/**
 * "llm-json": any OpenAI-compatible chat endpoint (e.g. deepseek-v4-flash via
 * OpenRouter), prompted to return only a JSON probabilities object. The pick is
 * the argmax over the (renormalized) probabilities, and every failure throws
 * ClassifyError rather than coming back as a null pick + error string.
 */
import type { ClassifyInput, ClassifyOutput, Classifier } from "./types.ts";
import { ClassifyError } from "./types.ts";

export interface LlmJsonClassifierOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  /** Injectable for tests; never call the real network in a test. */
  fetch?: typeof fetch;
}

interface ChatResponse {
  choices?: { message?: { content?: unknown } }[];
  usage?: { cost?: unknown };
  error?: { message?: string; code?: string | number };
}

function systemPrompt(input: ClassifyInput): string {
  const lines = input.options.map((o) => `- ${o.id}: ${o.description}`).join("\n");
  return [
    lines,
    input.instructions,
    'Respond with ONLY a JSON object: {"probabilities": {"<option id>": number, ...}}',
    "probabilities must have one entry per option listed above, each between 0 and 1, summing to approximately 1.",
    "Do not include any text outside the JSON object.",
  ].join("\n\n");
}

function userMessage(input: ClassifyInput): string {
  const lines = [input.task];
  for (const [k, v] of Object.entries(input.context)) lines.push(`${k}: ${v}`);
  return lines.join("\n");
}

/** Strips a ```json fence if the model added one despite json_object mode. */
function extractJson(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return JSON.parse(fenced ? fenced[1]! : trimmed);
}

export function makeLlmJsonClassifier(opts: LlmJsonClassifierOptions): Classifier {
  const name = `llm-json:${opts.model}`;
  const fetchFn = opts.fetch ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  return {
    name,
    async classify(input: ClassifyInput): Promise<ClassifyOutput> {
      const start = performance.now();
      try {
        const optionIds = new Set(input.options.map((o) => o.id));

        const body = JSON.stringify({
          model: opts.model,
          messages: [
            { role: "system", content: systemPrompt(input) },
            { role: "user", content: userMessage(input) },
          ],
          response_format: { type: "json_object" },
          temperature: 0,
          // OpenRouter's own field, for the price; a strict API refuses what it doesn't know.
          ...(new URL(url).hostname === "openrouter.ai" ? { usage: { include: true } } : {}),
          max_tokens: 400,
        });

        let res: Response;
        try {
          res = await fetchFn(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${opts.apiKey}`,
              "content-type": "application/json",
            },
            body,
            signal: AbortSignal.timeout(opts.timeoutMs),
          });
        } catch (err) {
          const e = err as { name?: string } | undefined;
          if (e?.name === "TimeoutError") throw new ClassifyError(`${name}: timeout`);
          throw new ClassifyError(`${name}: network error`);
        }
        const latency_ms = Math.round(performance.now() - start);

        let parsed: ChatResponse | null = null;
        try {
          parsed = (await res.json()) as ChatResponse;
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

        const content = parsed.choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) {
          throw new ClassifyError(`${name}: empty completion`);
        }

        let obj: unknown;
        try {
          obj = extractJson(content);
        } catch {
          throw new ClassifyError(`${name}: completion was not JSON`);
        }
        if (typeof obj !== "object" || obj === null) {
          throw new ClassifyError(`${name}: completion JSON was not an object`);
        }
        const probsRaw = (obj as { probabilities?: unknown }).probabilities;
        if (typeof probsRaw !== "object" || probsRaw === null) {
          throw new ClassifyError(`${name}: missing probabilities`);
        }

        const probs: Record<string, number> = {};
        for (const [id, v] of Object.entries(probsRaw as Record<string, unknown>)) {
          if (!optionIds.has(id)) throw new ClassifyError(`${name}: unknown option id in probabilities`);
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) probs[id] = v;
        }
        for (const id of optionIds) if (!(id in probs)) probs[id] = 0;
        const sum = Object.values(probs).reduce((a, b) => a + b, 0);
        if (sum <= 0) throw new ClassifyError(`${name}: probabilities sum to zero`);
        const probabilities: Record<string, number> = {};
        for (const [id, v] of Object.entries(probs)) probabilities[id] = v / sum;

        if (input.options.length === 0) throw new ClassifyError(`${name}: no options provided`);
        let choice = input.options[0]!.id;
        let best = -Infinity;
        for (const o of input.options) {
          const v = probabilities[o.id] ?? 0;
          if (v > best) {
            best = v;
            choice = o.id;
          }
        }

        const rawCost = parsed.usage?.cost;
        const cost = typeof rawCost === "number" && Number.isFinite(rawCost) ? rawCost : null;

        return { choice, probabilities, confidence: probabilities[choice] ?? 0, latency_ms, cost };
      } catch (err) {
        if (err instanceof ClassifyError) throw err;
        throw new ClassifyError(`${name}: unexpected error`);
      }
    },
  };
}
