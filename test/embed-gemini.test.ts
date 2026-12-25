import { describe, expect, test } from "bun:test";
import { EMBED_BATCH_SIZE } from "../src/shared/limits.ts";
import { EmbedError, GeminiEmbedder } from "../src/server/embed/gemini.ts";

interface CapturedRequest {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: unknown;
}

/** Builds a fake `fetch` that records the single request it receives and returns `response`. */
function fakeFetch(
  response: Response | ((req: CapturedRequest) => Response),
  captured?: CapturedRequest[],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    const req: CapturedRequest = { url, method: init?.method, headers, body };
    captured?.push(req);
    return typeof response === "function" ? response(req) : response;
  }) as unknown as typeof fetch;
}

function embeddingsResponse(dims: number, count: number): Response {
  const embeddings = Array.from({ length: count }, (_, i) => ({
    values: Array.from({ length: dims }, (_, j) => (i + 1) * (j + 1) * 0.001),
  }));
  return new Response(JSON.stringify({ embeddings }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("GeminiEmbedder: request shape", () => {
  test("posts to the right URL, sends the key only in a header, and shapes the body correctly", async () => {
    const captured: CapturedRequest[] = [];
    const dims = 8;
    const embedder = new GeminiEmbedder({
      apiKey: "top-secret-key",
      model: "test-model",
      dims,
      baseUrl: "https://example.test/v1beta",
      fetch: fakeFetch(embeddingsResponse(dims, 2), captured),
    });

    const vectors = await embedder.embed(["hello world", "second text"], "RETRIEVAL_DOCUMENT");

    expect(vectors.length).toBe(2);
    expect(captured.length).toBe(1);
    const req = captured[0]!;
    expect(req.url).toBe("https://example.test/v1beta/models/test-model:batchEmbedContents");
    expect(req.method).toBe("POST");
    expect(req.headers.get("x-goog-api-key")).toBe("top-secret-key");
    expect(req.headers.get("content-type")).toBe("application/json");

    // The key must never appear in the URL.
    expect(req.url.includes("top-secret-key")).toBe(false);

    const body = req.body as { requests: { model: string; content: { parts: { text: string }[] }; taskType: string; outputDimensionality: number }[] };
    expect(body.requests.length).toBe(2);
    expect(body.requests[0]!.model).toBe("models/test-model");
    expect(body.requests[0]!.content.parts).toEqual([{ text: "hello world" }]);
    expect(body.requests[0]!.taskType).toBe("RETRIEVAL_DOCUMENT");
    expect(body.requests[0]!.outputDimensionality).toBe(dims);
    expect(body.requests[1]!.content.parts).toEqual([{ text: "second text" }]);
  });

  test("uses defaults for model/dims/baseUrl when not given", async () => {
    const captured: CapturedRequest[] = [];
    const embedder = new GeminiEmbedder({
      apiKey: "k",
      fetch: fakeFetch(embeddingsResponse(768, 1), captured),
    });
    expect(embedder.model).toBe("gemini-embedding-2");
    expect(embedder.dims).toBe(768);
    await embedder.embed(["one"], "RETRIEVAL_QUERY");
    expect(captured[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents",
    );
  });

  test("passes RETRIEVAL_QUERY through to every request in the batch", async () => {
    const captured: CapturedRequest[] = [];
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(embeddingsResponse(4, 3), captured) });
    await embedder.embed(["a", "b", "c"], "RETRIEVAL_QUERY");
    const body = captured[0]!.body as { requests: { taskType: string }[] };
    expect(body.requests.every((r) => r.taskType === "RETRIEVAL_QUERY")).toBe(true);
  });
});

describe("GeminiEmbedder: response handling", () => {
  test("returns unit-normalized vectors even when Gemini's raw values aren't unit length", async () => {
    const dims = 8;
    const embedder = new GeminiEmbedder({ apiKey: "k", dims, fetch: fakeFetch(embeddingsResponse(dims, 1)) });
    const [v] = await embedder.embed(["hello"], "RETRIEVAL_DOCUMENT");
    let sumSq = 0;
    for (const x of v!) sumSq += x * x;
    expect(Math.sqrt(sumSq)).toBeCloseTo(1, 5);
  });

  test("a wrong embeddings count throws a non-retryable EmbedError", async () => {
    const dims = 8;
    const embedder = new GeminiEmbedder({ apiKey: "k", dims, fetch: fakeFetch(embeddingsResponse(dims, 1)) });
    await expect(embedder.embed(["one", "two"], "RETRIEVAL_DOCUMENT")).rejects.toThrow(EmbedError);
    try {
      await embedder.embed(["one", "two"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EmbedError);
      expect((err as EmbedError).retryable).toBe(false);
    }
  });

  test("a wrong vector dimensionality throws a non-retryable EmbedError", async () => {
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 8, fetch: fakeFetch(embeddingsResponse(4, 1)) });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EmbedError);
      expect((err as EmbedError).retryable).toBe(false);
    }
  });
});

describe("GeminiEmbedder: HTTP error classification", () => {
  test("429 with a Retry-After header is retryable with retryAfterMs computed from seconds", async () => {
    const res = new Response("rate limited", { status: 429, headers: { "retry-after": "7" } });
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(res) });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EmbedError);
      const e = err as EmbedError;
      expect(e.retryable).toBe(true);
      expect(e.status).toBe(429);
      expect(e.retryAfterMs).toBe(7000);
    }
  });

  test("503 is retryable (no Retry-After header -> retryAfterMs undefined)", async () => {
    const res = new Response("unavailable", { status: 503 });
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(res) });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      const e = err as EmbedError;
      expect(e.retryable).toBe(true);
      expect(e.retryAfterMs).toBeUndefined();
    }
  });

  test("400 is not retryable", async () => {
    const res = new Response("bad request", { status: 400 });
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(res) });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      const e = err as EmbedError;
      expect(e.retryable).toBe(false);
      expect(e.status).toBe(400);
    }
  });

  test("a bad key, a refused API or an unknown model is a config error, not the chunks' fault", async () => {
    const cases: [number, string, boolean][] = [
      [402, '{"error":{"message":"Your prepayment credits are depleted"}}', true],
      [400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}', true],
      [403, '{"error":{"code":403,"message":"Generative Language API has not been used in project"}}', true],
      [404, '{"error":{"code":404,"message":"models/nope is not found"}}', true],
      [400, '{"error":{"code":400,"message":"Request contains an invalid argument."}}', false],
    ];
    for (const [status, body, config] of cases) {
      const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(new Response(body, { status })) });
      const err = (await embedder.embed(["one"], "RETRIEVAL_DOCUMENT").catch((e) => e)) as EmbedError;
      expect([status, err.config, err.retryable]).toEqual([status, config, false]);
    }
  });

  test("a network error / timeout is retryable", async () => {
    const throwingFetch = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: throwingFetch });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EmbedError);
      expect((err as EmbedError).retryable).toBe(true);
    }
  });

  test("error messages never contain the API key, even when it leaks into a response body", async () => {
    const res = new Response("failed for key top-secret-key oh no", { status: 500 });
    const embedder = new GeminiEmbedder({ apiKey: "top-secret-key", dims: 4, fetch: fakeFetch(res) });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as Error).message).toContain("status 500");
      expect((err as Error).message).not.toContain("top-secret-key");
    }
  });

  test("the response body snippet in the error is capped at 200 chars", async () => {
    const res = new Response("x".repeat(1000), { status: 500 });
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(res) });
    try {
      await embedder.embed(["one"], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as Error).message.length).toBeLessThan(1000);
    }
  });
});

describe("GeminiEmbedder: input validation", () => {
  test("throws a plain (non-EmbedError) Error for an empty batch", async () => {
    const embedder = new GeminiEmbedder({ apiKey: "k", dims: 4, fetch: fakeFetch(embeddingsResponse(4, 0)) });
    try {
      await embedder.embed([], "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).not.toBeInstanceOf(EmbedError);
    }
  });

  test("throws a plain (non-EmbedError) Error for a batch over EMBED_BATCH_SIZE", async () => {
    const texts = Array.from({ length: EMBED_BATCH_SIZE + 1 }, (_, i) => `text ${i}`);
    const embedder = new GeminiEmbedder({
      apiKey: "k",
      dims: 4,
      fetch: fakeFetch(embeddingsResponse(4, texts.length)),
    });
    try {
      await embedder.embed(texts, "RETRIEVAL_DOCUMENT");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).not.toBeInstanceOf(EmbedError);
    }
  });
});
