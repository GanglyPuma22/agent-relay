import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { cleanSnapshot, linkSessions, MachineStatus, sessionRef } from "../src/server/machine-status.ts";
import { sha256hex } from "../src/server/auth.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

function start() {
  const dir = mkdtempSync(join(tmpdir(), "hub-ms-test-"));
  mkdirSync(join(dir, "dist"));
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const clock = { now: Date.now() };
  const config: HubConfig = {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60, status_view_key_sha256: sha256hex("view-key"), status_read_nodes: ["laptop"] },
    nodes: { laptop: { os: "windows", harnesses: {} } },
  };
  const server = createServer({ db, config, configVersion: "x", distDir: join(dir, "dist"), port: 0, now: () => clock.now });
  return { db, server, clock, config, base: `http://127.0.0.1:${server.port}` };
}

async function token(base: string, db: ReturnType<typeof openDb>, node: string): Promise<string> {
  const { code } = createEnrollCode(db, node, ["ingest"], 10);
  const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "windows", hostname: "h", agent_version: "0" }) });
  return ((await res.json()) as { token: string }).token;
}

const snap = {
  host: "LAPTOP", os: "windows", cpu: 42.5, cores: 16, mem_total: 32e9, mem_used: 20e9,
  disks: [{ name: "C:", total: 1e12, free: 1e11 }], counts: { claude: 2, codex: 1 },
  jobs: [{ kind: "codex", label: "Codex gpt-6.3-astra", cpu: 12 }],
};

describe("machine status", () => {
  test("optional signals deduplicate, strip content and reject invalid provider data", () => {
    const a = {ref:"fedc0987",state:"idle",updated:123};
    const s=cleanSnapshot({...snap,agents:{claude:[a,{...a,prompt:"private"}],codex:[a]}});
    expect(s?.agents).toEqual({claude:[a],codex:null});
    expect(cleanSnapshot(snap)?.agents).toBeUndefined();
  });
  test("more than 48 sessions keep the newest; origin is optional and hub can't be claimed by a sampler", () => {
    const ref = (n: number) => n.toString(16).padStart(8, "0");
    const claude = Array.from({ length: 60 }, (_, n) => ({ ref: ref(n), state: "idle", updated: n + 1 }));
    const kept = cleanSnapshot({ ...snap, agents: { claude, codex: [] } })!.agents!.claude!;
    expect(kept).toHaveLength(48);
    expect(kept.map((s) => s.updated).sort((a, b) => a - b)[0]).toBe(13);
    const one = (extra: object) => cleanSnapshot({ ...snap, agents: { claude: [{ ref: ref(1), state: "idle", updated: 1, ...extra }], codex: null } })!.agents!.claude;
    expect(one({ origin: "claude-desktop", hub: true })).toEqual([{ ref: ref(1), state: "idle", updated: 1, origin: "claude-desktop" }]);
    expect(one({ origin: "/home/me" })).toEqual([{ ref: ref(1), state: "idle", updated: 1 }]);
  });

  test("linkSessions counts each session once and Hub's own apart", () => {
    const s = (id: string, state: string) => ({ ref: sessionRef(id), state, updated: 1 });
    const job = (harness: string, session_native_id: string | null, raw_ref: string | null = null) => ({ harness, session_native_id, raw_ref });
    expect(linkSessions(undefined, [job("claude", "a")]).sessions).toBeNull();
    expect(linkSessions({ claude: null, codex: null }, []).sessions).toBeNull();
    const { agents, sessions } = linkSessions({
      claude: [s("mine", "working"), s("a", "working"), s("b", "waiting"), s("c", "idle"), s("d", "unknown")],
      codex: [s("rollout-x-t1.jsonl", "likely"), s("t2", "recent"), s("t3", "likely"), s("t4", "recent")],
    }, [
      job("claude", "mine"), job("codex", "t1", "C:\\Users\\me\\.codex\\sessions\\rollout-x-t1.jsonl"), job("codex", "t2"),
      job("claude", null), job("openclaw", "a"),
    ]);
    expect(sessions).toEqual({ hub: 3, hub_unmatched: 2, other_working: 2, waiting: 1, idle: 1, unknown: 2 });
    expect(agents!.claude!.map((x) => !!x.hub)).toEqual([true, false, false, false, false]);
    expect(agents!.codex!.map((x) => !!x.hub)).toEqual([true, true, false, false]);
    expect(linkSessions({ claude: [s("a", "working")], codex: null }, []).sessions).toMatchObject({ other_working: 1 });
  });

  test("view and routingSample link sessions to started Hub jobs on that node only", async () => {
    const { db, server, clock, config, base } = start();
    try {
      await token(base, db, "laptop");
      db.query("UPDATE nodes SET last_seen_at=?, token_hash='identity'").run(clock.now);
      const add = db.query(`INSERT INTO runs
        (id,requester,target_node,harness,profile,title,prompt,state,created_at,timeout_seconds,lease_until,session_native_id)
        VALUES (?,'laptop',?,?,'read','t','p',?,?,60,?,?)`);
      for (const [id, node, harness, state, native] of [
        ["r1", "laptop", "claude", "running", "c1"], ["r2", "laptop", "codex", "running", "x1"], ["r3", "laptop", "claude", "queued", null],
        ["r4", "laptop", "claude", "done", "c2"], ["r5", "elsewhere", "claude", "running", "c3"],
      ] as const) add.run(id, node, harness, state, clock.now, clock.now + 5000, native);
      db.query("INSERT INTO sessions (id,node,harness,native_id,kind,raw_ref) VALUES ('laptop:codex:x1','laptop','codex','x1','main','/h/.codex/sessions/rollout-1-x1.jsonl')").run();
      const status = new MachineStatus(db, config, () => clock.now);
      const post = (agents?: object) => status.put("laptop", cleanSnapshot({ ...snap, ...(agents && { agents }) })!, "identity");
      const s = (id: string, state: string) => ({ ref: sessionRef(id), state, updated: 1 });
      post({ claude: ["c1", "c2", "c3"].map((id) => s(id, "working")), codex: [s("rollout-1-x1.jsonl", "likely")] });
      const expected = { hub: 2, hub_unmatched: 0, other_working: 2, waiting: 0, idle: 0, unknown: 0 };
      expect(status.routingSample("laptop").sessions).toEqual(expected);
      const row = status.view().machines[0]!;
      expect(row.sessions).toEqual(expected);
      expect((row as unknown as { agents: { codex: { hub?: true }[] } }).agents.codex[0]!.hub).toBe(true);
      expect(JSON.stringify(row)).not.toContain("rollout-1");
      post({ claude: [], codex: [] });
      expect(status.routingSample("laptop").sessions).toMatchObject({ hub: 0, hub_unmatched: 2 });
      // The older samplers send no session states.
      post();
      expect(status.routingSample("laptop")).toMatchObject({ telemetry: "fresh", sessions: null });
      expect(status.view().machines[0]!.sessions).toBeNull();
      clock.now += 60_000;
      expect(status.routingSample("laptop").sessions).toBeNull();
    } finally { server.stop(true); db.close(); }
  });
  test("cleanSnapshot rejects missing and impossible measurements", () => {
    const s = cleanSnapshot({ ...snap, extra: "x", counts: { "Bad Key": 3, godot: 1.7 }, disks: [{ name: "Z:", total: 0, free: 1 }] })!;
    expect(s.counts).toEqual({});
    for (const invalid of [{}, { ...snap, mem_total: 0 }, { ...snap, cores: 0 }, { ...snap, cpu: -1 },
      { ...snap, cpu: null }, { ...snap, mem_used: 40e9 }, { ...snap, cpu: 101 }, { ...snap, counts: [] }]) {
      expect(cleanSnapshot(invalid)).toBeNull();
    }
    expect(s.disks).toEqual([]);
    expect("extra" in s).toBe(false);
    expect(cleanSnapshot([1])).toBeNull();
  });

  test("post then read; stale machines go offline; auth required", async () => {
    const { db, server, clock, base } = start();
    const tok = await token(base, db, "laptop");
    const auth = { authorization: `Bearer ${tok}` };
    expect((await fetch(`${base}/v1/machine-status`)).status).toBe(401);
    const post = await fetch(`${base}/v1/machine-status`, { method: "POST", headers: auth, body: JSON.stringify(snap) });
    expect(post.status).toBe(204);
    const view = (await (await fetch(`${base}/v1/machine-status`, { headers: auth })).json()) as { machines: Array<Record<string, unknown>> };
    expect(view.machines).toHaveLength(1);
    expect(view.machines[0]).toMatchObject({ node: "laptop", online: false, heartbeat: "never", telemetry: "fresh", cpu: 42.5, counts: { claude: 2, codex: 1 } });
    db.query("UPDATE nodes SET last_seen_at=?").run(clock.now);
    clock.now += 4_000;
    expect((await fetch(`${base}/v1/machine-status`, { method: "POST", headers: auth, body: "{}" })).status).toBe(400);
    clock.now += 1_000;
    const later = (await (await fetch(`${base}/v1/machine-status`, { headers: auth })).json()) as { machines: Array<{ online: boolean }> };
    expect(later.machines[0]!.online).toBe(false);
    expect(later.machines[0]).toMatchObject({heartbeat: "online", telemetry: "stale"});
    expect(later.machines[0]).not.toHaveProperty("cpu");
    expect((await fetch(`${base}/v1/machine-status`, { method: "POST", headers: auth, body: "x".repeat(40_000) })).status).toBe(413);
    expect((await fetch(`${base}/v1/machine-status`, { method: "POST", headers: auth, body: "nope" })).status).toBe(400);
    server.stop(true);
  });

  test("status view key reads but cannot post", async () => {
    const { server, base } = start();
    const key = { authorization: "Bearer view-key" };
    expect((await fetch(`${base}/v1/machine-status`, { headers: key })).status).toBe(200);
    expect((await fetch(`${base}/v1/machine-status`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/v1/machine-status`, { method: "POST", headers: key, body: "{}" })).status).toBe(401);
    server.stop(true);
  });

  test("stream sends a status event; /status serves the page", async () => {
    const { db, server, base } = start();
    const tok = await token(base, db, "laptop");
    const ac = new AbortController();
    const res = await fetch(`${base}/v1/machine-status/stream`, { headers: { authorization: `Bearer ${tok}` }, signal: ac.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const { value } = await res.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toStartWith("event: status\ndata: {");
    ac.abort();
    const page = await fetch(`${base}/status`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<title>Hub · Fleet status</title>");
    expect(html).not.toContain("Send the next job");
    expect(html).not.toContain("sample()");
    server.stop(true);
  });

  test("restart preserves roster, drops readings, keeps jobs and excludes stale or resolved waits", async () => {
    const { db, server, clock, config, base } = start();
    try {
      await token(base, db, "laptop");
      config.nodes["guest"] = {os: "linux", physical_host: "laptop", harnesses: {}};
      db.query("UPDATE nodes SET last_seen_at=?, token_hash='identity'").run(clock.now);
      const add = db.query(`INSERT INTO runs
        (id,requester,target_node,harness,profile,title,prompt,state,created_at,timeout_seconds,lease_until,approval_json)
        VALUES (?, 'laptop','laptop','codex','read','hidden','private','running',?,60,?,?)`);
      for (const id of ["pending","expired","decided","stale"]) {
        add.run(id, clock.now, clock.now + (id === "stale" ? -1 : 5000),
          JSON.stringify({decision: id === "decided" ? "allow" : null, expires_at: clock.now + (id === "expired" ? -1 : 4000)}));
      }
      const first = new MachineStatus(db, config, () => clock.now);
      first.put("laptop", snap, "identity");
      expect(first.view().machines[1]).toMatchObject({online:true, telemetry:"fresh"});
      const next = new MachineStatus(db, config, () => clock.now);
      const view = next.view();
      expect(view.machines[0]).toMatchObject({node:"guest", physical_host:"laptop", heartbeat:"unregistered"});
      expect(view.machines[1]).toMatchObject({node:"laptop", telemetry:"missing", heartbeat:"online", runs:{running:3,stale:1,approvals:1}});
      expect(view.machines[1]!.work.filter(w=>w.approval).map(w=>w.id)).toEqual(["pending"]);
      expect(view.machines[1]!.work.find(w=>w.id==="stale")?.state).toBe("stale");
      expect(JSON.stringify(view)).not.toContain("private");
      db.query("UPDATE nodes SET revoked_at=?").run(clock.now);
      expect(first.view().machines[1]).toMatchObject({heartbeat:"revoked", telemetry:"missing"});
      expect(first.view().machines[1]).not.toHaveProperty("jobs");
    } finally { server.stop(true); db.close(); }
  });

  test("writer credentials alone cannot read fleet, and viewer cannot write", async () => {
    const {db, server, base, config} = start();
    try {
      const headers = {authorization: "Bearer " + await token(base, db, "laptop")};
      config.auth.status_read_nodes = [];
      for (const tail of ["", "/stream"]) {
        expect((await fetch(base+"/v1/machine-status"+tail, {headers})).status).toBe(403);
      }
      db.query("UPDATE nodes SET scopes='search'").run();
      expect((await fetch(base+"/v1/machine-status", {headers, method:"POST",body:JSON.stringify(snap)})).status).toBe(403);
    } finally { server.stop(true); db.close(); }
  });

  test("revoking a reader ends an established stream", async () => {
    const {db, server, base} = start();
    try {
      const headers = {authorization: "Bearer " + await token(base, db, "laptop")};
      const response = await fetch(base + "/v1/machine-status/stream", {headers, signal:AbortSignal.timeout(4000)});
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      db.query("UPDATE nodes SET revoked_at=1").run();
      expect((await reader.read()).done).toBe(true);
    } finally { server.stop(true); db.close(); }
  });
});
