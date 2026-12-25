import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema } from "../src/config/schema.ts";
import { sha256hex } from "../src/server/auth.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { SkillOperationInput, SkillOperationView } from "../src/shared/skill-ops.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "hub-skill-ops-"));
  let db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const config = hubConfigSchema.parse({ version: 1, auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    nodes: Object.fromEntries(["controller", "target", "other", "reader", "claimonly", "unenrolled"].map((name) => [name, { os: "linux", harnesses: {} }])),
  });
  for (const [name, scopes] of [["controller", "dispatch"], ["target", "dispatch,claim"], ["other", "dispatch,claim"], ["reader", "search"], ["claimonly", "claim"]]) {
    db.query("INSERT INTO nodes (name,os,token_hash,scopes,enrolled_at) VALUES (?, 'linux', ?, ?, 1)")
      .run(name!, sha256hex(name!), scopes!);
  }
  const clock = { now: 1_000_000 };
  let server = createServer({ db, config, configVersion: "test", distDir: dir, port: 0, now: () => clock.now });
  const call = (who: string, method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method, headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  cleanups.push(() => { server.stop(true); db.close(); });
  return { db, clock, call, url: () => `http://127.0.0.1:${server.port}`, restart: () => { server.stop(true); db.close(); db = openDb(join(dir, "hub.sqlite")); migrate(db, MIGRATIONS); server = createServer({ db, config, configVersion: "test", distDir: dir, port: 0, now: () => clock.now }); } };
}
function input(overrides: Partial<SkillOperationInput> = {}): SkillOperationInput {
  return { id: "skill-op-0001", node: "target", target: "target:codex", action: "inventory", worker_digest: "a".repeat(64), request: { root: "skills", nested: { b: 2, a: 1 } }, ...overrides };
}
const endpoint = "/v1/skill-ops";

describe("deterministic skill operation HTTP API", () => {
  test("creates durable operation, canonical retries preserve identity, changed input/requester conflict", async () => {
    const { call, restart, clock } = fixture();
    const first = await call("controller", "POST", endpoint, input());
    expect(first.status).toBe(201);
    const view = await first.json() as SkillOperationView;
    expect(view).toMatchObject({ ...input(), requester: "controller", state: "queued", response: null, created_at: clock.now, finished_at: null });
    const retry = await call("controller", "POST", endpoint, input({ request: { nested: { a: 1, b: 2 }, root: "skills" } }));
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(view);
    expect((await call("controller", "POST", endpoint, input({ action: "inspect" }))).status).toBe(409);
    expect((await call("other", "POST", endpoint, input())).status).toBe(409);
    restart();
    expect(await (await call("controller", "GET", `${endpoint}/${view.id}`)).json()).toEqual(view);
  });

  test("requires dispatch for creation and requester reads, permits target reads only with claim scope", async () => {
    const { call } = fixture();
    expect((await call("missing", "POST", endpoint, input())).status).toBe(401);
    expect((await call("reader", "POST", endpoint, input())).status).toBe(403);
    expect((await call("claimonly", "POST", endpoint, input())).status).toBe(403);
    expect((await call("controller", "POST", endpoint, input())).status).toBe(201);
    expect((await call("reader", "GET", `${endpoint}/${input().id}`)).status).toBe(403);
    expect((await call("other", "GET", `${endpoint}/${input().id}`)).status).toBe(404);
    expect((await call("target", "GET", `${endpoint}/${input().id}`)).status).toBe(200);
    expect((await call("claimonly", "GET", `${endpoint}/${input().id}`)).status).toBe(404);
    expect((await call("controller", "GET", `${endpoint}/nonexist-123`)).status).toBe(404);
  });

  test("claim-only target can read its own job; requester losing dispatch cannot read it", async () => {
    const { call, db } = fixture();
    const request = input({ node: "claimonly", target: "claimonly:codex" });
    expect((await call("controller", "POST", endpoint, request)).status).toBe(201);
    expect((await call("claimonly", "GET", `${endpoint}/${request.id}`)).status).toBe(200);
    db.query("UPDATE nodes SET scopes = 'claim' WHERE name = 'controller'").run();
    expect((await call("controller", "GET", `${endpoint}/${request.id}`)).status).toBe(403);
    expect((await call("claimonly", "GET", "/v1/jobs/claim?skills=1")).status).toBe(200);
    expect((await call("claimonly", "POST", `${endpoint}/${request.id}/finish`, { ok: true })).status).toBe(200);
  });

  test("strictly validates the envelope, actions, IDs, digest and destination enrollment", async () => {
    const { call, db } = fixture();
    const invalid = [null, [], {}, { ...input(), command: "touch /tmp/no" }, input({ id: "short" }), input({ id: "é".repeat(10) }),
      input({ id: "../unsafe" }), input({ id: "x".repeat(101) }), input({ action: "exec" as never }), input({ worker_digest: "unpinned" }),
      input({ request: [] as never }), input({ target: "other:codex" }), input({ target: "target:../../etc" })];
    for (const body of invalid) expect((await call("controller", "POST", endpoint, body)).status).toBe(400);
    for (const node of ["unknown", "unenrolled"]) expect((await call("controller", "POST", endpoint, input({ node, target: `${node}:codex` }))).status).toBe(400);
    db.query("INSERT INTO nodes (name,os,token_hash,scopes,enrolled_at) VALUES ('constructor','linux',?,'claim',1)").run(sha256hex("constructor"));
    expect((await call("controller", "POST", endpoint, input({ node: "constructor", target: "constructor:codex" }))).status).toBe(400);
    db.query("UPDATE nodes SET revoked_at = 1 WHERE name = 'target'").run();
    expect((await call("controller", "POST", endpoint, input())).status).toBe(400);
    db.query("UPDATE nodes SET revoked_at = NULL, enrolled_at = NULL WHERE name = 'target'").run();
    expect((await call("controller", "POST", endpoint, input())).status).toBe(400);
  });

  test("strict envelopes reject prototype-named fields and canonical identity preserves every request key", async () => {
    const { call } = fixture();
    for (const key of ["__proto__", "constructor", "toString"]) {
      const extra = JSON.parse(JSON.stringify(input()).slice(0, -1) + `,"${key}":1}`);
      expect((await call("controller", "POST", endpoint, extra)).status).toBe(400);
    }
    const request = JSON.parse('{"__proto__":{"a":1},"constructor":2}');
    const created = await call("controller", "POST", endpoint, input({ request }));
    expect(created.status).toBe(201);
    expect((await created.json() as SkillOperationView).request).toEqual(request);
    expect((await call("controller", "POST", endpoint, input({ request: { constructor: 2 } }))).status).toBe(409);
    await call("target", "GET", "/v1/jobs/claim?skills=1");
    expect((await call("target", "POST", `${endpoint}/${input().id}/finish`, JSON.parse('{"ok":true,"__proto__":1}'))).status).toBe(400);
  });

  test("old agents never consume operations; skills capability works even at only=fetch", async () => {
    const { call } = fixture();
    await call("controller", "POST", endpoint, input());
    expect(await (await call("target", "GET", "/v1/jobs/claim")).json()).toEqual({ job: null });
    expect(await (await call("other", "GET", "/v1/jobs/claim?skills=1")).json()).toEqual({ job: null });
    const claimed = await (await call("target", "GET", "/v1/jobs/claim?skills=1&only=fetch")).json() as any;
    expect(claimed.job).toBeNull();
    expect(claimed.skill_operation).toEqual({ ...input(), requester: "controller" });
    expect(await (await call("target", "GET", "/v1/jobs/claim?skills=1")).json()).toEqual({ job: null });
    expect((await (await call("controller", "GET", `${endpoint}/${input().id}`)).json() as SkillOperationView).state).toBe("claimed");
  });

  test("lost finish reoffers same durable ID after lease and retries finish immutably", async () => {
    const { call, clock, restart } = fixture();
    await call("controller", "POST", endpoint, input());
    const first = await (await call("target", "GET", "/v1/jobs/claim?skills=1")).json() as any;
    clock.now += 119_999;
    expect(await (await call("target", "GET", "/v1/jobs/claim?skills=1")).json()).toEqual({ job: null });
    clock.now += 1;
    restart();
    expect(await (await call("target", "GET", "/v1/jobs/claim?skills=1")).json()).toEqual(first);
    const result = { ok: true, result: { receipt: { b: 2, a: 1 } } };
    const finish = await call("target", "POST", `${endpoint}/${input().id}/finish`, result);
    expect(finish.status).toBe(200);
    const done = await finish.json() as SkillOperationView;
    expect(done).toMatchObject({ state: "succeeded", response: result, finished_at: clock.now });
    const retry = await call("target", "POST", `${endpoint}/${input().id}/finish`, { result: { receipt: { a: 1, b: 2 } }, ok: true });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(done);
    expect((await call("target", "POST", `${endpoint}/${input().id}/finish`, { ok: false, error: "different" })).status).toBe(409);
    expect(await (await call("target", "GET", "/v1/jobs/claim?skills=1")).json()).toEqual({ job: null });
    expect(await (await call("controller", "GET", `${endpoint}/${input().id}`)).json()).toEqual(done);
  });

  test("finish is claim scoped, target restricted, claimed only, and validates result", async () => {
    const { call } = fixture();
    await call("controller", "POST", endpoint, input());
    const path = `${endpoint}/${input().id}/finish`;
    expect((await call("target", "POST", path, { ok: true })).status).toBe(409);
    expect((await call("controller", "POST", path, { ok: true })).status).toBe(403);
    expect((await call("other", "POST", path, { ok: true })).status).toBe(404);
    await call("target", "GET", "/v1/jobs/claim?skills=1");
    for (const result of [{}, { ok: "yes" }, { ok: true, state: "succeeded" }, { ok: false, error: 1 }, { ok: false, indeterminate: "yes" }]) {
      expect((await call("target", "POST", path, result)).status).toBe(400);
    }
    const finish = await call("target", "POST", path, { ok: false, error: "worker unavailable", indeterminate: true });
    expect(finish.status).toBe(200);
    expect(await finish.json()).toMatchObject({ state: "failed", response: { ok: false, error: "worker unavailable", indeterminate: true } });
  });

  test("bounds streamed requests and finish bodies, and rejects malformed or excessively deep JSON", async () => {
    const { call, url } = fixture();
    const raw = (body: string | ReadableStream<Uint8Array>) => fetch(`${url()}${endpoint}`, {
      method: "POST", headers: { authorization: "Bearer controller" }, body,
    });
    expect((await raw("not json")).status).toBe(400);
    let nested: unknown = {};
    for (let i = 0; i < 140; i++) nested = { nested };
    expect((await call("controller", "POST", endpoint, input({ request: { nested } }))).status).toBe(400);
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let count = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { if (++count <= 33) controller.enqueue(chunk); else controller.close(); },
    });
    expect((await raw(stream)).status).toBe(413);
    await call("controller", "POST", endpoint, input());
    await call("target", "GET", "/v1/jobs/claim?skills=1");
    expect((await call("target", "POST", `${endpoint}/${input().id}/finish`, { ok: true, result: "x".repeat(32 * 1024 * 1024) })).status).toBe(413);
    expect((await (await call("controller", "GET", `${endpoint}/${input().id}`)).json() as SkillOperationView).state).toBe("claimed");
  });

  test("accepts each known deterministic action without a model and rejects bodies over 32 MiB", async () => {
    const { call, db } = fixture();
    for (const action of ["inventory", "inspect", "history", "apply", "rollback"] as const) {
      expect((await call("controller", "POST", endpoint, input({ id: `skill-${action}-123`, action }))).status).toBe(201);
    }
    expect((db.query("SELECT COUNT(*) n FROM runs").get() as { n: number }).n).toBe(0);
    expect((await call("controller", "POST", endpoint, input({ request: { payload: "x".repeat(32 * 1024 * 1024) } }))).status).toBe(413);
  });
});
