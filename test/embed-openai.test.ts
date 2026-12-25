import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRole } from "../src/config/models.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { checkModels } from "../src/cli/models.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { suggestMinScore } from "../src/server/embed/eval.ts";
import { OpenAIEmbedder, type OpenAIEmbedderOptions } from "../src/server/embed/openai.ts";
import { EmbedQueue } from "../src/server/embed/queue.ts";
import type { EmbedError } from "../src/server/embed/types.ts";
import { VectorIndex } from "../src/server/embed/vector.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { buildServices } from "../src/server/services.ts";

interface Sent { url: string; headers: Headers; body: { model: string; input: string[]; dimensions?: number }; redirect?: string }

/** An embeddings API that turns each text into a vector of its own, in the order of `index`. */
function api(answer?: (s: Sent, n: number) => Response | undefined, dims = 3) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const s = { url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)), redirect: init.redirect } as Sent;
    sent.push(s);
    return answer?.(s, sent.length) ?? Response.json({ data: s.body.input.map((t, index) => ({ index, embedding: vec(t, dims) })).reverse() });
  }) as unknown as typeof globalThis.fetch;
  return { sent, fetch };
}
const vec = (t: string, dims = 3) => Array.from({ length: dims }, (_, i) => (i === 0 ? t.length : i === 1 ? 1 : 0));
const make = (fetch: typeof globalThis.fetch, o: Partial<OpenAIEmbedderOptions> = {}) =>
  new OpenAIEmbedder({ apiKey: "team-key-123", baseUrl: "https://gateway.example/v1/", model: "text-embed", dims: 3, batchSize: 32, fetch, ...o });
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("it worked"); }, (e: EmbedError) => e);

describe("OpenAIEmbedder", () => {
  test("asks the way every OpenAI-compatible API takes, and puts the answers back in order as unit vectors", async () => {
    const { sent, fetch } = api();
    const out = await make(fetch).embed(["a", "four"], "RETRIEVAL_DOCUMENT");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://gateway.example/v1/embeddings");
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer team-key-123");
    // Nothing a gateway might refuse: no dimensions, no encoding_format.
    expect(sent[0]!.body).toEqual({ model: "text-embed", input: ["a", "four"] });
    expect(sent[0]!.redirect).toBe("manual");
    expect(out.map((v) => Math.round((v[0]! / v[1]!) * 10) / 10)).toEqual([1, 4]);
    for (const v of out) expect(Math.hypot(...v)).toBeCloseTo(1, 5);
  });

  test("the settings a gateway may need: dims in the request, prefixes, smaller batches, a query in the address", async () => {
    const { sent, fetch } = api();
    const e = make(fetch, { sendDims: true, queryPrefix: "query: ", documentPrefix: "passage: ", batchSize: 2, baseUrl: "https://gateway.example/x?version=1" });
    const out = await e.embed(["a", "bb", "ccc"], "RETRIEVAL_DOCUMENT");
    expect(out).toHaveLength(3);
    expect(sent.map((s) => s.body.input)).toEqual([["passage: a", "passage: bb"], ["passage: ccc"]]);
    expect(sent[0]!.body.dimensions).toBe(3);
    expect(sent[0]!.url).toBe("https://gateway.example/x/embeddings?version=1");
    await e.embed(["a"], "RETRIEVAL_QUERY");
    expect(sent[2]!.body.input).toEqual(["query: a"]);
  });

  test("a wrong setting pauses, a busy server is tried again, and neither repeats the key or the text", async () => {
    const cases: [number, Record<string, string>, Partial<EmbedError>][] = [
      // Whatever the API answers for it: a list of statuses would always miss one.
      ...[400, 401, 402, 403, 404, 405, 410, 415, 422, 451].map((n): [number, Record<string, string>, Partial<EmbedError>] => [n, {}, { config: true, retryable: false }]),
      [307, { location: "https://elsewhere.example" }, { config: true, retryable: false }],
      [429, { "retry-after": "7" }, { config: false, retryable: true, retryAfterMs: 7000 }],
      [408, {}, { config: false, retryable: true }],
      [503, {}, { config: false, retryable: true }],
    ];
    for (const [status, headers, want] of cases) {
      const err = await failure(make(api(() => new Response("team-key-123 my text", { status, headers })).fetch).embed(["my text"], "RETRIEVAL_DOCUMENT"));
      expect(err).toMatchObject({ status, ...want });
      expect(err.message).not.toMatch(/team-key|my text/);
      expect(err.message.includes("put the final address in embed.base_url")).toBe(status === 307);
    }
    const down = await failure(make((async () => { throw new Error("down my text"); }) as unknown as typeof fetch).embed(["my text"], "RETRIEVAL_DOCUMENT"));
    expect(down).toMatchObject({ retryable: true, message: "no answer from gateway.example (network error or timeout)" });
  });

  test("it is the text's fault only when an ordinary word goes through, however the API says no to it", async () => {
    const hasPoison = (s: Sent) => s.body.input.some((t) => t.includes("poison"));
    const zero = (s: Sent) => Response.json({ data: s.body.input.map((_, index) => ({ index, embedding: [0, 0, 0] })) });
    for (const no of [() => new Response("", { status: 400 }), () => new Response("", { status: 403 }), () => Response.json({ error: "blocked" }), () => Response.json({ data: [{ index: 0, embedding: null }] }), zero]) {
      const picky = api((s) => (hasPoison(s) ? no(s) : undefined));
      expect(await failure(make(picky.fetch).embed(["poison"], "RETRIEVAL_DOCUMENT"))).toMatchObject({ config: false, retryable: false });
      expect(picky.sent.at(-1)!.body.input).toEqual(["hello"]);
      expect(await failure(make(api(no).fetch).embed(["ok"], "RETRIEVAL_DOCUMENT"))).toMatchObject({ config: true, retryable: false });
      // A search doesn't wait for a second call.
      picky.sent.length = 0;
      await failure(make(picky.fetch).embed(["poison"], "RETRIEVAL_QUERY"));
      expect(picky.sent).toHaveLength(1);
    }
    // A server error is the server's at first, and the text's when it keeps coming for that text only.
    const crash = api((s) => (hasPoison(s) ? new Response("", { status: 500 }) : undefined));
    const e = make(crash.fetch);
    const kinds: boolean[] = [];
    for (let i = 0; i < 4; i++) kinds.push((await failure(e.embed(["poison"], "RETRIEVAL_DOCUMENT"))).retryable);
    expect(kinds).toEqual([true, true, true, false]);
  });

  test("an answer of another size than hub.yaml says names both, and vectors that can't be told apart are refused whole", async () => {
    const say = (res: () => Response, texts = ["a", "b"]) => failure(make(api(res).fetch).embed(texts, "RETRIEVAL_DOCUMENT"));
    const data = (...d: unknown[]) => () => Response.json({ data: d });
    const at = (index: number | undefined, embedding: unknown = [1, 0, 0]) => ({ index, embedding });
    expect(await say(data(at(0, [1, 2]), at(1, [1, 2])))).toMatchObject({ message: expect.stringMatching(/expected 1 embeddings, got 2|returns 2 numbers per text and embed\.dims says 3; set dims to 2/) });
    const small = api(undefined, 2);
    expect(await failure(make(small.fetch).embed(["a", "b"], "RETRIEVAL_DOCUMENT"))).toMatchObject({ config: true, message: expect.stringMatching(/returns 2 numbers per text and embed\.dims says 3; set dims to 2/) });
    for (const res of [data(at(0)), data(at(0), at(0)), data(at(0), at(7)), data(at(undefined), at(0)), data(at(0), at(1, "AAAA")), data(at(0), at(1, ["1", "0", "0"])), data(at(0), at(1, [1, null, 1e999])), () => new Response("<html>")]) {
      await say(res);
    }
    // An API that numbers none of them means their order.
    const plain = api((s) => Response.json({ data: s.body.input.map((t) => ({ embedding: vec(t) })) }));
    expect((await make(plain.fetch).embed(["a", "four"], "RETRIEVAL_DOCUMENT")).map((v) => Math.round(v[0]! / v[1]!))).toEqual([1, 4]);
  });
});

const base = { version: 1, services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } }, auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }, nodes: {} };
const gateway = { provider: "openai-compatible", base_url: "https://gateway.example/v1", model: "text-embed", dims: 3, key_env: "TEAM_KEY" };
const cfg = (embed: object, more: object = {}): HubConfig => hubConfigSchema.parse({ ...base, embed, ...more });
const secrets = (keys: Record<string, string>) => ({ get: (k: string) => keys[k], warnings: [] });

function dbWith(...texts: string[]) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-embed-openai-")), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  db.exec("INSERT INTO sessions (id, node, harness, native_id, kind) VALUES ('n:claude:s', 'n', 'claude', 's', 'main')");
  texts.forEach((t, i) => db.query("INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES ('n:claude:s', ?, 1, 'user', ?, ?, 0)").run(i, t, t.length));
  return db;
}
const chunks = (db: ReturnType<typeof dbWith>) => db.query("SELECT id, status, attempts, model, hex(vec) AS vec, scale, embedded_at FROM chunks ORDER BY id").all() as { id: number; status: string; attempts: number; model: string; vec: string }[];

describe("embed: on any gateway", () => {
  test("needs what can't be guessed, and never borrows Gemini's defaults", () => {
    expect(cfg(gateway).embed).toEqual({ ...gateway, send_dims: false, batch_size: 32, timeout_seconds: 60 } as never);
    for (const missing of ["base_url", "model", "dims", "key_env"]) expect([missing, hubConfigSchema.safeParse({ ...base, embed: { ...gateway, [missing]: undefined } }).success]).toEqual([missing, false]);
    for (const bad of [{ base_url: "ftp://x/v1" }, { dims: 0 }, { batch_size: 0 }, { api_key: "x" }]) expect(hubConfigSchema.safeParse({ ...base, embed: { ...gateway, ...bad } }).success).toBe(false);
    // Gemini's section is what it was.
    expect(cfg({ provider: "gemini" }).embed).toEqual({ provider: "gemini", dims: 768, key_env: "GEMINI_API_KEY", min_score: 0.62 });
    expect(hubConfigSchema.safeParse({ ...base, embed: { provider: "gemini", base_url: "https://x.example" } }).success).toBe(false);
  });

  test("indexes and searches with one key, and calls nobody but the gateway", async () => {
    const { sent, fetch } = api();
    const db = dbWith("the loader was fixed in the parser", "tea is ready in the kitchen now");
    const s = buildServices(db, cfg(gateway), secrets({ TEAM_KEY: "k" }), { fetch, log: () => {} });
    expect(s.warnings).toEqual([expect.stringMatching(/min_score is not set/)]);
    const stop = new AbortController();
    const loop = s.embedQueue!.run(stop.signal);
    for (let i = 0; i < 200 && s.embedStatus!().done < 2; i++) await Bun.sleep(5);
    stop.abort();
    await loop;
    expect(s.embedStatus!()).toMatchObject({ model: "text-embed", done: 2, indexed: 2, failed: 0 });
    // No threshold of another model's stands in the way of a weak match.
    const r = await s.retrieve({ q: "qwertyuiop" });
    expect([r.mode, r.results.length]).toEqual(["hybrid", 1]);
    // One of its own does, for that search or as the setting, and changes nothing about the stored vectors.
    expect((await s.retrieve({ q: "qwertyuiop", min_score: 1 })).results).toEqual([]);
    const strict = buildServices(db, cfg({ ...gateway, min_score: 1 }), secrets({ TEAM_KEY: "k" }), { fetch, log: () => {} });
    expect([strict.warnings, strict.embedStatus!().indexed, (await strict.retrieve({ q: "qwertyuiop" })).results]).toEqual([[], 2, []]);
    expect((await strict.retrieve({ q: "qwertyuiop", min_score: 0 })).results.length).toBe(1);
    expect(new Set(sent.map((x) => new URL(x.url).host))).toEqual(new Set(["gateway.example"]));
    expect(buildServices(db, cfg({ ...gateway, min_score: 0.4 }), secrets({ TEAM_KEY: "k" })).warnings).toEqual([]);
    expect(buildServices(db, cfg(gateway), secrets({ GEMINI_API_KEY: "g" })).warnings).toEqual(["embed: disabled, TEAM_KEY is not set; search is keyword-only"]);
  });

  test("a wrong size in hub.yaml uses up nobody's attempts: fixed, everything is embedded", async () => {
    const db = dbWith("the first message is here", "the second message is here");
    const queue = (dims: number) => new EmbedQueue(db, make(api().fetch, { dims }), new VectorIndex(dims), { model: "text-embed", dims });
    const wrong = queue(5);
    for (let i = 0; i < 5; i++) expect((await wrong.tick()).backoffMs).toBeGreaterThan(0);
    expect(chunks(db).map((c) => [c.status, c.attempts])).toEqual([["pending", 0], ["pending", 0]]);
    // The same through the server: what it was first started with binds nobody while there are no vectors.
    for (const [dims, done] of [[5, 0], [3, 2]] as const) {
      const s = buildServices(db, cfg({ ...gateway, dims, min_score: 0.1 }), secrets({ TEAM_KEY: "k" }), { fetch: api().fetch, log: () => {} });
      expect(s.warnings).toEqual([]);
      const stop = new AbortController();
      const loop = s.embedQueue!.run(stop.signal);
      await Bun.sleep(100);
      stop.abort();
      await loop;
      expect(s.embedStatus!().done).toBe(done);
    }
  });

  test("a gateway that repeats an index gives nobody another message's vector: the texts go again one by one", async () => {
    const db = dbWith("the first message is here", "the second, longer message is here");
    const { sent, fetch } = api((s) => (s.body.input.length > 1 ? Response.json({ data: s.body.input.map(() => ({ index: 0, embedding: [9, 9, 9] })) }) : undefined));
    const index = new VectorIndex(3);
    const queue = new EmbedQueue(db, make(fetch), index, { model: "text-embed", dims: 3 });
    for (let i = 0; i < 4 && index.size < 2; i++) await queue.tick();
    expect(sent.map((s) => s.body.input.length)).toEqual([2, 1, 1, 1]);
    expect(sent[1]!.body.input).toEqual(["hello"]);
    expect(chunks(db).map((c) => [c.status, c.attempts])).toEqual([["done", 0], ["done", 0]]);
    const right = await make(api().fetch).embed(["the second, longer message is here"], "RETRIEVAL_DOCUMENT");
    expect(index.search(right[0]!, 1)[0]).toMatchObject({ chunkId: 2 });
  });

  test("vectors from a build that kept no recipe stay in use; a size that isn't theirs is caught", () => {
    const db = dbWith("a message that was indexed before");
    db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale, model, embedded_at) VALUES (1, 'n:claude:s', 0, 10, 'done', ?, 0.01, 'text-embed', 5)").run(new Uint8Array([100, 20, 0]));
    const start = (dims: number) => buildServices(db, cfg({ ...gateway, dims, min_score: 0.1 }), secrets({ TEAM_KEY: "k" }));
    expect([start(3).warnings, start(3).embedStatus!().indexed]).toEqual([[], 1]);
    expect(start(4).warnings).toEqual([expect.stringMatching(/embed\.dims changed.*search goes by words only until the size is back/)]);
  });

  test("one text the API never takes is given up and holds nobody else up", async () => {
    for (const no of [400, 403, 500]) {
      const db = dbWith("the first message is here", "this poison message is here", "the third message is here");
      const { fetch } = api((s) => (s.body.input.some((t) => t.includes("poison")) ? new Response("", { status: no }) : undefined));
      const queue = new EmbedQueue(db, make(fetch), new VectorIndex(3), { model: "text-embed", dims: 3 });
      for (let i = 0; i < 40; i++) await queue.tick();
      expect([no, chunks(db).map((c) => c.status)]).toEqual([no, ["done", "failed", "done"]]);
    }
  });

  test("a gateway taking over Gemini's name can't mix a prefix in, and Gemini can't take over a gateway's", () => {
    const db = dbWith("a message that was indexed before");
    db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale, model, embedded_at) VALUES (1, 'n:claude:s', 0, 10, 'done', ?, 0.01, 'gemini-embedding-2-preview', 5)").run(new Uint8Array([100, 20, 0]));
    const keys = secrets({ TEAM_KEY: "k", GEMINI_API_KEY: "g" });
    const as = (o: object) => buildServices(db, cfg({ ...gateway, stored_as: "gemini-embedding-2", min_score: 0.1, ...o }), keys);
    expect(as({ document_prefix: "passage: " }).warnings).toEqual([expect.stringMatching(/embed\.document_prefix changed/)]);
    expect(as({}).warnings).toEqual([]);
    db.query("INSERT INTO embed_state (key, value) VALUES ('recipe:gemini-embedding-2', ?)").run(JSON.stringify({ dims: 3, document_prefix: "passage: " }));
    expect(buildServices(db, cfg({ provider: "gemini", dims: 3 }), keys).embedQueue).toBeUndefined();
  });

  test("the same model under another id keeps its vectors with stored_as", async () => {
    const db = dbWith("a message that was indexed before");
    db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale, model, embedded_at) VALUES (1, 'n:claude:s', 0, 10, 'done', ?, 0.01, 'text-embed', 5)").run(new Uint8Array(new Int8Array([100, 20, 0]).buffer));
    const { sent, fetch } = api();
    const s = buildServices(db, cfg({ ...gateway, model: "team/text-embed-2026", stored_as: "text-embed", min_score: 0.1 }), secrets({ TEAM_KEY: "k" }), { fetch });
    expect([s.warnings, s.embedStatus!()]).toEqual([[], { model: "text-embed", done: 1, pending: 0, failed: 0, indexed: 1 }]);
    expect((await s.retrieve({ q: "qwertyuiop" })).results.length).toBe(1);
    expect(sent[0]!.body.model).toBe("team/text-embed-2026");
  });

  test("another size or document prefix under the same name stops new vectors, keeps the old ones, and says so", async () => {
    const db = dbWith("the first message is here");
    const start = async (e: object) => {
      const s = buildServices(db, cfg({ ...gateway, min_score: 0.1, ...e }), secrets({ TEAM_KEY: "k" }), { fetch: api().fetch, log: () => {} });
      const stop = new AbortController();
      const loop = s.embedQueue?.run(stop.signal);
      for (let i = 0; i < 40 && s.embedQueue && s.embedStatus!().done < 1; i++) await Bun.sleep(5);
      stop.abort();
      await loop;
      return s;
    };
    expect((await start({})).warnings).toEqual([]);
    const before = chunks(db);
    const prefixed = await start({ document_prefix: "passage: " });
    expect(prefixed.embedQueue).toBeUndefined();
    expect(prefixed.warnings).toEqual([expect.stringMatching(/embed\.document_prefix changed since the vectors stored as text-embed were made/)]);
    expect((await prefixed.retrieve({ q: "qwertyuiop" })).results.length).toBe(1);
    expect((await start({ dims: 4 })).warnings.at(-1)).toMatch(/embed\.dims changed/);
    // Asking differently is no such change, and neither is another address.
    expect((await start({ query_prefix: "query: ", base_url: "https://other.example/v1", batch_size: 8 })).warnings).toEqual([]);
    expect((await start({ document_prefix: "passage: ", stored_as: "text-embed+passage" })).embedQueue).toBeDefined();
    expect(chunks(db)).toEqual(before);
  });

  test("switching models touches no stored vector, says what that means, and switching back finds them all", async () => {
    const db = dbWith("one message that was indexed before", "another message indexed before");
    const blob = new Uint8Array(new Int8Array([100, 20, 0]).buffer);
    for (const [i, model] of ["gemini-embedding-2", "gemini-embedding-2-preview"].entries()) db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale, model, embedded_at) VALUES (?, 'n:claude:s', 0, 10, 'done', ?, 0.01, ?, 5)").run(i + 1, blob, model);
    db.query("INSERT INTO embed_state (key, value) VALUES ('last_event_id', 2)").run();
    const before = chunks(db);
    const gemini = cfg({ provider: "gemini", dims: 3 });
    const keys = secrets({ TEAM_KEY: "k", GEMINI_API_KEY: "g" });
    // Staying on Gemini: both ids are one model, and there is nothing to say.
    const same = buildServices(db, gemini, keys);
    expect([same.warnings, same.embedStatus!().indexed]).toEqual([[], 2]);

    const { sent, fetch } = api();
    const s = buildServices(db, cfg({ ...gateway, min_score: 0.3 }), keys, { fetch, log: () => {} });
    expect(s.warnings).toEqual([expect.stringMatching(/2 stored vectors were made by gemini-embedding-2, gemini-embedding-2-preview, not text-embed\. They are kept/)]);
    expect(s.embedStatus!()).toMatchObject({ done: 2, indexed: 0 });
    db.query("INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES ('n:claude:s', 9, 1, 'user', 'a message after the switch', 26, 0)").run();
    const stop = new AbortController();
    const loop = s.embedQueue!.run(stop.signal);
    for (let i = 0; i < 200 && s.embedStatus!().done < 3; i++) await Bun.sleep(5);
    stop.abort();
    await loop;
    expect(sent.flatMap((x) => x.body.input)).toEqual(["a message after the switch"]);
    expect(chunks(db).slice(0, 2)).toEqual(before);
    expect(buildServices(db, gemini, keys).embedStatus!().indexed).toBe(2);
  });

  test("hub models looks on the gateway, and nothing asks Google", async () => {
    // The registry's entry can't send it elsewhere.
    const c = cfg(gateway, { models: { embed: { provider: "gemini" } } });
    expect(resolveRole(c, "embed")).toMatchObject({ provider: "openai-compatible", id: "text-embed", base_url: "https://gateway.example/v1", key_env: "TEAM_KEY" });
    const urls: string[] = [];
    const rep = await checkModels(c, secrets({ TEAM_KEY: "k", GEMINI_API_KEY: "g" }), {
      fetch: (async (u: string) => (urls.push(u), Response.json({ data: [{ id: "text-embed" }] }))) as unknown as typeof fetch,
      run: async () => ({ status: 1, stdout: "", error: "none" }),
    } as never);
    expect(rep.roles.find((r) => r.role === "embed")).toMatchObject({ status: "ok", id: "text-embed" });
    expect(urls).toEqual(["https://gateway.example/v1/models"]);
  });

  test("model_hosts: hub.yaml is refused if anything would go elsewhere, and a redirect isn't followed", async () => {
    const ask = (base_url: string) => ({ models: [{ name: "a", base_url, model: "m", key_env: "TEAM_KEY" }] });
    const ok = "https://gateway.example/v1";
    const problems = (o: object) => {
      const r = hubConfigSchema.safeParse({ ...base, embed: gateway, ask: ask(ok), model_hosts: ["gateway.example"], ...o });
      return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    };
    expect(problems({})).toEqual([]);
    expect(problems({ embed: { provider: "gemini" } })).toEqual(["embed.provider: generativelanguage.googleapis.com is not in model_hosts"]);
    expect(problems({ ask: ask("https://elsewhere.example/v1") })).toEqual(["ask.models.0.base_url: elsewhere.example is not in model_hosts"]);
    expect(problems({ ask: { ...ask(ok), pick: ask("https://gateway.example.evil.example/v1") } })).toEqual(["ask.pick.models.0.base_url: gateway.example.evil.example is not in model_hosts"]);
    expect(problems({ router: { classifier: {} } })).toEqual(["router.classifier.url: openrouter.ai is not in model_hosts"]);
    expect(problems({ router: { classifier: { url: ok, prefer: { name: "p", url: "https://p.example/v1", key_env: "K" } } } })).toEqual(["router.classifier.prefer.url: p.example is not in model_hosts"]);
    expect(problems({ ask: ask("http://gateway.example/v1") })).toEqual(["ask.models.0.base_url: model_hosts allows https only, except on this machine"]);
    expect(problems({ ask: ask("http://127.0.0.1:8080/v1"), model_hosts: ["gateway.example", "127.0.0.1:8080"] })).toEqual([]);
    // Without the list nothing is refused, as before.
    expect(problems({ ask: ask("http://anywhere.example/v1"), model_hosts: undefined })).toEqual([]);

    const redirects: (string | undefined)[] = [];
    const fetch = (async (_: string, init: RequestInit) => (redirects.push(init.redirect), new Response("", { status: 500 }))) as unknown as typeof globalThis.fetch;
    for (const model_hosts of [["gateway.example"], undefined]) await buildServices(dbWith("something to find here"), cfg(gateway, { ask: ask(ok), model_hosts }), secrets({ TEAM_KEY: "k" }), { fetch, log: () => {} }).ask!({ q: "something" });
    const half = redirects.length / 2;
    expect(redirects.slice(0, half)).not.toContain(undefined);
    expect(redirects.slice(half)).toContain(undefined);
  });

  test("a router on a chat model of the gateway doesn't quietly fall back to jev's address or name", () => {
    const warn = (classifier: object) => buildServices(dbWith(), cfg(gateway, { router: { classifier: { provider: "llm-json", key_env: "TEAM_KEY", ...classifier } } }), secrets({ TEAM_KEY: "k" })).warnings.filter((w) => w.startsWith("router"));
    expect(warn({ url: "https://gateway.example/v1" })).toHaveLength(1);
    expect(warn({ model: "chat" })).toHaveLength(1);
    expect(warn({ url: "https://gateway.example/v1", model: "chat" })).toEqual([]);
  });
});

test("suggestMinScore takes the middle of the gap, and says what each side loses when there is none", () => {
  expect(suggestMinScore([0.6, 0.7, 0.8], [0.2, 0.3, 0.4])).toEqual({ min_score: 0.51, expected: 1, other: 0 });
  expect(suggestMinScore([0.5, 0.8], [0.4, 0.6])).toMatchObject({ expected: 1, other: 0.5 });
  expect(suggestMinScore([], [0.1])).toBeNull();
});
