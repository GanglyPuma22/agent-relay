/** Opt-in live test: uses the signed-in agy account; never run by `bun test`. */
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hubConfigSchema } from "../src/config/schema.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { createServer } from "../src/server/http.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { Spool } from "../src/agent/exec/spool.ts";
import { supervise, apiReporter } from "../src/agent/exec/supervisor.ts";
import type { ClaimResponse, RunDetail } from "../src/shared/api.ts";

if (process.platform !== "win32") throw new Error("This smoke test requires Windows and an authenticated agy CLI");
const root = mkdtempSync(join(tmpdir(), "hub-antigravity-smoke-"));
console.log("Smoke receipts:", root);
// Supply an exact model slug from `agy models` as the first argument.
const model = process.argv[2] ?? "gemini-4-argon-high";
const config = hubConfigSchema.parse({
  version: 1,
  services: { hub: { url: "http://127.0.0.1", listen: "127.0.0.1:0" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: { laptop: { os: "windows", harnesses: { antigravity: {} } } },
  targets: { "laptop:antigravity": { default_model: model, timeout_minutes: 2 } },
  rules: { dispatch_matrix: { laptop: ["laptop:antigravity"] }, max_runs_per_hour: 20 },
});
const db = openDb(join(root, "hub.sqlite"));
migrate(db, MIGRATIONS);
const server = createServer({ db, config, configVersion: "agy-test", distDir: join(root, "dist"), port: 0 });
const base = `http://127.0.0.1:${server.port}`;
const results: RunDetail[] = [];
let token: string;
async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data as T;
}
async function execute(run: RunDetail): Promise<RunDetail> {
  const claim = await api<ClaimResponse>("/v1/jobs/claim");
  if (claim.job?.id !== run.id) throw new Error("claim mismatch");
  const spool = new Spool(join(root, "data"), run.id);
  spool.writeAtomic("spec.json", JSON.stringify({ job: claim.job, claimed_at: Date.now() }));
  const exit = await supervise({
    dataDir: join(root, "data"),
    id: run.id,
    reporter: apiReporter(base, token),
    workRoot: join(root, "jobs"),
  });
  const saved = await api<RunDetail>(`/v1/runs/${run.id}`);
  results.push(saved);
  console.log(run.id, saved.state, saved.session_native_id);
  if (exit?.state !== "succeeded" || saved.state !== "succeeded") throw new Error(JSON.stringify(exit));
  return saved;
}
try {
  const { code } = createEnrollCode(db, "laptop", ["dispatch", "claim", "search"], 10);
  const enrolled = await fetch(base + "/v1/enroll", {
    method: "POST",
    body: JSON.stringify({ code, os: "windows", hostname: "test-laptop" }),
  });
  if (!enrolled.ok) throw new Error("test enrollment failed");
  token = ((await enrolled.json()) as { token: string }).token;
  await execute(await api<RunDetail>("/v1/runs", { to: "laptop:antigravity", prompt: "check only", check: true, tags: ["test"] }));
  const first = await execute(
    await api<RunDetail>("/v1/runs", {
      to: "laptop:antigravity",
      prompt: "Create receipt.txt containing exactly HUB_HTTP_OK. Remember the phrase amber lake. Do not run commands.",
      tags: ["test"],
    }),
  );
  if (!first.cwd || readFileSync(join(first.cwd, "receipt.txt"), "utf8").trim() !== "HUB_HTTP_OK") throw new Error("missing output");
  const reply = await execute(
    await api<RunDetail>(`/v1/runs/${first.id}/reply`, { prompt: "What phrase did I ask you to remember? Do not use tools." }),
  );
  if (!reply.final_text?.includes("amber lake") || reply.session_native_id !== first.session_native_id || reply.session_id !== null) {
    throw new Error("reply/session failure");
  }
  console.log("HTTP_DISPATCH_SMOKE_PASSED");
} finally {
  writeFileSync(join(root, "results.json"), JSON.stringify(results, null, 2));
  server.stop(true);
  db.close();
}
