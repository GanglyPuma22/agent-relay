import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  defaultSpawn,
  DelegatedSessionsClient,
  DelegatedSessionsError,
  modelIntent,
  type DelegatedSessionsOptions,
  type SpawnImpl,
  type SpawnResult,
} from "../src/agent/exec/openclaw.ts";

const BASE_OPTS: DelegatedSessionsOptions = { node: "/fake/node", script: "/fake/openclaw-delegated-sessions.mjs" };

interface HelperRequest {
  protocolVersion: number;
  requestId: string;
  operation: string;
  payload: Record<string, unknown>;
}

interface RecordedCall {
  argv: string[];
  opts: { stdin: string; env: Record<string, string>; timeoutMs: number };
  request: HelperRequest;
}

/** Records every call and lets each test script the (partial) SpawnResult for it; unset fields default to a clean exit with empty output. */
function fakeSpawn(respond: (call: RecordedCall) => Partial<SpawnResult>): { spawnImpl: SpawnImpl; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const spawnImpl: SpawnImpl = async (argv, opts) => {
    const request = JSON.parse(opts.stdin) as HelperRequest;
    const call: RecordedCall = { argv, opts, request };
    calls.push(call);
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...respond(call) };
  };
  return { spawnImpl, calls };
}

/** A well-formed `ok:true` helper response line for the given call. */
function okStdout(call: RecordedCall, result: unknown): string {
  return `${JSON.stringify({
    protocolVersion: 1,
    requestId: call.request.requestId,
    ok: true,
    operation: call.request.operation,
    result,
    error: null,
  })}\n`;
}

/** A well-formed `ok:false` helper response line for the given call. */
function errStdout(call: RecordedCall, error: { code: string; message: string; retryable: boolean }): string {
  return `${JSON.stringify({
    protocolVersion: 1,
    requestId: call.request.requestId,
    ok: false,
    operation: call.request.operation,
    result: null,
    error: { ...error, details: {} },
  })}\n`;
}

describe("modelIntent", () => {
  test("undefined, empty string, and 'default' all mean the gateway default", () => {
    expect(modelIntent(undefined)).toEqual({ requestedMode: "default" });
    expect(modelIntent("")).toEqual({ requestedMode: "default" });
    expect(modelIntent("default")).toEqual({ requestedMode: "default" });
  });

  test("named shortcuts", () => {
    expect(modelIntent("fast")).toEqual({ requestedMode: "fast" });
    expect(modelIntent("deepseek")).toEqual({ requestedMode: "deepseek" });
  });

  test("explicit provider/model pair splits at the first slash", () => {
    expect(modelIntent("opencode-go/deepseek-v4-pro")).toEqual({
      requestedMode: "default",
      provider: "opencode-go",
      model: "deepseek-v4-pro",
    });
  });

  test("a model id may itself contain further slashes; only the first slash splits", () => {
    expect(modelIntent("x-ai/grok-build-0.1/preview")).toEqual({
      requestedMode: "default",
      provider: "x-ai",
      model: "grok-build-0.1/preview",
    });
  });

  test("invalid provider shape throws VALIDATION_FAILED", () => {
    expect(() => modelIntent("-bad/model")).toThrow(DelegatedSessionsError);
    try {
      modelIntent("-bad/model");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("VALIDATION_FAILED");
      expect((err as DelegatedSessionsError).retryable).toBe(false);
    }
  });

  test("invalid model shape throws VALIDATION_FAILED", () => {
    expect(() => modelIntent("provider/ bad model")).toThrow(DelegatedSessionsError);
  });

  test("a bare unrecognized word throws VALIDATION_FAILED listing the accepted forms", () => {
    try {
      modelIntent("turbo");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("VALIDATION_FAILED");
      expect((err as DelegatedSessionsError).message).toContain("default");
      expect((err as DelegatedSessionsError).message).toContain("fast");
      expect((err as DelegatedSessionsError).message).toContain("deepseek");
    }
  });
});

describe("dispatch: request shape", () => {
  test("sends exactly the documented payload keys, nothing more", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 7, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    await client.dispatch({ title: "t", summary: "s", keywords: ["a", "b"], prompt: "do the thing" });

    expect(calls.length).toBe(1);
    expect(calls[0]!.request.operation).toBe("dispatch");
    expect(Object.keys(calls[0]!.request.payload).sort()).toEqual(["keywords", "prompt", "requestedMode", "summary", "title"]);
    expect(calls[0]!.request.payload).toEqual({
      title: "t",
      summary: "s",
      keywords: ["a", "b"],
      prompt: "do the thing",
      requestedMode: "default",
    });
  });

  test("smokeTest is only sent when noMessageTool is true", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "p" });
    expect(calls[0]!.request.payload.smokeTest).toBeUndefined();

    await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "p", noMessageTool: true });
    expect(calls[1]!.request.payload.smokeTest).toBe(true);
  });

  test("provider/model are only sent for an explicit pair, never for a named mode", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "p", model: "fast" });
    expect(calls[0]!.request.payload.requestedMode).toBe("fast");
    expect(calls[0]!.request.payload.provider).toBeUndefined();
    expect(calls[0]!.request.payload.model).toBeUndefined();

    await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "p", model: "opencode-go/deepseek-v4-pro" });
    expect(calls[1]!.request.payload.requestedMode).toBe("default");
    expect(calls[1]!.request.payload.provider).toBe("opencode-go");
    expect(calls[1]!.request.payload.model).toBe("deepseek-v4-pro");
  });

  test("clamps an overlong title and summary", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    const longTitle = "x".repeat(200);
    const longSummary = "y".repeat(600);
    await client.dispatch({ title: longTitle, summary: longSummary, keywords: [], prompt: "p" });

    const payload = calls[0]!.request.payload;
    expect((payload.title as string).length).toBe(120);
    expect(payload.title).toBe(longTitle.slice(0, 120));
    expect((payload.summary as string).length).toBe(500);
    expect(payload.summary).toBe(longSummary.slice(0, 500));
  });

  test("keywords: trims, drops blank entries, and clamps each to 80 chars", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    const overlong = "z".repeat(100);
    await client.dispatch({
      title: "t",
      summary: "s",
      keywords: ["  padded  ", "   ", overlong],
      prompt: "p",
    });

    expect(calls[0]!.request.payload.keywords).toEqual(["padded", overlong.slice(0, 80)]);
  });

  test("keywords: caps out at 20, keeping the first 20 in order", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    const keywords = Array.from({ length: 25 }, (_, i) => `kw${i}`);
    await client.dispatch({ title: "t", summary: "s", keywords, prompt: "p" });

    expect(calls[0]!.request.payload.keywords).toEqual(keywords.slice(0, 20));
  });

  test("an empty (or whitespace-only) title falls back to 'hub run'; an empty summary falls back to the title", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    await client.dispatch({ title: "   ", summary: "   ", keywords: [], prompt: "p" });
    expect(calls[0]!.request.payload.title).toBe("hub run");
    expect(calls[0]!.request.payload.summary).toBe("hub run");
  });

  test("a too-long prompt throws VALIDATION_FAILED without ever spawning", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 1, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);

    await expect(
      client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "x".repeat(100_001) }),
    ).rejects.toThrow(DelegatedSessionsError);
    expect(calls.length).toBe(0);

    try {
      await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "" });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("VALIDATION_FAILED");
      expect((err as DelegatedSessionsError).retryable).toBe(false);
    }
    expect(calls.length).toBe(0);
  });

  test("returns the reference as a string and passes the state through", async () => {
    const { spawnImpl } = fakeSpawn((call) => ({ stdout: okStdout(call, { displayNumber: 30, state: "accepted" }) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    const result = await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: "p" });
    expect(result).toEqual({ reference: "30", state: "accepted" });
  });
});

describe("PATH prefix and argv", () => {
  test("argv is exactly [node, script]; PATH prefix is prepended ahead of the inherited PATH", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, {}) }));
    const client = new DelegatedSessionsClient({ ...BASE_OPTS, pathPrefix: "/opt/openclaw/bin" }, spawnImpl);
    await client.doctor();

    expect(calls[0]!.argv).toEqual([BASE_OPTS.node, BASE_OPTS.script]);
    const path = calls[0]!.opts.env.PATH ?? "";
    expect(path.startsWith(`/opt/openclaw/bin${delimiter}`)).toBe(true);
    expect(path).toBe(`/opt/openclaw/bin${delimiter}${process.env.PATH ?? ""}`);
  });

  test("without a pathPrefix, PATH is passed through untouched", async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => ({ stdout: okStdout(call, {}) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    await client.doctor();
    expect(calls[0]!.opts.env.PATH).toBe(process.env.PATH);
  });
});

describe("check: parsing the helper's session/run envelope", () => {
  function clientWithResult(result: unknown) {
    const { spawnImpl } = fakeSpawn((call) => ({ stdout: okStdout(call, result) }));
    return new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
  }

  test("running: result is null, resultPending true, no finalText/provider/model", async () => {
    const client = clientWithResult({ displayNumber: 30, state: "running", lastErrorCode: null, result: null, resultPending: true });
    const check = await client.check("30");
    expect(check).toEqual({ reference: "30", state: "running", terminal: false, lastErrorCode: null });
  });

  test("completed: text blocks are joined with \\n into finalText, plus provider/model", async () => {
    const client = clientWithResult({
      displayNumber: 30,
      state: "completed",
      completedAt: "2026-09-25T08:00:00.000Z",
      lastErrorCode: null,
      result: {
        messageCount: 2,
        lastMessage: [{ type: "text", text: "ALPHA" }, { type: "text", text: "3" }],
        provider: "opencode-go",
        model: "deepseek-v4.1-flash",
        timestamp: 1790323190000,
      },
      resultPending: false,
    });
    const check = await client.check("30");
    expect(check.terminal).toBe(true);
    expect(check.finalText).toBe("ALPHA\n3");
    expect(check.provider).toBe("opencode-go");
    expect(check.model).toBe("deepseek-v4.1-flash");
  });

  test("lastMessage as a plain string is used directly", async () => {
    const client = clientWithResult({
      displayNumber: 30,
      state: "completed",
      lastErrorCode: null,
      result: { lastMessage: "just text" },
    });
    const check = await client.check("30");
    expect(check.finalText).toBe("just text");
  });

  test("non-text blocks (or none) leave finalText unset", async () => {
    const client = clientWithResult({
      displayNumber: 30,
      state: "completed",
      lastErrorCode: null,
      result: { lastMessage: [{ type: "toolCall", name: "x" }] },
    });
    const check = await client.check("30");
    expect(check.finalText).toBeUndefined();
  });

  test("failed: lastErrorCode is surfaced and the run is terminal", async () => {
    const client = clientWithResult({ displayNumber: 30, state: "failed", lastErrorCode: "RUN_FAILED", result: null });
    const check = await client.check("30");
    expect(check).toEqual({ reference: "30", state: "failed", terminal: true, lastErrorCode: "RUN_FAILED" });
  });

  test("an unrecognized future state passes through as-is and is not terminal", async () => {
    const client = clientWithResult({ displayNumber: 30, state: "resuming", lastErrorCode: null, result: null });
    const check = await client.check("30");
    expect(check.state).toBe("resuming");
    expect(check.terminal).toBe(false);
  });

  test("terminal is true only for completed | failed | cancelled | dispatch_failed", async () => {
    for (const state of ["completed", "failed", "cancelled", "dispatch_failed"]) {
      const client = clientWithResult({ displayNumber: 1, state, lastErrorCode: null, result: null });
      expect((await client.check("1")).terminal).toBe(true);
    }
    for (const state of ["preparing", "accepted", "running", "unknown"]) {
      const client = clientWithResult({ displayNumber: 1, state, lastErrorCode: null, result: null });
      expect((await client.check("1")).terminal).toBe(false);
    }
  });
});

describe("error handling", () => {
  test("an ok:false response throws DelegatedSessionsError carrying the helper's code and retryable flag", async () => {
    const { spawnImpl } = fakeSpawn((call) =>
      ({ stdout: errStdout(call, { code: "GATEWAY_REJECTED", message: "Gateway rejected the request.", retryable: true }) }),
    );
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    try {
      await client.cancel("30");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("GATEWAY_REJECTED");
      expect((err as DelegatedSessionsError).retryable).toBe(true);
      expect((err as DelegatedSessionsError).message).toBe("Gateway rejected the request.");
    }
  });

  test("garbage stdout with a clean exit is a non-retryable HELPER_FAILED", async () => {
    const { spawnImpl } = fakeSpawn(() => ({ code: 0, stdout: "not json at all\n", stderr: "" }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    try {
      await client.doctor();
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("HELPER_FAILED");
      expect((err as DelegatedSessionsError).retryable).toBe(false);
    }
  });

  test("garbage stdout with a non-zero exit is a retryable HELPER_FAILED", async () => {
    const { spawnImpl } = fakeSpawn(() => ({ code: 1, stdout: "", stderr: "boom\n".repeat(200) }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    try {
      await client.doctor();
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("HELPER_FAILED");
      expect((err as DelegatedSessionsError).retryable).toBe(true);
      // the stderr tail is bounded and collapsed to one line
      expect((err as DelegatedSessionsError).message.length).toBeLessThan(500);
      expect((err as DelegatedSessionsError).message).not.toContain("\n");
    }
  });

  test("a mismatched requestId is a non-retryable HELPER_FAILED", async () => {
    const { spawnImpl } = fakeSpawn(() => ({
      stdout: `${JSON.stringify({ protocolVersion: 1, requestId: "00000000-0000-0000-0000-000000000000", ok: true, operation: "doctor", result: {}, error: null })}\n`,
    }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    try {
      await client.doctor();
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("HELPER_FAILED");
      expect((err as DelegatedSessionsError).retryable).toBe(false);
    }
  });

  test("a timeout is a retryable HELPER_FAILED", async () => {
    const { spawnImpl } = fakeSpawn(() => ({ timedOut: true, code: null, stdout: "", stderr: "still running" }));
    const client = new DelegatedSessionsClient({ ...BASE_OPTS, timeoutMs: 5 }, spawnImpl);
    try {
      await client.doctor();
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegatedSessionsError);
      expect((err as DelegatedSessionsError).code).toBe("HELPER_FAILED");
      expect((err as DelegatedSessionsError).retryable).toBe(true);
      expect((err as DelegatedSessionsError).message).toContain("timed out");
    }
  });

  test("uses the last non-empty stdout line when the child prints stray extra lines", async () => {
    const { spawnImpl } = fakeSpawn((call) => ({
      stdout: `some stray debug line\n\n${okStdout(call, { ok: "yes" }).trim()}\n`,
    }));
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    const result = await client.doctor();
    expect(result).toEqual({ ok: "yes" });
  });

  test("no error message ever contains the dispatched prompt text", async () => {
    const secretPrompt = "THE-SECRET-PROMPT-CONTENT-12345";

    // ok:false path: the helper's own safe message is surfaced verbatim, never mixed with our payload.
    const { spawnImpl } = fakeSpawn((call) =>
      ({ stdout: errStdout(call, { code: "VALIDATION_FAILED", message: "bad request", retryable: false }) }),
    );
    const client = new DelegatedSessionsClient(BASE_OPTS, spawnImpl);
    try {
      await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: secretPrompt });
      throw new Error("expected throw");
    } catch (err) {
      expect((err as DelegatedSessionsError).message).not.toContain(secretPrompt);
    }

    // local prompt-length validation path: the message reports a length, never the text itself.
    try {
      await client.dispatch({ title: "t", summary: "s", keywords: [], prompt: `${secretPrompt}${"x".repeat(100_000)}` });
      throw new Error("expected throw");
    } catch (err) {
      expect((err as DelegatedSessionsError).message).not.toContain(secretPrompt);
    }
  });
});

describe("default Bun.spawn transport", () => {
  test("talks to a real child process end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-openclaw-exec-"));
    const scriptPath = join(dir, "fake-helper.mjs");
    writeFileSync(
      scriptPath,
      [
        "import { readFileSync } from 'node:fs';",
        "const request = JSON.parse(readFileSync(0, 'utf8'));",
        "process.stderr.write('diagnostic noise\\n');",
        "const response = {",
        "  protocolVersion: 1,",
        "  requestId: request.requestId,",
        "  ok: true,",
        "  operation: request.operation,",
        "  result: { echoedOperation: request.operation, payload: request.payload },",
        "  error: null,",
        "};",
        "process.stdout.write(JSON.stringify(response) + '\\n');",
        "",
      ].join("\n"),
    );

    const client = new DelegatedSessionsClient({ node: process.execPath, script: scriptPath, timeoutMs: 10_000 });
    const result = await client.doctor();
    expect(result.echoedOperation).toBe("doctor");
    expect(result.payload).toEqual({});
  });
});

describe.skipIf(process.platform !== "linux")("defaultSpawn", () => {
  test("passes stdin through and returns the output", async () => {
    const r = await defaultSpawn(["sh", "-c", "cat; echo err >&2"], { stdin: '{"a":1}', env: process.env as Record<string, string>, timeoutMs: 5_000 });
    expect(r).toEqual({ code: 0, stdout: '{"a":1}', stderr: "err\n", timedOut: false });
  });

  test("the timeout bounds the call even when something else holds the pipes open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-oc-spawn-"));
    const t0 = Date.now();
    const r = await defaultSpawn(["sh", "-c", `sleep 30 & echo $! > "${dir}/bg.pid"; sleep 30`], {
      stdin: "x",
      env: process.env as Record<string, string>,
      timeoutMs: 300,
    });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5_000);
    try {
      process.kill(Number(await Bun.file(join(dir, "bg.pid")).text()), "SIGKILL");
    } catch {}
  }, 10_000);
});
