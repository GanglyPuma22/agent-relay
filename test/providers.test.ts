import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatModelCalls } from "../src/cli/status.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { ModelProviders } from "../src/server/providers.ts";
import { loadSecrets } from "../src/server/secrets.ts";
import { buildClassifier, buildServices } from "../src/server/services.ts";

const GO = "https://go.example/systemone";
const INPUT = { task: "fix it", context: {}, options: [{ id: "a", description: "A" }, { id: "b", description: "B" }], instructions: "Pick." };

function router(answer: (url: string) => Response | Error, keys: Record<string, string> = { GO_KEY: "go-secret", OR_KEY: "or-secret" }) {
  const config = hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
    router: { classifier: { model: "typesafe/jev-1.16", key_env: "OR_KEY", prefer: { name: "opencode-go", url: GO, key_env: "GO_KEY" } } },
  });
  const asked: string[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    asked.push(`${new URL(url).hostname} ${JSON.parse(String(init.body)).model} ${h.get("authorization")} ${h.get("user-agent")?.split("/")[0]}`);
    const r = answer(url);
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const providers = new ModelProviders(() => 1000);
  return { ...buildClassifier(config, loadSecrets([], keys), f, providers), providers, asked };
}
const ok = () => Response.json({ answers: { target: { type: "choice", choice: "b", probabilities: { a: 0.1, b: 0.9 }, confidence: 0.9 } } });
const GO_CALL = "go.example jev-1.16 Bearer go-secret hub";
const OR_CALL = "openrouter.ai typesafe/jev-1.16 Bearer or-secret hub";

describe("the router's providers", () => {
  test("the preferred one is asked alone while it answers", async () => {
    const r = router(ok);
    expect((await r.classifier!.classify(INPUT)).choice).toBe("b");
    expect(r.asked).toEqual([GO_CALL]);
    expect(r.classifier!.name).toBe("jev:typesafe/jev-1.16");
  });

  test("out of usage, a refused key, a timeout or a bad answer: the backup decides, and it shows", async () => {
    for (const bad of [
      Response.json({ error: { message: "limit reached for: fix it" } }, { status: 429 }),
      Response.json({ error: { message: "bad key" } }, { status: 401 }),
      new DOMException("slow", "TimeoutError"),
      Response.json({ answers: {} }),
    ]) {
      const r = router((url) => (url === GO ? (bad as Response) : ok()));
      expect((await r.classifier!.classify(INPUT)).choice).toBe("b");
      expect(r.asked).toEqual([GO_CALL, OR_CALL]);
      const [go, or] = r.providers.view()[0]!.providers;
      expect(go).toMatchObject({ name: "opencode-go", answered: 0, failed: 1, failing_since: 1000 });
      expect(go!.last_error).not.toContain("fix it");
      expect(or).toMatchObject({ name: "openrouter", answered: 1, failed: 0, failing_since: null });
    }
  });

  test("the backup gets all the time the first one left", async () => {
    let waited = 0;
    const r = router((url) => (url === GO ? Response.json({}, { status: 401 }) : ok()));
    const real = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => ((waited = ms), real(ms));
    try {
      await r.classifier!.classify(INPUT);
    } finally {
      AbortSignal.timeout = real;
    }
    expect(waited).toBeGreaterThan(14_000);
  });

  test("one key missing leaves the other provider; none leaves routing off", async () => {
    const go = router(ok, { GO_KEY: "go-secret" });
    expect(go.warning).toContain("only opencode-go is asked, OR_KEY is not set");
    await go.classifier!.classify(INPUT);
    expect(go.asked).toEqual([GO_CALL]);
    expect(router(ok, { OR_KEY: "or-secret" }).warning).toContain("only openrouter is asked, GO_KEY is not set");
    expect(router(ok, {})).toMatchObject({ warning: expect.stringContaining("disabled") });
  });
});

test("hub ask: a first model that refuses its key shows, plan and answer apart when they have their own models", async () => {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-providers-")), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const f = (async (url: string) =>
    url.startsWith("https://go.") ? new Response("", { status: 401 }) : Response.json({ choices: [{ message: { content: '{"queries":[]}' }, finish_reason: "stop" }] })) as unknown as typeof fetch;
  const at = (name: string) => ({ name, base_url: `https://${name}.example/v1`, model: "m", key_env: "K" });
  const ask = { models: [at("go"), at("paid")], max_rounds: 2, timeout_seconds: 60, max_per_minute: 10, answer: { models: [at("paid")] } };
  const s = buildServices(db, { ask } as unknown as HubConfig, loadSecrets([], { K: "k" }), { fetch: f, log: () => {} });
  await s.ask!({ q: "anything" });
  expect(formatModelCalls(s.providers.view(), Date.now())).toEqual([
    expect.stringMatching(/^hub ask's plan: go \(FAILING since .*0 answered, 1 failed, last .*: HTTP 401\), then paid \(1 answered\)$/),
    "hub ask's answer: paid (no calls yet)",
  ]);
});

describe("ModelProviders", () => {
  test("a key refused three times in a row for a job reaches the owner, once a day; other failures only show", () => {
    let now = 0;
    const told: string[] = [];
    const p = new ModelProviders(() => now);
    p.tell = async (t) => void told.push(t);
    const ask = p.job("hub ask", ["opencode-go", "openrouter"]);
    const route = p.job("the router", ["opencode-go", "openrouter"]);
    for (let i = 0; i < 5; i++) ask("opencode-go", "HTTP 429");
    ask("opencode-go", "HTTP 401");
    ask("opencode-go", null);
    ask("opencode-go", "HTTP 401");
    ask("opencode-go", "HTTP 401");
    expect(told).toEqual([]);
    for (let i = 0; i < 4; i++) {
      route("opencode-go", "HTTP 403");
      ask("opencode-go", null); // another job's luck changes nothing
    }
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("opencode-go refused the last 3 calls for the router (HTTP 403). openrouter answers instead");
    now = 25 * 3_600_000;
    route("opencode-go", "HTTP 403");
    expect(told).toHaveLength(2);
  });

  test("hub status: each job's order, who answered, and what fails now", () => {
    const p = new ModelProviders(() => 0);
    const ask = p.job("hub ask", ["opencode-go", "openrouter"]);
    p.job("the router", ["opencode-go", "openrouter"]);
    ask("opencode-go", null);
    ask("opencode-go", "HTTP 429");
    ask("openrouter", null);
    expect(formatModelCalls(p.view(), 120_000)).toEqual([
      "hub ask: opencode-go (FAILING since 2m ago, 1 answered, 1 failed, last 2m ago: HTTP 429), then openrouter (1 answered)",
      "the router: opencode-go (no calls yet), then openrouter (no calls yet)",
    ]);
  });
});
