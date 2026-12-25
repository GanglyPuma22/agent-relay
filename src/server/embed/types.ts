/** What every embedding provider here shares: the call the queue and search make, and how it fails. */
export type TaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export interface Embedder {
  /** One unit-length vector per text, in order. Throws EmbedError when the provider doesn't deliver them. */
  embed(texts: string[], taskType: TaskType): Promise<Float32Array[]>;
}

/** Carries enough detail for the queue to decide whether/how long to back off, without ever holding the API key or request text. */
export class EmbedError extends Error {
  status?: number;
  retryable: boolean;
  retryAfterMs?: number;
  /**
   * No request can succeed until the configuration changes: a bad or revoked
   * key (Gemini answers 400 "API key not valid"), no permission / API not
   * enabled (403), an unknown model (404), or vectors of another size than
   * hub.yaml says. Never counted against chunks.
   */
  config: boolean;

  constructor(message: string, opts: { status?: number; retryable: boolean; retryAfterMs?: number; config?: boolean }) {
    super(message);
    this.name = "EmbedError";
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
    this.config = opts.config ?? false;
  }
}

/** Parses an HTTP `Retry-After` header (seconds, per RFC) into milliseconds. */
export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds * 1000;
}
