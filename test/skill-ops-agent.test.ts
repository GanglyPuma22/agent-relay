import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSkillOperation, loadSkillWorkerConfig, serveSkillOperation } from "../src/agent/skill-ops.ts";
import { runJobLoop } from "../src/agent/jobs.ts";
import type { RunReporter } from "../src/agent/exec/supervisor.ts";
import type { SkillOperationSpec } from "../src/shared/skill-ops.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(real = false) {
  const dir = mkdtempSync(join(tmpdir(), "hub-skill-agent-")); dirs.push(dir);
  const root = join(dir, "skills"); mkdirSync(root);
  const worker = join(dir, "worker.py");
  if (real) copyFileSync(realWorker, worker);
  else writeFileSync(worker, 'import json,sys\nr=json.load(sys.stdin)\nprint(json.dumps({"ok":True,"result":{"action":r["action"],"root":r["root"]}}))\n');
  const config = loadSkillWorkerConfig({ HUB_SKILLS_WORKER: worker, HUB_SKILLS_ROOTS: JSON.stringify({ "atticpc:codex": root }) })!;
  const spec = (over: Partial<SkillOperationSpec> = {}): SkillOperationSpec => ({
    id: "skillabc123", node: "atticpc", target: "atticpc:codex", requester: "owner", action: "inventory",
    worker_digest: createHash("sha256").update(readFileSync(worker)).digest("hex"), request: { root }, ...over,
  });
  return { dir, root, worker, config, spec, deps: { dataDir: dir, config } };
}
const realWorker = process.env.HUB_TEST_SKILLS_WORKER ?? "";

describe("deterministic skill worker agent", () => {
  test("disabled without explicit complete local configuration", () => {
    expect(loadSkillWorkerConfig({})).toBeUndefined();
    expect(() => loadSkillWorkerConfig({ HUB_SKILLS_ROOTS: "{}" })).toThrow();
    expect(() => loadSkillWorkerConfig({ HUB_SKILLS_WORKER: "relative.py", HUB_SKILLS_ROOTS: "{}" })).toThrow();
  });

  (existsSync(realWorker) ? test : test.skip)("real worker inventory and content inspection use only configured temp roots", async () => {
    const f = fixture(true);
    mkdirSync(join(f.root, "sample")); writeFileSync(join(f.root, "sample", "SKILL.md"), "# Sample\n");
    const inventory = await executeSkillOperation(f.deps, f.spec());
    expect(inventory.ok).toBe(true);
    expect((inventory.result as any).skills[0].name).toBe("sample");
    const inspect = await executeSkillOperation(f.deps, f.spec({ id: "sinspect", action: "inspect", request: { root: f.root, names: ["sample"], content: true } }));
    expect(inspect.ok).toBe(true);
    expect((inspect.result as any).skills[0].bundle.files[0].data).toBe(Buffer.from("# Sample\n").toString("base64"));
  });

  test("rejects root injection, unknown action/fields, digest mismatch, target mismatch and traversal", async () => {
    const f = fixture();
    const cases: Partial<SkillOperationSpec>[] = [
      { request: { root: "/tmp" } }, { action: "recover" as never },
      { request: { root: f.root, command: "touch /tmp/pwn" } },
      { worker_digest: "0".repeat(64) }, { target: "other:codex" },
      { id: "../../escape" },
      { action: "inspect", request: { root: f.root, names: ["../escape"] } },
      { action: "apply", request: { root: f.root, plan: { target: "other:codex" } } },
      { action: "apply", request: { root: f.root, plan: { target: "atticpc:codex", worker_digest: "0".repeat(64) } } },
      { action: "rollback", request: { root: f.root, receipt: { target: "other:codex" } } },
      { node: "other" },
      { request: { root: f.root, protocol: "evil" } },
      { request: { root: f.root, action: "rollback" } },
    ];
    for (let i = 0; i < cases.length; i++) {
      const result = await executeSkillOperation(f.deps, f.spec({ id: `skillbad${i}`, ...cases[i] }));
      expect(result.ok).toBe(false);
    }
  });

  test("refuses symlink worker/root components, including changes after configuration", async () => {
    const f = fixture();
    const linked = join(f.dir, "link"); symlinkSync(f.root, linked);
    expect(() => loadSkillWorkerConfig({ HUB_SKILLS_WORKER: f.worker, HUB_SKILLS_ROOTS: JSON.stringify({ "atticpc:codex": linked }) })).toThrow();
    const workerLink = join(f.dir, "worker-link.py"); symlinkSync(f.worker, workerLink);
    expect(() => loadSkillWorkerConfig({ HUB_SKILLS_WORKER: workerLink, HUB_SKILLS_ROOTS: JSON.stringify({ "atticpc:codex": f.root }) })).toThrow();
    rmSync(f.root, { recursive: true }); symlinkSync(tmpdir(), f.root);
    expect((await executeSkillOperation(f.deps, f.spec())).ok).toBe(false);
  });

  test("terminal result is replayed unchanged, but changed payload for same id is rejected", async () => {
    const f = fixture(); let calls = 0;
    const deps = { ...f.deps, runWorker: async () => { calls++; return { ok: true, result: { receipt: "immutable" } }; } };
    const first = await executeSkillOperation(deps, f.spec());
    expect(await executeSkillOperation(deps, f.spec())).toEqual(first);
    expect((await executeSkillOperation(deps, f.spec({ request: {} }))).ok).toBe(false);
    expect(calls).toBe(1);
  });

  test("safe dotted ids and reordered object keys replay even when local worker disappears", async () => {
    const f = fixture(); let calls = 0;
    const deps = { ...f.deps, runWorker: async () => { calls++; return { ok: true, result: "saved" }; } };
    const first = f.spec({ id: "skill.op.123", request: { root: f.root, action: "inventory" } });
    expect((await executeSkillOperation(deps, first)).ok).toBe(true);
    unlinkSync(f.worker);
    expect(await executeSkillOperation(deps, { ...first, request: { action: "inventory", root: f.root } })).toEqual({ ok: true, result: "saved" });
    expect(calls).toBe(1);
  });

  test("concurrent offers execute once and a crash fence never reruns", async () => {
    const f = fixture(); let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const deps = { ...f.deps, runWorker: async () => { calls++; await gate; return { ok: true }; } };
    const first = executeSkillOperation(deps, f.spec());
    expect((await executeSkillOperation(deps, f.spec())).indeterminate).toBe(true);
    expect(calls).toBe(1); release(); await first;
    // Simulate a process that started but never committed its terminal response.
    unlinkSync(join(f.dir, "skill-ops", f.spec().id, "result.json"));
    expect((await executeSkillOperation(deps, f.spec())).indeterminate).toBe(true);
    expect(calls).toBe(1);
  });

  test("reserved lock ids are rejected without blocking later mutations", async () => {
    for (const id of ["worker.lock", "Worker.Lock", "WORKER.LOCK", "worker.lock.", "worker.lock..."]) {
      const f = fixture();
      const deps = { ...f.deps, runWorker: async () => ({ ok: true }) };
      expect((await executeSkillOperation(deps, f.spec({ id }))).ok).toBe(false);
      expect(existsSync(join(f.dir, "skill-ops", id))).toBe(false);
      expect((await executeSkillOperation(deps, f.spec({ id: "skillapply", action: "apply", request: { plan: { target: "atticpc:codex", worker_digest: f.spec().worker_digest } } }))).ok).toBe(true);
    }
  });

  test("stale mutation lock permits inventory/history reconciliation but blocks mutation", async () => {
    const f = fixture(); let calls = 0;
    mkdirSync(join(f.dir, "skill-ops")); writeFileSync(join(f.dir, "skill-ops", "worker.lock"), "stale");
    const deps = { ...f.deps, runWorker: async () => { calls++; return { ok: true }; } };
    expect((await executeSkillOperation(deps, f.spec())).ok).toBe(true);
    expect((await executeSkillOperation(deps, f.spec({ id: "skillhistory", action: "history" }))).ok).toBe(true);
    const apply = f.spec({ id: "skillapply", action: "apply", request: { root: f.root, plan: { target: "atticpc:codex", worker_digest: f.spec().worker_digest } } });
    expect((await executeSkillOperation(deps, apply)).indeterminate).toBe(true);
    expect(calls).toBe(2);
  });

  test("separate agent processes fence duplicate operation ids", async () => {
    const f = fixture(); const counter = join(f.dir, "counter");
    writeFileSync(f.worker, `import json,sys,time\njson.load(sys.stdin)\nwith open(${JSON.stringify(counter)},'a') as f:f.write('run\\n')\ntime.sleep(0.15)\nprint(json.dumps({'ok':True,'result':'once'}))\n`);
    const code = `import { executeSkillOperation } from ${JSON.stringify(new URL("../src/agent/skill-ops.ts", import.meta.url).pathname)}; console.log(JSON.stringify(await executeSkillOperation(JSON.parse(process.argv[1]),JSON.parse(process.argv[2]))));`;
    const launch = () => Bun.spawn([process.execPath, "--eval", code, JSON.stringify(f.deps), JSON.stringify(f.spec())], { stdout: "pipe", stderr: "pipe" });
    const first = launch(); const second = launch();
    const replies = await Promise.all([new Response(first.stdout).text(), new Response(second.stdout).text()]);
    expect(await first.exited).toBe(0); expect(await second.exited).toBe(0);
    expect(replies.map(r => JSON.parse(r)).some(r => r.ok)).toBe(true);
    expect(readFileSync(counter, "utf8")).toBe("run\n");
  });

  test("invalid and oversize subprocess output is indeterminate and never replayed", async () => {
    for (const body of ["print('not json')\n", "import sys\nsys.stdout.write('x'*(33*1024*1024))\n"]) {
      const f = fixture(); writeFileSync(f.worker, body);
      const first = await executeSkillOperation(f.deps, f.spec());
      expect(first.indeterminate).toBe(true);
      expect(await executeSkillOperation(f.deps, f.spec())).toEqual(first);
    }
  });

  test("lost finish response retains durable result for lease re-offer without a worker replay", async () => {
    const f = fixture(); let calls = 0; let requests = 0;
    const server = Bun.serve({ port: 0, async fetch(req) {
      requests++; expect(new URL(req.url).pathname).toBe("/v1/skill-ops/skillabc123/finish");
      expect((await req.json() as any).result).toEqual({ receipt: "saved" });
      return requests === 1 ? new Response("lost", { status: 503 }) : Response.json({ ok: true });
    } });
    const deps = { ...f.deps, serverUrl: `http://127.0.0.1:${server.port}`, token: "test", log: () => {},
      runWorker: async () => { calls++; return { ok: true, result: { receipt: "saved" } }; } };
    try { await serveSkillOperation(deps, f.spec()); await serveSkillOperation(deps, f.spec()); }
    finally { server.stop(true); }
    expect(calls).toBe(1); expect(requests).toBe(2);
  });

  test("job loop opts in with local config and serves skill operation without launching a model", async () => {
    const f = fixture(); const abort = new AbortController(); const claims: string[] = [];
    writeFileSync(join(f.dir, "config-cache.json"), "{}");
    const server = Bun.serve({ port: 0, fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.includes("/claim")) { claims.push(url.search); return Response.json({ job: null, skill_operation: f.spec() }); }
      abort.abort(); return Response.json({ ok: true });
    } });
    try {
      await runJobLoop({ dataDir: f.dir, signal: abort.signal, serverUrl: `http://127.0.0.1:${server.port}`, token: "test",
        reporter: {} as RunReporter, log: () => {}, now: () => 0, launch: () => { throw new Error("model launch forbidden"); }, skillConfig: f.config });
      expect(claims[0]).toContain("skills=1");
    } finally { abort.abort(); server.stop(true); }
  });
});
