import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { LlmError } from "../src/server/llm.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { QUERY_LOG_FILENAME, QueryLog, startQueryLog, type QueryDetail, type QueryListing, type QueryLogCallers, type QueryRecordInput } from "../src/server/query-log.ts";
import type { AskResponse } from "../src/shared/api.ts";

const dirs: string[] = [];
const logs: QueryLog[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const log of logs.splice(0)) await log.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-query-evaluation-"));
  dirs.push(dir);
  return dir;
}

const callers: QueryLogCallers = { alpha: { capture_payload: true }, beta: {} };

function logger(options: Partial<ConstructorParameters<typeof QueryLog>[0]> = {}): QueryLog {
  const log = new QueryLog({ path: join(temp(), QUERY_LOG_FILENAME), warn: () => {}, callers, ...options });
  logs.push(log);
  return log;
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("query evaluation condition timed out");
    await Bun.sleep(10);
  }
}

function input(extra: Partial<QueryRecordInput> = {}): QueryRecordInput {
  const completedAt = Date.now();
  return {
    node: "alpha", kind: "search", status: 200, outcome: "ok", result_count: 1,
    started_at: completedAt - 25, completed_at: completedAt, ms: 25, config_version: "test", ...extra,
  };
}

function config(queryLog?: HubConfig["query_log"]): HubConfig {
  return hubConfigSchema.parse({
    version: 1, services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:0" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { alpha: { os: "linux" }, beta: { os: "linux" }, gamma: { os: "linux" } },
    query_log: queryLog,
  });
}

async function start(options: {
  queryLog?: QueryLog;
  settings?: HubConfig["query_log"] | null;
  ask?: NonNullable<Parameters<typeof createServer>[0]["ask"]>;
  retrieve?: NonNullable<Parameters<typeof createServer>[0]["retrieve"]>;
  max?: number;
} = {}) {
  const dir = temp();
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const settings = options.settings === null ? undefined : options.settings ?? { enabled: true, callers };
  const log = options.queryLog ?? startQueryLog(dir, settings);
  if (log && !options.queryLog) logs.push(log);
  const server = createServer({ db, config: config(settings), configVersion: "test", distDir: dir, port: 0,
    queryLog: log, ask: options.ask, retrieve: options.retrieve, askMaxPerMinute: options.max });
  stops.push(() => { server.stop(true); db.close(); });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = new Map<string, { authorization: string }>();
  for (const name of ["alpha", "beta", "gamma"]) {
    const { code } = createEnrollCode(db, name, ["search"], 10);
    const response = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux" }) });
    expect(response.status).toBe(200);
    const { token } = await response.json() as { token: string };
    headers.set(name, { authorization: `Bearer ${token}` });
  }
  return {
    db, dir, log: log!,
    get: (path = "", node = "alpha") => fetch(`${base}/v1/query-results${path}`, { headers: headers.get(node) }),
    post: (kind: string, body: unknown, node = "alpha") => fetch(`${base}/v1/${kind}`, { method: "POST", headers: headers.get(node), body: JSON.stringify(body) }),
  };
}

const answer: AskResponse = { status: "ok", answer: "synthetic answer", citations: [], queries: ["test query"], model: "local-test", rounds: 1, ms: 10 };

test("default, disabled, and missing allowlist create no history database", async () => {
  const app = await start({ settings: null, ask: async () => answer });
  expect((await app.post("search", { q: "synthetic" })).status).toBe(200);
  expect(await (await app.post("ask", { q: "synthetic" })).json()).toEqual(answer);
  expect((await app.get()).status).toBe(503);
  expect(startQueryLog(app.dir, { enabled: false, callers })).toBeUndefined();
  expect(startQueryLog(app.dir, { enabled: true })).toBeUndefined();
  expect(startQueryLog(app.dir, { callers })).toBeUndefined();
  expect(existsSync(join(app.dir, QUERY_LOG_FILENAME))).toBe(false);
  expect(() => config({ enabled: true, callers: { nonexistent: {} } })).toThrow("unknown caller node");
  expect(() => config({ enabled: true, callers, retention_hours: 169 })).toThrow();
});

test("per-caller opt in preserves safe metadata and redacts explicit full captures", async () => {
  const path = join(temp(), QUERY_LOG_FILENAME);
  const log = logger({ path, extraPatterns: ["synthetic-project", "^alpha$"] });
  const app = await start({ queryLog: log, ask: async () => answer });
  const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
  const returned = await (await app.post("search", { q: `query ${secret}`, repo: "synthetic-project", limit: 999, min_score: 0.6 })).json();
  await app.post("ask", { q: "a question", repo: "synthetic-project" }, "beta");
  await until(() => log.stats().written === 2);
  const alpha = await log.list("alpha", 50);
  const full = await log.detail("alpha", alpha.records[0]!.id);
  expect(full).toMatchObject({ node: "alpha", has_payload: true, request: { q: "query [REDACTED:openai_key]", repo: "[REDACTED:custom]", min_score: 0.6 }, response: returned });
  expect(JSON.stringify(full)).not.toContain(secret);
  expect(JSON.stringify(alpha)).not.toContain("query [REDACTED");
  const beta = await log.list("beta", 50);
  const metadata = await log.detail("beta", beta.records[0]!.id);
  expect(metadata).toMatchObject({ kind: "ask", has_payload: false, status: 200, result_count: 0 });
  expect(JSON.stringify(metadata)).not.toMatch(/a question|synthetic-project|synthetic answer|local-test/);
  expect(metadata).not.toHaveProperty("request");
  expect(metadata).not.toHaveProperty("response");
  expect(await log.close()).toBe(true);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  const reopened = logger({ path });
  await until(() => reopened.stats().state === "ready");
  expect(await reopened.detail("alpha", full!.id)).toEqual(full);
});

test("lists, pagination, and detail stay scoped to the authenticated node", async () => {
  const app = await start();
  await app.post("search", { q: "alpha 1" });
  await app.post("search", { q: "alpha 2" });
  await app.post("search", { q: "beta 1" }, "beta");
  await app.post("search", { q: "gamma 1" }, "gamma");
  await until(() => app.log.stats().written === 3);
  const list = await app.get("?limit=1");
  expect(list.headers.get("cache-control")).toContain("no-store");
  const alpha = await list.json() as QueryListing;
  const beta = await (await app.get("", "beta")).json() as QueryListing;
  expect(alpha).toMatchObject({ count: 2, records: [{ node: "alpha" }] });
  expect(beta).toMatchObject({ count: 1, records: [{ node: "beta" }] });
  expect(alpha).not.toHaveProperty("capture");
  const next = await (await app.get(`?before=${alpha.records[0]!.id}`)).json() as QueryListing;
  expect(next.records[0]!.id).not.toBe(alpha.records[0]!.id);
  expect(next.count).toBe(2);
  const betaId = beta.records[0]!.id;
  expect(await (await app.get(`?before=${betaId}`)).json()).toEqual({ records: [], count: 2 });
  expect((await app.get(`/${betaId}`)).status).toBe(404);
  expect((await app.get(`/${crypto.randomUUID()}`)).status).toBe(404);
  expect((await app.get("", "gamma")).status).toBe(403);
  expect((await app.get("", "anonymous")).status).toBe(401);
  expect((await app.get("?limit=101")).status).toBe(400);
  expect((await app.get("?before=1")).status).toBe(400);
  app.db.query("UPDATE nodes SET scopes='ingest' WHERE name='beta'").run();
  expect((await app.get(`/${betaId}`, "beta")).status).toBe(403);
});

test("opt-outs and shared or unknown selectors bypass evaluation", async () => {
  const app = await start({ ask: async () => answer });
  await app.post("search", { q: "opted out Search", log: false });
  await app.post("ask", { q: "opted out Ask", log: false });
  await app.post("ask", { q: " ", log: false });
  expect(app.db.query("SELECT COUNT(*) AS n FROM usage_log").get()).toEqual({ n: 0 });
  await app.post("search", { q: "synthetic team", team: "test" });
  await app.post("ask", { q: "synthetic shared", scope: "team" });
  await app.post("search", { q: "unknown audience", future_audience: "test" });
  await app.post("search?scope=team", { q: "query parameter scope" });
  await app.post("search", { q: "ordinary", scope: "mine" });
  await until(() => app.log.stats().written === 1);
  expect(app.log.stats().pending).toBe(0);
  const { records, count } = await app.log.list("alpha", 100);
  expect(count).toBe(1);
  expect((await app.log.detail("alpha", records[0]!.id))?.request).toEqual({ q: "ordinary" });
});

test("validation and provider errors keep timings and outcomes without bodies", async () => {
  const app = await start({ ask: async () => { throw new LlmError("synthetic provider error", []); } });
  expect((await app.post("search", { q: "x", min_score: 4 })).status).toBe(400);
  const response = await app.post("ask", { q: "synthetic failure" });
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ detail: "synthetic provider error" });
  await until(() => app.log.stats().written === 2);
  const { records } = await app.log.list("alpha", 50);
  expect(records.map(({ status }) => status).sort()).toEqual([400, 502]);
  for (const row of records) {
    const detail = await app.log.detail("alpha", row.id) as QueryDetail;
    expect(detail.has_payload).toBe(false);
    expect(detail).not.toHaveProperty("request");
    expect(detail).not.toHaveProperty("response");
  }
});

test("per-caller record and saved byte bounds retain recent rows without evicting another caller", async () => {
  const counted = logger({ maxStoredRecords: 2 });
  const now = Date.now();
  counted.enqueue(input({ node: "beta" }));
  counted.enqueue(input({ completed_at: now - 50, outcome: "oldest" }));
  counted.enqueue(input({ completed_at: now - 40, outcome: "older" }));
  counted.enqueue(input({ completed_at: now, outcome: "newest" }));
  await until(() => counted.stats().written === 4);
  expect((await counted.list("alpha", 50)).records.map(({ outcome }) => outcome)).toEqual(["newest", "older"]);
  expect((await counted.list("beta", 50)).count).toBe(1);

  const bytes = logger({ maxStoredBytes: 1024 });
  const payload = { request: { q: "payload" }, response: JSON.stringify({ answer: "x".repeat(500) }) };
  bytes.enqueue(input({ completed_at: now - 5, outcome: "old", payload }));
  bytes.enqueue(input({ completed_at: now, outcome: "new", payload }));
  bytes.enqueue(input({ payload: { ...payload, response: JSON.stringify({ answer: "y".repeat(1024) }) } }));
  await until(() => bytes.stats().written === 2 && bytes.stats().dropped === 1);
  expect((await bytes.list("alpha", 50)).records.map(({ outcome }) => outcome)).toEqual(["new"]);
});

test("idle expiry deletes rows and policy downgrades remove previous payloads on startup", async () => {
  const path = join(temp(), QUERY_LOG_FILENAME);
  const idle = logger({ path, retentionMs: 600 });
  idle.enqueue(input());
  await until(() => idle.stats().written === 1);
  const before = await idle.list("alpha", 50);
  const check = new Database(path, { readonly: true });
  try {
    // This independent reader can overlap the expiry worker's DELETE commit.
    check.exec("PRAGMA busy_timeout=1000");
    const count = () => (check.query("SELECT COUNT(*) AS n FROM query_results").get() as { n: number }).n;
    expect(count()).toBe(1);
    await until(() => count() === 0);
    expect((await idle.list("alpha", 50)).count).toBe(0);
    expect(await idle.detail("alpha", before.records[0]!.id)).toBeNull();
  } finally { check.close(); }
  await idle.close();

  const captured = logger({ path });
  captured.enqueue(input({ payload: { request: { q: "erase-test" }, response: '{}' } }));
  captured.enqueue(input({ node: "alpha" }));
  captured.enqueue(input({ node: "beta" }));
  expect(await captured.close()).toBe(true);
  const downgraded = logger({ path, callers: { alpha: {} } });
  await until(() => downgraded.stats().state === "ready");
  expect(await downgraded.list("alpha", 50)).toMatchObject({ count: 1, records: [{ has_payload: false }] });
  expect(readFileSync(path).includes(Buffer.from("erase-test"))).toBe(false);
  await expect(downgraded.list("beta", 50)).rejects.toThrow("unavailable");
});

test("queue bounds drop excess records and SQLite lock leaves Search responsive", async () => {
  const bounded = logger({ maxPendingRecords: 1 });
  bounded.enqueue(input());
  bounded.enqueue(input());
  expect(bounded.stats()).toMatchObject({ dropped: 1, pending: 1 });
  expect(await bounded.close()).toBe(true);
  const capped = logger({ maxPendingBytes: 100 });
  capped.enqueue(input());
  expect(capped.stats()).toMatchObject({ dropped: 1, pending: 0 });

  const path = join(temp(), QUERY_LOG_FILENAME);
  const log = logger({ path });
  await until(() => log.stats().state === "ready");
  const app = await start({ queryLog: log });
  const lock = new Database(path);
  lock.exec("BEGIN IMMEDIATE");
  try {
    const response = await Promise.race([app.post("search", { q: "locked" }), Bun.sleep(300).then(() => "timeout")]);
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(200);
    expect(log.stats().written).toBe(0);
  } finally { lock.exec("ROLLBACK"); lock.close(); }
  await until(() => log.stats().written === 1);
});

test("rejects unrelated SQLite files and keeps Search and Ask available after storage failure", async () => {
  const path = join(temp(), QUERY_LOG_FILENAME);
  const foreign = new Database(path);
  foreign.exec("PRAGMA journal_mode=WAL; CREATE TABLE query_results(id INTEGER); INSERT INTO query_results VALUES (1)");
  const snapshot = () => [path, path + "-wal", path + "-shm"].map((file) => existsSync(file) ? { mode: statSync(file).mode, bytes: readFileSync(file) } : null);
  try {
    const before = snapshot();
    const log = logger({ path });
    await until(() => log.stats().state === "disabled");
    expect(snapshot()).toEqual(before);
    const app = await start({ queryLog: log, ask: async () => answer });
    expect((await app.post("search", { q: "synthetic" })).status).toBe(200);
    expect((await app.post("ask", { q: "synthetic" })).status).toBe(200);
    expect((await app.get()).status).toBe(503);
  } finally { foreign.close(); }
});
