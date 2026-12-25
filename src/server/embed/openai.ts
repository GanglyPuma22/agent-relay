/**
 * Embeddings from any OpenAI-compatible API: `POST <base_url>/embeddings`, which model gateways and
 * self-hosted servers speak too. Like GeminiEmbedder it only calls and checks; queue.ts retries.
 *
 * A gateway is set up by hand and may refuse or garble things in ways of its own, so no list of statuses can
 * tell a wrong setting (pause, nobody's fault) from a text it won't take (count it, go on with the others).
 * One ordinary word tells: when that fails too, it isn't the text.
 */
import { normalize } from "./quantize.ts";
import { EmbedError, parseRetryAfterMs, type Embedder, type TaskType } from "./types.ts";

export interface OpenAIEmbedderOptions {
  apiKey: string;
  /** The API's root, e.g. "https://gateway.example/v1". */
  baseUrl: string;
  model: string;
  dims: number;
  /** Ask for `dims` in the request, for a model that can shorten its vectors. */
  sendDims?: boolean;
  /** Put before each search, or each stored text, for a model trained with such a prefix. */
  queryPrefix?: string;
  documentPrefix?: string;
  /** Texts per request; a longer list is sent in several. */
  batchSize: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const SERVER_ERRORS_BEFORE_ASKING = 4;

export class OpenAIEmbedder implements Embedder {
  private readonly o: OpenAIEmbedderOptions;
  private readonly url: string;
  /** In a row. */
  private serverErrors = 0;

  constructor(o: OpenAIEmbedderOptions) {
    this.o = o;
    const url = new URL(o.baseUrl); // keeps a query some gateways need
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/embeddings`;
    this.url = url.href;
  }

  async embed(texts: string[], taskType: TaskType): Promise<Float32Array[]> {
    if (texts.length === 0) throw new Error("OpenAIEmbedder.embed: texts must not be empty");
    const prefix = (taskType === "RETRIEVAL_QUERY" ? this.o.queryPrefix : this.o.documentPrefix) ?? "";
    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += this.o.batchSize) {
      const input = texts.slice(i, i + this.o.batchSize).map((t) => prefix + t);
      try {
        vectors.push(...(await this.request(input)));
        this.serverErrors = 0;
      } catch (err) {
        // A search doesn't wait for a second call: it goes by words then.
        throw taskType === "RETRIEVAL_DOCUMENT" && err instanceof EmbedError ? await this.blame(err, prefix) : err;
      }
    }
    return vectors;
  }

  /** The error as the queue should take it: try later, wait for a setting, or it is these texts. */
  private async blame(err: EmbedError, prefix: string): Promise<EmbedError> {
    // A server in trouble answers 5xx to anything for a while; one text that breaks it does so every time.
    if (err.retryable && !((err.status ?? 0) >= 500 && ++this.serverErrors >= SERVER_ERRORS_BEFORE_ASKING)) return err;
    try {
      await this.request([`${prefix}hello`]);
      return new EmbedError(err.message, { status: err.status, retryable: false });
    } catch (again) {
      const e = again as EmbedError;
      return e.retryable ? e : new EmbedError(e.message, { status: e.status, retryable: false, config: true });
    }
  }

  private async request(input: string[]): Promise<Float32Array[]> {
    const { apiKey, model, dims, sendDims } = this.o;
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.url, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        // No encoding_format: floats are the default, and some gateways refuse the field.
        body: JSON.stringify({ model, input, ...(sendDims ? { dimensions: dims } : {}) }),
        // The key and the text go to the host hub.yaml names and nowhere else.
        redirect: "manual",
        signal: AbortSignal.timeout(this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch {
      throw new EmbedError(`no answer from ${new URL(this.url).host} (network error or timeout)`, { retryable: true });
    }

    if (!res.ok) {
      // The body stays out of the message: a gateway may repeat the text it was sent.
      await res.body?.cancel().catch(() => {});
      const { status } = res;
      throw new EmbedError(`embedding failed: status ${status}${status >= 300 && status < 400 ? ", a redirect, which hub doesn't follow: put the final address in embed.base_url" : ""}`, {
        status,
        retryable: status === 408 || status === 429 || status >= 500,
        retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
      });
    }

    const wrong = (what: string) => new EmbedError(`embedding failed: ${what}`, { retryable: false });
    let data: unknown;
    try {
      data = ((await res.json()) as { data?: unknown } | null)?.data;
    } catch {
      throw wrong("the answer was not JSON; is embed.base_url the API's root (…/v1)?");
    }
    if (!Array.isArray(data) || data.length !== input.length) throw wrong(`expected ${input.length} embeddings, got ${Array.isArray(data) ? data.length : "none"}`);

    const vectors: Float32Array[] = new Array(input.length);
    // An API that numbers none of them means their order. One that numbers only some can't be trusted on either.
    const numbered = data.some((row) => row?.index !== undefined);
    for (const [at, row] of (data as ({ index?: unknown; embedding?: unknown } | null)[]).entries()) {
      const index = (numbered ? row?.index : at) as number;
      if (!Number.isInteger(index) || index < 0 || index >= input.length || vectors[index]) throw wrong("the embeddings' index numbers repeat, are missing or don't fit the texts sent");
      const values = row?.embedding;
      if (!Array.isArray(values)) throw wrong("an embedding is not a list of numbers");
      if (values.length !== dims) throw wrong(`the model returns ${values.length} numbers per text and embed.dims says ${dims}; set dims to ${values.length}${sendDims ? "" : ", or send_dims: true if the model can shorten its vectors"}`);
      const v = normalize(Float32Array.from(values as number[]));
      if (values.some((x) => typeof x !== "number") || v.some((x) => !Number.isFinite(x)) || v.every((x) => x === 0)) throw wrong("a vector is empty or has something other than numbers in it");
      vectors[index] = v;
    }
    return vectors;
  }
}
