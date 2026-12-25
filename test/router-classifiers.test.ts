import { describe, expect, test } from "bun:test";
import type { ClassifyInput, RouteOptionCard } from "../src/server/router/types.ts";
import { ClassifyError } from "../src/server/router/types.ts";
import { makeJevClassifier } from "../src/server/router/jev.ts";
import { makeLlmJsonClassifier } from "../src/server/router/llmjson.ts";

interface CapturedRequest {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: unknown;
}

/** Builds a fake `fetch` that records every request it receives and returns `response`. */
function fakeFetch(response: Response, captured?: CapturedRequest[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    captured?.push({ url, method: init?.method, headers, body });
    return response;
  }) as unknown as typeof fetch;
}

const OPTIONS: RouteOptionCard[] = [
  { id: "laptop:codex", description: "Laptop running Codex" },
  { id: "laptop:claude", description: "Laptop running Claude" },
  { id: "owner", description: "Ask the owner directly" },
  { id: "atticpc:codex", description: "Atticpc running Codex" },
];

function baseInput(overrides?: Partial<ClassifyInput>): ClassifyInput {
  return {
    task: "Fix the flaky test in auth.test.ts",
    context: { node: "laptop", repo: "hub" },
    options: OPTIONS,
    instructions: "Pick where this task should run.",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Jev
// ---------------------------------------------------------------------------

function jevResponse(answer: Record<string, unknown>, usage?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ answers: { target: answer }, usage }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function jevErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, code: status } }), { status });
}

describe("Jev classifier: request shape", () => {
  test("sends the right URL, headers, and body (with apiKey)", async () => {
    const captured: CapturedRequest[] = [];
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "typesafe/jev-1.13",
      apiKey: "sk-secret",
      timeoutMs: 5000,
      fetch: fakeFetch(jevResponse({ type: "choice", choice: "laptop:codex", probabilities: { "laptop:codex": 1 } }), captured),
    });

    await classifier.classify(baseInput());

    expect(classifier.name).toBe("jev:typesafe/jev-1.13");
    expect(captured.length).toBe(1);
    const req = captured[0]!;
    expect(req.url).toBe("https://example.test/decide");
    expect(req.method).toBe("POST");
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("authorization")).toBe("Bearer sk-secret");
    expect(req.body).toEqual({
      model: "typesafe/jev-1.13",
      state: { task: "Fix the flaky test in auth.test.ts", node: "laptop", repo: "hub" },
      questions: {
        target: {
          type: "choice",
          instructions: "Pick where this task should run.",
          criteria: {
            "laptop:codex": "Laptop running Codex",
            "laptop:claude": "Laptop running Claude",
            owner: "Ask the owner directly",
            "atticpc:codex": "Atticpc running Codex",
          },
        },
      },
    });
  });

  test("omits the authorization header when no apiKey is given", async () => {
    const captured: CapturedRequest[] = [];
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: fakeFetch(jevResponse({ type: "choice", choice: "laptop:codex", probabilities: { "laptop:codex": 1 } }), captured),
    });

    await classifier.classify(baseInput());

    expect(captured[0]!.headers.has("authorization")).toBe(false);
  });

  test("a context key literally named \"task\" never overrides the real task", async () => {
    const captured: CapturedRequest[] = [];
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: fakeFetch(jevResponse({ type: "choice", choice: "laptop:codex", probabilities: { "laptop:codex": 1 } }), captured),
    });

    await classifier.classify(baseInput({ context: { task: "an impostor task", node: "laptop" } }));

    const body = captured[0]!.body as { state: Record<string, string> };
    expect(body.state.task).toBe("Fix the flaky test in auth.test.ts");
    expect(body.state.node).toBe("laptop");
  });
});

describe("Jev classifier: response handling", () => {
  test("parses a normal response", async () => {
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "typesafe/jev-1.13",
      timeoutMs: 5000,
      fetch: fakeFetch(
        jevResponse(
          {
            type: "choice",
            choice: "laptop:codex",
            probabilities: { "laptop:codex": 0.96, "laptop:claude": 0.04, owner: 0, "atticpc:codex": 0 },
            confidence: 0.94,
          },
          { cost: 0.00003045 },
        ),
      ),
    });

    const out = await classifier.classify(baseInput());

    expect(out.choice).toBe("laptop:codex");
    expect(out.confidence).toBe(0.94);
    expect(out.cost).toBe(0.00003045);
    expect(out.probabilities).toEqual({ "laptop:codex": 0.96, "laptop:claude": 0.04, owner: 0, "atticpc:codex": 0 });
    expect(out.latency_ms).toBeGreaterThanOrEqual(0);
  });

  test("missing confidence falls back to the top (renormalized) probability", async () => {
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: fakeFetch(
        jevResponse({
          type: "choice",
          choice: "laptop:codex",
          probabilities: { "laptop:codex": 0.6, "laptop:claude": 0.4, owner: 0, "atticpc:codex": 0 },
        }),
      ),
    });

    const out = await classifier.classify(baseInput());

    expect(out.confidence).toBe(0.6);
  });

  test("probabilities that sum to 0.5 get renormalized to sum 1", async () => {
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: fakeFetch(
        jevResponse({
          type: "choice",
          choice: "laptop:codex",
          probabilities: { "laptop:codex": 0.3, "laptop:claude": 0.2, owner: 0, "atticpc:codex": 0 },
        }),
      ),
    });

    const out = await classifier.classify(baseInput());

    expect(out.probabilities["laptop:codex"]).toBeCloseTo(0.6, 10);
    expect(out.probabilities["laptop:claude"]).toBeCloseTo(0.4, 10);
    const sum = Object.values(out.probabilities).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  test("an unknown option id in probabilities throws ClassifyError", async () => {
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: fakeFetch(
        jevResponse({
          type: "choice",
          choice: "laptop:codex",
          probabilities: { "laptop:codex": 0.9, "not-a-real-option": 0.1 },
        }),
      ),
    });

    await expect(classifier.classify(baseInput())).rejects.toThrow(ClassifyError);
  });

  test("a choice outside the option set throws ClassifyError", async () => {
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: fakeFetch(
        jevResponse({
          type: "choice",
          choice: "not-a-real-option",
          probabilities: { "laptop:codex": 1 },
        }),
      ),
    });

    await expect(classifier.classify(baseInput())).rejects.toThrow(ClassifyError);
  });

  test("HTTP 400 with a provider error message throws ClassifyError with the status and message, but not the key or the task", async () => {
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      apiKey: "sk-super-secret-key",
      timeoutMs: 5000,
      fetch: fakeFetch(jevErrorResponse(400, "criteria must be non-empty")),
    });

    try {
      await classifier.classify(baseInput({ task: "a very sensitive task description" }));
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ClassifyError);
      const msg = (err as Error).message;
      expect(msg).toContain("400");
      expect(msg).toContain("criteria must be non-empty");
      expect(msg).not.toContain("sk-super-secret-key");
      expect(msg).not.toContain("a very sensitive task description");
    }
  });

  test("a timeout throws a ClassifyError whose message ends with 'timeout'", async () => {
    const throwingFetch = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    const classifier = makeJevClassifier({
      url: "https://example.test/decide",
      model: "m",
      timeoutMs: 5000,
      fetch: throwingFetch,
    });

    try {
      await classifier.classify(baseInput());
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ClassifyError);
      expect((err as Error).message.endsWith("timeout")).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// llm-json
// ---------------------------------------------------------------------------

function chatResponse(content: string, cost?: number): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }], usage: cost !== undefined ? { cost } : undefined }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function chatErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

describe("llm-json classifier: request shape", () => {
  test("strips trailing slashes from baseUrl and posts the right body shape", async () => {
    const captured: CapturedRequest[] = [];
    const content = JSON.stringify({
      probabilities: { "laptop:codex": 1, "laptop:claude": 0, owner: 0, "atticpc:codex": 0 },
    });
    const classifier = makeLlmJsonClassifier({
      baseUrl: "https://openrouter.ai/api/v1//",
      model: "deepseek/deepseek-v4-flash",
      apiKey: "sk-secret",
      timeoutMs: 5000,
      fetch: fakeFetch(chatResponse(content), captured),
    });

    await classifier.classify(baseInput());

    expect(classifier.name).toBe("llm-json:deepseek/deepseek-v4-flash");
    const req = captured[0]!;
    expect(req.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(req.headers.get("authorization")).toBe("Bearer sk-secret");
    expect(req.headers.get("content-type")).toBe("application/json");

    const body = req.body as {
      model: string;
      messages: { role: string; content: string }[];
      response_format: unknown;
      temperature: number;
      usage: unknown;
      max_tokens: number;
    };
    expect(body.model).toBe("deepseek/deepseek-v4-flash");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.temperature).toBe(0);
    expect(body.usage).toEqual({ include: true });
    expect(body.max_tokens).toBe(400);
    expect(body.messages[0]!.role).toBe("system");
    expect(body.messages[0]!.content).toContain("- laptop:codex: Laptop running Codex");
    expect(body.messages[0]!.content).toContain("Pick where this task should run.");
    expect(body.messages[1]!.role).toBe("user");
    expect(body.messages[1]!.content).toBe("Fix the flaky test in auth.test.ts\nnode: laptop\nrepo: hub");

    // OpenRouter's own field stays there: a strict API refuses what it doesn't know.
    await makeLlmJsonClassifier({ baseUrl: "https://gateway.example/v1", model: "m", apiKey: "k", timeoutMs: 5000, fetch: fakeFetch(chatResponse(content), captured) }).classify(baseInput());
    expect(captured[1]!.body).not.toHaveProperty("usage");
  });
});

describe("llm-json classifier: response handling", () => {
  test("parses a fenced ```json answer and reports cost", async () => {
    const content =
      '```json\n{"probabilities": {"laptop:codex":0.7,"laptop:claude":0.3,"owner":0,"atticpc:codex":0}}\n```';
    const classifier = makeLlmJsonClassifier({
      baseUrl: "https://example.test",
      model: "m",
      apiKey: "k",
      timeoutMs: 5000,
      fetch: fakeFetch(chatResponse(content, 0.001)),
    });

    const out = await classifier.classify(baseInput());

    expect(out.choice).toBe("laptop:codex");
    expect(out.confidence).toBeCloseTo(0.7, 10);
    expect(out.cost).toBe(0.001);
  });

  test("argmax ties break toward the first option in input.options order", async () => {
    const content = JSON.stringify({
      probabilities: { "laptop:codex": 0.5, "laptop:claude": 0.5, owner: 0, "atticpc:codex": 0 },
    });
    const classifier = makeLlmJsonClassifier({
      baseUrl: "https://example.test",
      model: "m",
      apiKey: "k",
      timeoutMs: 5000,
      fetch: fakeFetch(chatResponse(content)),
    });

    const out = await classifier.classify(baseInput());

    expect(out.choice).toBe("laptop:codex");
  });

  test("an unknown option id in probabilities throws ClassifyError", async () => {
    const content = JSON.stringify({ probabilities: { "laptop:codex": 0.9, "not-a-real-option": 0.1 } });
    const classifier = makeLlmJsonClassifier({
      baseUrl: "https://example.test",
      model: "m",
      apiKey: "k",
      timeoutMs: 5000,
      fetch: fakeFetch(chatResponse(content)),
    });

    await expect(classifier.classify(baseInput())).rejects.toThrow(ClassifyError);
  });

  test("HTTP 400 with a provider error message throws ClassifyError with the status and message, but not the key or the task", async () => {
    const classifier = makeLlmJsonClassifier({
      baseUrl: "https://example.test",
      model: "m",
      apiKey: "sk-super-secret",
      timeoutMs: 5000,
      fetch: fakeFetch(chatErrorResponse(400, "invalid model id")),
    });

    try {
      await classifier.classify(baseInput({ task: "a very sensitive task description" }));
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ClassifyError);
      const msg = (err as Error).message;
      expect(msg).toContain("400");
      expect(msg).toContain("invalid model id");
      expect(msg).not.toContain("sk-super-secret");
      expect(msg).not.toContain("a very sensitive task description");
    }
  });

  test("a timeout throws a ClassifyError whose message ends with 'timeout'", async () => {
    const throwingFetch = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    const classifier = makeLlmJsonClassifier({
      baseUrl: "https://example.test",
      model: "m",
      apiKey: "k",
      timeoutMs: 5000,
      fetch: throwingFetch,
    });

    try {
      await classifier.classify(baseInput());
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ClassifyError);
      expect((err as Error).message.endsWith("timeout")).toBe(true);
    }
  });
});
