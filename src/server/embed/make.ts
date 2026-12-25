import type { EmbedConfig } from "../../config/schema.ts";
import { GeminiEmbedder } from "./gemini.ts";
import { OpenAIEmbedder } from "./openai.ts";
import type { Embedder } from "./types.ts";

/** The embedder hub.yaml's `embed` section names, for `model`. */
export function makeEmbedder(e: EmbedConfig, o: { apiKey: string; model: string; timeoutMs?: number; fetch?: typeof fetch }): Embedder {
  if (e.provider === "gemini") return new GeminiEmbedder({ ...o, dims: e.dims });
  return new OpenAIEmbedder({
    ...o,
    baseUrl: e.base_url,
    dims: e.dims,
    sendDims: e.send_dims,
    queryPrefix: e.query_prefix,
    documentPrefix: e.document_prefix,
    batchSize: e.batch_size,
    timeoutMs: o.timeoutMs ?? e.timeout_seconds * 1000,
  });
}
