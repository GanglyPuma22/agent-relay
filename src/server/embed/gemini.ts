/**
 * Thin client for Gemini's `batchEmbedContents` endpoint. Deliberately
 * dumb: one HTTP call in, one array of normalized vectors out (or a typed
 * EmbedError describing whether the caller should retry). The retry/backoff
 * policy itself lives in queue.ts, not here, so this class stays trivially
 * testable with a fake `fetch`.
 */
import { DEFAULT_EMBED_MODEL, GEMINI_URL } from "../../config/models.ts";
import { EMBED_BATCH_SIZE } from "../../shared/limits.ts";
import { normalize } from "./quantize.ts";
import { EmbedError, parseRetryAfterMs, type Embedder, type TaskType } from "./types.ts";

export { EmbedError, type TaskType };

export interface EmbedderOptions {
  apiKey: string;
  /** Defaults to the model this pipeline is designed around. */
  model?: string;
  /** Output vector dimensionality requested from Gemini. */
  dims?: number;
  baseUrl?: string;
  /** Injectable for tests; never call the real network in a test. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_MODEL = DEFAULT_EMBED_MODEL;
const DEFAULT_DIMS = 768;
const DEFAULT_TIMEOUT_MS = 60_000;

async function readBodySnippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return "";
  }
}

export class GeminiEmbedder implements Embedder {
  readonly model: string;
  readonly dims: number;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(o: EmbedderOptions) {
    this.apiKey = o.apiKey;
    this.model = o.model ?? DEFAULT_MODEL;
    this.dims = o.dims ?? DEFAULT_DIMS;
    this.baseUrl = o.baseUrl ?? GEMINI_URL;
    this.fetchFn = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Embeds a batch of texts in one HTTP call. Throws a plain Error (a
   * caller bug, not a retryable condition) for an empty or oversized batch;
   * throws EmbedError for anything HTTP/response-shape related. Vectors
   * are unit-normalized before being returned so downstream dot products
   * are cosine similarities.
   */
  async embed(texts: string[], taskType: TaskType): Promise<Float32Array[]> {
    if (texts.length === 0) throw new Error("GeminiEmbedder.embed: texts must not be empty");
    if (texts.length > EMBED_BATCH_SIZE) {
      throw new Error(`GeminiEmbedder.embed: ${texts.length} texts exceeds EMBED_BATCH_SIZE (${EMBED_BATCH_SIZE})`);
    }

    const url = `${this.baseUrl}/models/${this.model}:batchEmbedContents`;
    const body = {
      requests: texts.map((text) => ({
        model: `models/${this.model}`,
        content: { parts: [{ text }] },
        taskType,
        outputDimensionality: this.dims,
      })),
    };

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "x-goog-api-key": this.apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Network failure or timeout: transient, worth retrying.
      throw new EmbedError("gemini embed request failed (network error or timeout)", { retryable: true });
    }

    if (!res.ok) {
      const raw = (await readBodySnippet(res)).replace(/\s+/g, " ");
      const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
      const config = [401, 402, 403, 404].includes(res.status) || (res.status === 400 && /api[ _]?key/i.test(raw));
      // Gemini doesn't echo keys, but a proxy might; the message ends up in logs.
      const snippet = this.apiKey.length >= 8 ? raw.split(this.apiKey).join("[key]") : raw;
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      throw new EmbedError(`gemini embed failed: status ${res.status}: ${snippet}`, {
        status: res.status,
        retryable,
        retryAfterMs,
        config,
      });
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new EmbedError("gemini embed: response body was not valid JSON", { retryable: false });
    }

    const embeddings = (parsed as { embeddings?: unknown } | null)?.embeddings;
    if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
      const got = Array.isArray(embeddings) ? embeddings.length : "none";
      throw new EmbedError(`gemini embed: expected ${texts.length} embeddings, got ${got}`, { retryable: false });
    }

    const vectors: Float32Array[] = [];
    for (const entry of embeddings) {
      const values = (entry as { values?: unknown } | null)?.values;
      if (!Array.isArray(values) || values.length !== this.dims) {
        const got = Array.isArray(values) ? values.length : "none";
        throw new EmbedError(`gemini embed: expected ${this.dims}-dim vector, got ${got}`, { retryable: false });
      }
      vectors.push(normalize(Float32Array.from(values as number[])));
    }
    return vectors;
  }
}
