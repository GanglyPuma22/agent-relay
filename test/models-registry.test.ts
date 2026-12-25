import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestInFamily } from "../src/agent/exec/harness.ts";
import { agyModelIds, type Catalog, checkModels, checkRole, type CheckReport, lastSlot, openaiModels, ownerNote, RETRY_MS, untold, weeklyModelCheck } from "../src/cli/models.ts";
import { askModel, embedModel, MODEL_DEFAULTS, resolveModels, resolveRole, reviewTarget, routerModel } from "../src/config/models.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { compareVersions, familyVersion, newestOf, ofFamily, templateOf } from "../src/shared/model-family.ts";

const base = {
  version: 1,
  services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: {},
};

/** A minimal valid config with the given extra sections. */
function cfg(extra: Record<string, unknown> = {}): HubConfig {
  const r = hubConfigSchema.safeParse({ ...base, ...extra });
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return r.data;
}

const ask = {
  models: [
    { name: "go", base_url: "https://opencode.ai/zen/go/v1", model: "deepseek-v4.1-flash", key_env: "OPENCODE_GO_API_KEY" },
    { name: "openrouter", base_url: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-v4-flash", key_env: "OPENROUTER_API_KEY" },
  ],
};

describe("model family resolver", () => {
  test("versions compare number by number", () => {
    expect(compareVersions([6, 10], [6, 9])).toBe(1);
    expect(compareVersions([7], [6, 10])).toBe(1);
    expect(compareVersions([4, 1], [4, 1, 0])).toBe(0);
  });
  test("newest member of a template family; non-members ignored", () => {
    const ids = ["deepseek-v4-flash", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek-v3.9-flash", "deepseek-v5-pro"];
    expect(newestOf(ids, "deepseek-v{v}-flash")).toBe("deepseek-v4.1-flash");
    expect(newestOf(["gemini-embedding-2-preview", "gemini-embedding-2", "gemini-embedding-001"], "gemini-embedding-{v}")).toBe("gemini-embedding-2");
    expect(familyVersion("gemini-embedding-{v}", "gemini-embedding-2-preview")).toBeUndefined();
    expect(newestOf(["a/b-1.2"], "a/b-{v}")).toBe("a/b-1.2");
    expect(newestOf(["x"], "no-placeholder")).toBeUndefined();
  });
  test("an id's own family, and ids that add something to one", () => {
    expect(["glm-5.2", "gpt-6-sol", "deepseek/deepseek-v4-pro", "x-ai/grok-4.1-fast", "kimi-k3", "deepseek/deepseek-v4-pro-0813", "opus"].map(templateOf)).toEqual(["glm-{v}", "gpt-{v}-sol", "deepseek/deepseek-v{v}-pro", "x-ai/grok-{v}-fast", "kimi-k{v}", "deepseek/deepseek-v{v}-pro", undefined]);
    expect(ofFamily("deepseek-v{v}-flash", "deepseek-v4.1-flash-1214")).toBe(true);
    expect(ofFamily("gemini-embedding-{v}", "gemini-embedding-2-preview")).toBe(true);
    expect(ofFamily("deepseek-v{v}-flash", "deepseek-v4-pro")).toBe(false);
  });
  test("Codex dispatch uses the same resolver", () => {
    const c = JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.10-sol" }, { slug: "gpt-7-sol", visibility: "hide" }] });
    expect(newestInFamily(c, "sol")).toBe("gpt-6.10-sol");
  });
});

describe("registry resolution", () => {
  test("defaults with no models: section and no older keys", () => {
    const c = cfg();
    expect(embedModel(c)).toBe("gemini-embedding-2");
    expect(routerModel(c)).toBe("typesafe/jev-1.13");
    expect(reviewTarget(c)).toBe("server:claude:opus");
    expect(reviewTarget(undefined)).toBe("server:claude:opus");
    expect(resolveRole(c, "ask_primary")).toMatchObject({ id: undefined, source: "unset" });
    expect(resolveRole(c, "codex_top")).toMatchObject({ id: "sol", source: "default" });
    expect(resolveRole(c, "antigravity_worker")).toMatchObject({ id: "gemini-4-hydrogen", source: "default" });
  });

  test("back-compat: existing hub.yaml keys keep working", () => {
    const c = cfg({
      ask,
      embed: { provider: "gemini", model: "gemini-embedding-001", dims: 768 },
      router: { classifier: { model: "typesafe/jev-1.14" } },
    });
    expect(resolveRole(c, "ask_primary")).toMatchObject({ id: "deepseek-v4.1-flash", source: "legacy", from: "ask.models[0].model", base_url: "https://opencode.ai/zen/go/v1" });
    expect(resolveRole(c, "ask_fallback")).toMatchObject({ id: "deepseek/deepseek-v4-flash", source: "legacy" });
    expect(askModel(c, 0)).toBe("deepseek-v4.1-flash");
    expect(embedModel(c)).toBe("gemini-embedding-001");
    expect(routerModel(c)).toBe("typesafe/jev-1.14");
  });

  test("an embed section without a model takes the registry default (as the old schema default did)", () => {
    const c = cfg({ embed: { provider: "gemini" } });
    expect(c.embed?.model).toBeUndefined();
    expect(embedModel(c)).toBe(MODEL_DEFAULTS.embed.pin!);
  });

  test("models.<role>.pin wins over the older key, and says so", () => {
    const c = cfg({ ask, models: { ask_fallback: { pin: "deepseek/deepseek-v4.1-flash" }, review: { family: "sonnet", target: "laptop:claude" } } });
    const r = resolveRole(c, "ask_fallback");
    expect(r).toMatchObject({ id: "deepseek/deepseek-v4.1-flash", source: "models.pin" });
    expect(r.conflict).toContain("ask.models[1].model");
    expect(askModel(c, 1)).toBe("deepseek/deepseek-v4.1-flash");
    expect(reviewTarget(c)).toBe("laptop:claude:sonnet");
  });

  test("llm-json router is checked as an OpenAI-compatible API", () => {
    const c = cfg({ router: { classifier: { provider: "llm-json", url: "http://127.0.0.1:8080/v1", model: "local", key_env: "K" } } });
    expect(resolveRole(c, "router")).toMatchObject({ provider: "openai-compatible", base_url: "http://127.0.0.1:8080/v1" });
  });

  test("models.router.pin with an llm-json router and no url: pinned, and unchecked rather than probing the decisions API", () => {
    const c = cfg({ router: { classifier: { provider: "llm-json", key_env: "K" } }, models: { router: { pin: "local-router" } } });
    const r = resolveRole(c, "router");
    expect(r).toMatchObject({ id: "local-router", source: "models.pin", provider: "openai-compatible" });
    expect(r.base_url).toBeUndefined();
    expect(routerModel(c)).toBe("local-router");
  });

  test("the schema rejects unknown roles and bad families", () => {
    expect(hubConfigSchema.safeParse({ ...base, models: { nope: {} } }).success).toBe(false);
    expect(hubConfigSchema.safeParse({ ...base, models: { embed: { family: "a-{v}-{v}" } } }).success).toBe(false);
    expect(hubConfigSchema.safeParse({ ...base, models: { embed: { provider: "gemini", pin: "x" } } }).success).toBe(true);
  });
});

describe("hub models check", () => {
  const nodes = { box: { os: "linux", harnesses: { claude: { bin: "claude", home: "~/.claude" }, codex: { bin: "codex", home: "~/.codex" }, antigravity: { bin: "agy" } } } };
  const tiers = (top: string, worker: string) => ({ tiers: { top: [top], worker: [worker] } });
  const targets = { "box:claude": tiers("opus", "sonnet"), "box:codex": tiers("sol", "luna"), "box:antigravity": tiers("neon", "hydrogen") };
  const c = cfg({ ask, embed: { provider: "gemini", model: "gemini-embedding-2-preview" }, router: { classifier: {} }, nodes, targets });
  const role = (name: Parameters<typeof resolveRole>[1]) => resolveRole(c, name);

  test("missing id, with the newest of its family as a hint", () => {
    const res = checkRole(role("ask_primary"), { ids: ["deepseek-v4.2-flash", "other"] });
    expect(res).toMatchObject({ status: "missing", id: "deepseek-v4.1-flash", newer: "deepseek-v4.2-flash" });
  });
  test("newer id in the same family", () => {
    expect(checkRole(role("ask_fallback"), { ids: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4.1-flash", "~deepseek/deepseek-flash-latest"] })).toMatchObject({
      status: "newer",
      newer: "deepseek/deepseek-v4.1-flash",
      change: "set ask.models[1].model to deepseek/deepseek-v4.1-flash in hub.yaml and restart hub-server",
    });
  });
  test("the change names the key the id came from", () => {
    const ids = { ids: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v5-flash"] };
    const pinned = resolveRole(cfg({ ask, models: { ask_fallback: { pin: "deepseek/deepseek-v4-flash" } } }), "ask_fallback");
    expect(checkRole(pinned, ids).change).toStartWith("set models.ask_fallback.pin to deepseek/deepseek-v5-flash");
    expect(checkRole(resolveRole(undefined, "router"), { ids: ["typesafe/jev-1.13", "typesafe/jev-1.14"] }).change).toContain("set models.router.pin to typesafe/jev-1.14");
  });
  const preview = resolveRole(cfg({ embed: { provider: "gemini", model: "gemini-embedding-2-preview", key_env: "GEMINI_API_KEY" } }), "embed");
  test("a preview whose release is out counts as behind it; for search that is one line, any other model a migration", () => {
    const res = checkRole(preview, { ids: ["gemini-embedding-2-preview", "gemini-embedding-2", "gemini-embedding-001"] });
    expect(res).toMatchObject({ status: "newer", newer: "gemini-embedding-2" });
    expect(res.change).toBe("run `hub embed compare --model gemini-embedding-2` on the server, then set embed.model to gemini-embedding-2 in hub.yaml and restart hub-server; nothing is embedded again and every stored vector stays in use");
    // Google answers to a retired preview whether it lists it or not.
    expect(checkRole(preview, { ids: ["gemini-embedding-2", "gemini-embedding-001"] })).toMatchObject({ status: "newer", newer: "gemini-embedding-2" });
    for (const r of [preview, role("embed")]) {
      const next = checkRole(r, { ids: ["gemini-embedding-2-preview", "gemini-embedding-2", "gemini-embedding-3"].filter((id) => r !== preview || id !== "gemini-embedding-2") });
      expect(next).toMatchObject({ status: "newer", newer: "gemini-embedding-3" });
      expect(next.change).toContain("docs/embedding-migration.md");
      expect(next.change).not.toContain("restart");
    }
  });
  test("an off-pattern id is never told an older release is newer", () => {
    const res = checkRole(preview, { ids: ["gemini-embedding-2-preview", "gemini-embedding-001"] });
    expect(res.status).toBe("ok");
    expect(res.newer).toBeUndefined();
    expect(res.note).toContain("off-pattern");
  });

  test("a snapshot of the newest version isn't behind it", () => {
    const r = resolveRole(cfg({ ask: { models: [{ ...ask.models[0], model: "deepseek-v4.1-flash-1214" }] } }), "ask_primary");
    const res = checkRole(r, { ids: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214"] });
    expect(res.status).toBe("ok");
    expect(res.newer).toBeUndefined();
  });
  test("a dated build is newer where the list says since when: OpenRouter's id without a date stays the first one", () => {
    // OpenRouter's list on 2026-12-22.
    const created = {
      "deepseek/deepseek-v4-flash": 1777001866,
      "deepseek/deepseek-v4-flash-0731": 1785478908,
      "deepseek/deepseek-v4.1-flash": 1789021285,
      "deepseek/deepseek-v4.1-flash-1017": 1792225624,
      "deepseek/deepseek-v4.1-flash-1214": 1797250980,
      "deepseek/deepseek-v4.1-flash-1214:batch": 1797250980,
      "~deepseek/deepseek-flash-latest": 1789399150,
    };
    const list = { ids: Object.keys(created), created };
    const at = (model: string) => checkRole(resolveRole(cfg({ ask: { models: [ask.models[0], { ...ask.models[1], model }] } }), "ask_fallback"), list);
    expect(at("deepseek/deepseek-v4-flash")).toMatchObject({ status: "newer", newer: "deepseek/deepseek-v4.1-flash-1214" });
    expect(at("deepseek/deepseek-v4.1-flash")).toMatchObject({ status: "newer", newer: "deepseek/deepseek-v4.1-flash-1214" });
    expect(at("deepseek/deepseek-v4.1-flash-1017")).toMatchObject({ status: "newer", newer: "deepseek/deepseek-v4.1-flash-1214" });
    expect(at("deepseek/deepseek-v4.1-flash-1214")).toMatchObject({ status: "ok" });
    expect(at("deepseek/deepseek-v4.1-flash-1214").newer).toBeUndefined();
    // A later version beats a later date.
    expect(checkRole(role("ask_fallback"), { ids: [...list.ids, "deepseek/deepseek-v5-flash"], created: { ...created, "deepseek/deepseek-v5-flash": 1797000000 } })).toMatchObject({ newer: "deepseek/deepseek-v5-flash" });
  });

  test("the router: newer jev versions are named by another list and confirmed by OpenRouter", async () => {
    const check = async (on: string[], status = 404, names: string[] | null = ["jev-1.14", "jev-1.16", "jev-1.9", "deepseek-v4.1-flash"]) => {
      const asked: string[] = [];
      const rep = await checkModels(cfg({ ask: { models: [ask.models[0]] }, router: { classifier: { model: "typesafe/jev-1.13", key_env: "K" } } }), { get: () => "k", warnings: [] }, {
        fetch: (async (url: string) => {
          if (url.endsWith("/zen/go/v1/models")) return names ? Response.json({ data: names.map((id) => ({ id })) }) : new Response("", { status: 503 });
          const id = /^https:\/\/openrouter\.ai\/api\/v1\/models\/(.+)\/endpoints$/.exec(url)![1]!;
          asked.push(id);
          return on.includes(id) ? Response.json({ data: { id } }) : new Response("", { status });
        }) as unknown as typeof fetch,
      });
      return { asked, router: rep.roles.find((r) => r.role === "router")! };
    };
    const { asked, router } = await check(["typesafe/jev-1.13", "typesafe/jev-1.14", "typesafe/jev-1.16"]);
    expect(asked).toEqual(["typesafe/jev-1.13", "typesafe/jev-1.14", "typesafe/jev-1.16"]);
    expect(router).toMatchObject({ status: "newer", id: "typesafe/jev-1.13", newer: "typesafe/jev-1.16", change: "try it on your own past jobs, then set router.classifier.model to typesafe/jev-1.16 in hub.yaml and restart hub-server" });
    // Not on OpenRouter yet, gone from it, and no answer.
    expect((await check(["typesafe/jev-1.13"])).router.status).toBe("ok");
    expect((await check(["typesafe/jev-1.16"])).router).toMatchObject({ status: "missing", newer: "typesafe/jev-1.16" });
    expect((await check([], 500)).router.status).toBe("error");
    expect((await check(["typesafe/jev-1.13"], 404, ["glm-5.4"])).asked).toEqual(["typesafe/jev-1.13"]);
    // Without the list that names them it isn't "nothing newer": the owner would hear the same news twice.
    expect((await check(["typesafe/jev-1.13"], 404, null)).router.status).toBe("error");
  });

  test("family words are only as new as the CLI that picks them, and nothing here can tell", () => {
    const none: Catalog = { unchecked: "no list" };
    expect(checkRole(role("review"), none)).toMatchObject({ status: "unchecked", note: "the newest opus that Claude Code on each machine knows; an old one there stays on an older model" });
    expect(checkRole(role("codex_top"), none)).toMatchObject({ status: "unchecked", note: "the newest sol that Codex on each machine knows; an old one there stays on an older model" });
    expect(checkRole(resolveRole(cfg({ models: { review: { pin: "claude-opus-5-5" } } }), "review"), none).status).toBe("unchecked");
    expect(checkRole(role("antigravity_top"), none).status).toBe("unchecked");
  });

  test("ok when current is the newest", () => {
    expect(checkRole(role("ask_primary"), { ids: ["deepseek-v4.1-flash", "deepseek-v4-flash"] }).status).toBe("ok");
  });
  test("unchecked and error carry their reason", () => {
    expect(checkRole(role("router"), { unchecked: "no catalog" })).toMatchObject({ status: "unchecked", note: "no catalog" });
    expect(checkRole(role("embed"), { error: "HTTP 500" })).toMatchObject({ status: "error", note: "HTTP 500" });
  });
  test("codex family words resolve to the newest member", () => {
    expect(checkRole(role("codex_top"), { ids: ["gpt-6.2-sol", "gpt-6.3-astra"] })).toMatchObject({ status: "ok", resolved: "gpt-6.2-sol" });
    const gap = checkRole(role("codex_worker"), { ids: ["gpt-6.2-sol"] });
    expect(gap.status).toBe("advisory");
    expect(gap.note).toContain("advisory (this machine's catalog)");
  });
  test("agy short names map to agy ids", () => {
    const r = resolveRole(cfg({ models: { antigravity_top: { pin: "neon" } } }), "antigravity_top");
    expect(checkRole(r, { ids: ["gemini-4-neon", "gemini-4-carbon"] })).toMatchObject({ status: "ok", resolved: "gemini-4-neon" });
  });

  test("end to end against mocked catalogs; one fetch per endpoint, no CLIs", async () => {
    const urls: string[] = [];
    const fetchMock = (async (url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      if (u.startsWith("https://opencode.ai")) return Response.json({ data: [{ id: "deepseek-v4.1-flash" }] });
      if (u.endsWith("/typesafe/jev-1.13/endpoints")) return Response.json({ data: {} });
      if (u.startsWith("https://openrouter.ai")) return Response.json({ data: [{ id: "deepseek/deepseek-v4.1-flash" }] });
      if (u.includes("generativelanguage")) return Response.json({ models: [{ name: "models/gemini-embedding-2-preview" }, { name: "models/gemini-embedding-2" }] });
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const secrets = { get: (k: string) => (k === "GEMINI_API_KEY" ? "g" : "k"), warnings: [] };
    const rep = await checkModels(c, secrets, { fetch: fetchMock, run: () => ({ status: null, stdout: "", error: "ENOENT" }), now: () => 0 });
    const by = Object.fromEntries(rep.roles.map((r) => [r.role, r]));
    expect(by.ask_primary!.status).toBe("ok");
    expect(by.ask_fallback).toMatchObject({ status: "missing", newer: "deepseek/deepseek-v4.1-flash" });
    expect(by.embed).toMatchObject({ status: "newer", newer: "gemini-embedding-2" });
    expect(by.router!.status).toBe("ok");
    expect(by.review!.status).toBe("unchecked");
    expect(by.codex_top!.status).toBe("unchecked");
    expect(by.antigravity_top!.status).toBe("unchecked");
    expect(rep).toMatchObject({ missing: 1, newer: 1 });
    expect(urls.filter((u) => u.includes("generativelanguage"))).toHaveLength(1);
    expect(urls.every((u) => !u.includes("key="))).toBe(true);
    expect(ownerNote(untold(rep))!.split("\n")).toEqual([
      "hub models: 2 to look at. Hub changed nothing; switching is up to you.",
      "- hub ask's backup: deepseek/deepseek-v4-flash is no longer offered; the newest like it is deepseek/deepseek-v4.1-flash. To switch: set ask.models[1].model to deepseek/deepseek-v4.1-flash in hub.yaml and restart hub-server.",
      "- search: gemini-embedding-2 is out (now gemini-embedding-2-preview). To switch: run `hub embed compare --model gemini-embedding-2` on the server, then set embed.model to gemini-embedding-2 in hub.yaml and restart hub-server; nothing is embedded again and every stored vector stays in use.",
    ]);
  });

  test("machine-local gaps never count as missing or reach the owner", async () => {
    const rep = await checkModels(cfg({ nodes, targets }), { get: () => undefined, warnings: [] }, {
      run: (bin) => ({ status: 0, stdout: bin === "codex" ? JSON.stringify({ models: [{ slug: "gpt-6-astra" }] }) : "other-model-1\tX\n" }),
    });
    expect(rep.roles.filter((r) => r.status === "advisory").map((r) => r.role).sort()).toEqual(["antigravity_top", "antigravity_worker", "codex_top", "codex_worker"]);
    expect(rep.missing).toBe(0);
    expect(ownerNote(untold(rep))).toBeNull();
  });

  test("jobs hub.yaml has no use for are left out", async () => {
    const rep = await checkModels(cfg(), { get: () => "k", warnings: [] }, {
      fetch: (async () => Promise.reject(new Error("nothing to read"))) as unknown as typeof fetch,
      run: () => Promise.reject(new Error("nothing to run")),
    });
    expect(rep.roles.filter((r) => r.status !== "unset").map((r) => r.role)).toEqual(["review"]);
    expect(rep.roles.find((r) => r.role === "antigravity_top")!.note).toBe("no antigravity target in hub.yaml names a model for the top tier");
  });

  test("dispatch is checked by what the targets name; without agy here, by Google's own list", async () => {
    const check = async (t: Record<string, unknown>, codex: string[] | null = null) => {
      const rep = await checkModels(cfg({ nodes, embed: { provider: "gemini" }, targets: t }), { get: () => "k", warnings: [] }, {
        fetch: (async () => Response.json({ models: ["gemini-embedding-2", "gemini-4-neon", "gemini-4.1-carbon", "gemini-4-carbon", "gemini-4.1-hydrogen"].map((id) => ({ name: `models/${id}` })) })) as unknown as typeof fetch,
        run: (bin) => (codex && bin === "codex" ? { status: 0, stdout: JSON.stringify({ models: codex.map((slug) => ({ slug })) }) } : { status: null, stdout: "", error: "ENOENT" }),
      });
      return Object.fromEntries(rep.roles.map((r) => [r.role, r]));
    };
    const a = await check({ "box:antigravity": { default_model: "carbon" }, "box:codex": { tiers: { top: ["astra", "gpt-6-sol"], worker: ["luna"] } }, "box:claude": tiers("claude-opus-5-5", "sonnet") }, ["gpt-6-sol", "gpt-6.2-sol", "gpt-6-luna"]);
    expect(a.antigravity_top).toMatchObject({ status: "newer", id: "carbon", newer: "gemini-4.1-carbon" });
    expect(a.antigravity_top!.change).toBe("once `agy models` lists it where Antigravity runs, set targets.box:antigravity.default_model to gemini-4.1-carbon in hub.yaml and restart hub-server");
    expect(a.antigravity_worker).toMatchObject({ status: "unset", note: "no antigravity target in hub.yaml names a model for the worker tier" });
    expect(a.codex_top).toMatchObject({ status: "newer", id: "gpt-6-sol", newer: "gpt-6.2-sol" });
    expect(a.codex_top!.change).toStartWith("set targets.box:codex.tiers.top[1] to gpt-6.2-sol");
    expect(a.claude_top).toMatchObject({ status: "unchecked", id: "claude-opus-5-5" });
    const b = await check(targets);
    expect(b.antigravity_top).toMatchObject({ status: "ok", id: "neon", note: "the Gemini API lists nothing newer; agy itself isn't on this machine" });
    expect(b.antigravity_worker).toMatchObject({ status: "newer", id: "hydrogen", newer: "gemini-4.1-hydrogen" });
    const d = await check({ "box:antigravity": { default_model: "gemini-4-hydrogen-high" }, "box:claude": {} });
    expect(d.antigravity_top).toMatchObject({ status: "newer", newer: "gemini-4.1-hydrogen" });
    // Without a model the harness runs its own default, which hub.yaml can't be behind on.
    expect(d.claude_top!.status).toBe("unset");
    expect((await check({ "box:antigravity": {} })).antigravity_top!.status).toBe("unset");
  });

  test("another model for hub ask is followed in its own family, never pointed at DeepSeek Flash", async () => {
    const check = async (model: string, ids: string[], extra = {}) =>
      (await checkModels(cfg({ ask: { models: [{ ...ask.models[0], model }] }, ...extra }), { get: () => "k", warnings: [] }, { fetch: (async () => Response.json({ data: ids.map((id) => ({ id })) })) as unknown as typeof fetch })).roles[0]!;
    const ids = ["deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-v5-pro", "glm-5.3"];
    expect(await check("deepseek-v4-pro", ids)).toMatchObject({ status: "newer", newer: "deepseek-v5-pro" });
    expect(await check("glm-5.2", ids)).toMatchObject({ status: "missing", newer: "glm-5.3" });
    expect(await check("big-pickle", ids)).toEqual({ role: "ask_primary", provider: "openai-compatible", id: "big-pickle", status: "missing" });
    // A family set in hub.yaml counts.
    expect(await check("glm-5.3", ids, { models: { ask_primary: { family: "deepseek-v{v}-pro" } } })).toMatchObject({ status: "ok" });
  });

  test("a failed catalog read is an error, not a missing model", async () => {
    const rep = await checkModels(cfg({ ask }), { get: () => "k", warnings: [] }, {
      fetch: (async () => new Response("x", { status: 503 })) as unknown as typeof fetch,
      run: () => ({ status: 1, stdout: "" }),
    });
    expect(rep.missing).toBe(0);
    expect(rep.roles.find((r) => r.role === "ask_primary")!.status).toBe("error");
    expect(ownerNote(untold(rep))).toBeNull();
  });

  test("agy lists models per effort; the base id counts as listed", () => {
    const out = "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n";
    const ids = agyModelIds(out);
    expect(ids).toContain("gemini-4-neon");
    expect(ids).toContain("gemini-4-neon-high");
    expect(ids).toContain("gemini-pro-orchestrator");
    expect(ids).not.toContain("Fetching");
    expect(checkRole(resolveRole(undefined, "antigravity_top"), { ids }).status).toBe("ok");
    expect(checkRole(resolveRole(undefined, "antigravity_worker"), { ids }).status).toBe("advisory");
  });

  test("openaiModels", () => {
    expect(openaiModels({ data: [{ id: "a", created: 5 }, { x: 1 }, null, { id: "b" }] })).toEqual({ ids: ["a", "b"], created: { a: 5 } });
    expect(openaiModels({})).toBeUndefined();
  });

  test("every role resolves without config", () => {
    expect(resolveModels(undefined).map((r) => r.role)).toContain("antigravity_top");
  });
});

describe("the server's weekly check", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;
  const monday = new Date(2026, 11, 21, 8, 30).getTime();

  /** A server with hub ask set up, whose providers list `lists.go` and `lists.or`. */
  function setup(o: { send?: ((t: string) => Promise<void>) | null } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "hub-models-"));
    dirs.push(dir);
    const path = join(dir, "models", "check-latest.json");
    const lists: Record<"go" | "or", string[] | null> = { go: ["deepseek-v4.1-flash"], or: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4.1-flash"] };
    const sent: string[] = [];
    const logs: string[] = [];
    let reads = 0;
    const start = (config = cfg({ ask })) =>
      weeklyModelCheck({
        config,
        secrets: { get: () => "k", warnings: [] },
        path,
        send: o.send === undefined ? async (t) => void sent.push(t) : o.send,
        log: (m) => logs.push(m),
        deps: {
          fetch: (async (url: string) => {
            reads++;
            const ids = String(url).startsWith("https://opencode.ai") ? lists.go : lists.or;
            return ids ? Response.json({ data: ids.map((id) => ({ id })) }) : new Response("x", { status: 503 });
          }) as unknown as typeof fetch,
          run: () => ({ status: null, stdout: "", error: "ENOENT" }),
        },
      });
    return { path, lists, sent, logs, start, reads: () => reads, saved: () => JSON.parse(readFileSync(path, "utf8")) as CheckReport };
  }

  test("the slot is the last Monday 08:30 here", () => {
    expect(lastSlot(monday)).toBe(monday);
    expect(lastSlot(monday - 1)).toBe(new Date(2026, 11, 14, 8, 30).getTime());
    expect(lastSlot(new Date(2026, 11, 27, 23, 59).getTime())).toBe(monday);
    expect(lastSlot(new Date(2026, 11, 28, 8, 29).getTime())).toBe(monday);
  });

  test("the first look checks, keeps the result and tells the owner; then once a week, without repeating it", async () => {
    const s = setup();
    const tick = s.start();
    await tick(monday + DAY);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("hub ask's backup: deepseek/deepseek-v4.1-flash is out (now deepseek/deepseek-v4-flash)");
    expect(s.saved()).toMatchObject({ checked_at: monday + DAY, newer: 1, told: { ask_fallback: { news: "newer: deepseek/deepseek-v4.1-flash" } } });
    expect(s.saved().again).toBeUndefined();
    await tick(monday + 3 * DAY);
    // A restart remembers it too.
    await s.start()(monday + 4 * DAY);
    expect(s.reads()).toBe(2);
    await tick(monday + 7 * DAY);
    expect(s.reads()).toBe(4);
    expect(s.sent).toHaveLength(1);
    // Another release is news again.
    s.lists.or!.push("deepseek/deepseek-v5-flash");
    await tick(monday + 14 * DAY);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toContain("deepseek/deepseek-v5-flash is out");
  });

  test("a missing model is told again each week", async () => {
    const s = setup();
    s.lists.go = ["deepseek-v5-flash"];
    s.lists.or = ["deepseek/deepseek-v4-flash"];
    const tick = s.start();
    await tick(monday);
    await tick(monday + 7 * DAY);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toContain("hub ask: deepseek-v4.1-flash is no longer offered; the newest like it is deepseek-v5-flash");
  });

  test("a list that can't be read is tried again in hours, and doesn't make old news new", async () => {
    const s = setup();
    const tick = s.start();
    await tick(monday);
    s.lists.or = null;
    await tick(monday + 7 * DAY);
    expect(s.saved()).toMatchObject({ again: true, told: { ask_fallback: { at: monday } } });
    await tick(monday + 7 * DAY + HOUR);
    expect(s.reads()).toBe(4);
    s.lists.or = ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4.1-flash"];
    await tick(monday + 7 * DAY + RETRY_MS);
    expect(s.reads()).toBe(6);
    expect(s.saved().again).toBeUndefined();
    expect(s.sent).toHaveLength(1);
  });

  test("a note that couldn't be sent is sent later; without an owner's channel it's only kept", async () => {
    let up = false;
    const got: string[] = [];
    const s = setup({
      send: async (t) => {
        if (!up) throw new Error("HTTP 502");
        got.push(t);
      },
    });
    const tick = s.start();
    await tick(monday);
    expect(s.logs[0]).toContain("HTTP 502");
    expect(s.saved()).toMatchObject({ again: true, told: {} });
    up = true;
    await tick(monday + RETRY_MS);
    expect(got).toHaveLength(1);

    const quiet = setup({ send: null });
    await quiet.start()(monday);
    expect(quiet.saved()).toMatchObject({ newer: 1, told: {} });
    expect(quiet.saved().again).toBeUndefined();
  });

  test("a model changed in hub.yaml is checked after the restart", async () => {
    const s = setup();
    await s.start()(monday);
    expect(s.saved().newer).toBe(1);
    await s.start(cfg({ ask, models: { ask_fallback: { pin: "deepseek/deepseek-v4.1-flash" } } }))(monday + HOUR);
    expect(s.saved()).toMatchObject({ newer: 0, told: {} });
    expect(s.sent).toHaveLength(1);
  });

  test("an unreadable saved check is replaced", async () => {
    const s = setup();
    await s.start()(monday);
    writeFileSync(s.path, "{");
    await s.start()(monday + HOUR);
    expect(s.saved().checked_at).toBe(monday + HOUR);
  });
});
