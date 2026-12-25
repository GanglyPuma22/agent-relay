/** Run against the compiled binary for this host, in an isolated temporary data directory. */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEnrollCode } from "../src/server/admin.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { QUERY_LOG_FILENAME, type QueryDetail, type QueryListing } from "../src/server/query-log.ts";

const binary = process.argv[2];
if (!binary) throw new Error("usage: bun scripts/check-query-log-build.ts <path-to-compiled-hub>");
const dir = mkdtempSync(join(tmpdir(), "hub-compiled-evaluation-"));
const config = join(dir, "hub.yaml");
const host = "127.0.0.1";
writeFileSync(config, JSON.stringify({
  version: 1,
  services: { hub: { url: `http://${host}:7440`, listen: `${host}:0` } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: { fixture: { os: process.platform === "win32" ? "windows" : "linux" } },
  query_log: { enabled: true, callers: { fixture: { capture_payload: true } } },
}));
const db = openDb(join(dir, "hub.sqlite"));
migrate(db, MIGRATIONS);
const { code } = createEnrollCode(db, "fixture", ["search"], 10);
db.close();
const proc = Bun.spawn([resolve(binary), "server", "--config", config, "--data", dir], { cwd: dir, stdout: "pipe", stderr: "pipe", windowsHide: true });
const errors = new Response(proc.stderr).text();
const startup = Promise.withResolvers<string>();
const timeout = setTimeout(() => startup.reject(new Error("compiled server startup timed out")), 10_000);
const reading = (async () => {
  const decoder = new TextDecoder();
  let output = "";
  for await (const bytes of proc.stdout) {
    output = (output + decoder.decode(bytes, { stream: true })).slice(-2048);
    const found = /listening on (http:\/\/127\.0\.0\.1:\d+) /.exec(output);
    if (found) startup.resolve(found[1]!);
  }
  startup.reject(new Error("compiled server stopped before startup"));
})();
try {
  const base = await startup.promise;
  clearTimeout(timeout);
  const request = (path: string, init?: RequestInit) => fetch(base + path, { ...init, signal: AbortSignal.timeout(3000) });
  const enrolled = await request("/v1/enroll", { method: "POST", body: JSON.stringify({ code, os: process.platform === "win32" ? "windows" : "linux" }) });
  if (!enrolled.ok) throw new Error(`isolated enrollment failed (${enrolled.status})`);
  const { token } = await enrolled.json() as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  const q = "compiled synthetic evaluation";
  const searched = await request("/v1/search", { method: "POST", headers, body: JSON.stringify({ q }) });
  if (!searched.ok) throw new Error(`isolated search failed (${searched.status})`);
  // Storage is asynchronous. Give the local worker one bounded write window.
  await Bun.sleep(750);
  const listingResponse = await request("/v1/query-results", { headers });
  if (!listingResponse.ok) throw new Error(`compiled history unavailable (${listingResponse.status})`);
  const listing = await listingResponse.json() as QueryListing;
  if (listing.count !== 1 || listing.records.length !== 1) throw new Error("compiled worker did not store the result");
  const detailResponse = await request(`/v1/query-results/${listing.records[0]!.id}`, { headers });
  const detail = await detailResponse.json() as QueryDetail;
  if (!detailResponse.ok || (detail.request as { q?: string })?.q !== q || (detail.response as { results?: unknown[] })?.results?.length !== 0) {
    throw new Error("compiled worker returned unexpected detail");
  }
  proc.kill("SIGTERM");
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([proc.exited, new Promise<never>((_, reject) => {
      shutdownTimer = setTimeout(() => reject(new Error("compiled server shutdown timed out")), 6000);
    })]);
  } finally { clearTimeout(shutdownTimer); }
  const persisted = new Database(join(dir, QUERY_LOG_FILENAME), { readonly: true });
  try {
    const row = persisted.query("SELECT COUNT(*) AS n FROM query_results").get() as { n: number };
    if (row.n !== 1) throw new Error("compiled result did not persist after shutdown");
  } finally { persisted.close(); }
  console.log("Compiled private evaluation worker stored, returned and persisted the isolated result.");
} finally {
  clearTimeout(timeout);
  if (proc.exitCode === null) proc.kill("SIGKILL");
  await proc.exited;
  await reading;
  const stderr = await errors;
  if (stderr) console.error(stderr);
  rmSync(dir, { recursive: true, force: true });
}
