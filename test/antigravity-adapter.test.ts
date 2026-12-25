import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { antigravityAdapter as adapter } from "../src/agent/sources/antigravity.ts";
import { harnessHomesFromConfig, ingestTick, postIngestBatch } from "../src/agent/ingest.ts";
import { readRawTranscript } from "../src/agent/rawfetch.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { createServer } from "../src/server/http.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { enqueueNewEvents } from "../src/server/embed/queue.ts";
import type { HubConfig } from "../src/config/schema.ts";

const id = "11111111-1111-1111-1111-111111111111";
const id2 = "22222222-2222-2222-2222-222222222222";
const step = (n: number, content: string, extra = {}) => ({ step_index: n, type: n === 0 ? "USER_INPUT" : "PLANNER_RESPONSE", source: n === 0 ? "USER_EXPLICIT" : "MODEL", status: "DONE", created_at: "2026-10-23T09:00:00Z", content, ...extra });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hub-agy-ingest-"));
  const home = join(root, "gemini"), data = join(root, "data");
  mkdirSync(data);
  const path = join(home, "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  const write = (rows: unknown[]) => writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\r\n") + "\r\n");
  const cfg = { config_version: "v1", services: {}, node: { harnesses: { antigravity: { home } } }, ingest: {}, redact: {} };
  writeFileSync(join(data, "config-cache.json"), JSON.stringify(cfg));
  return { home, data, path, write, cfg };
}

describe("Antigravity conversation ingestion", () => {
  test("discovers normal CLI, desktop and private Hub homes; ignores duplicate full/chunk exports", async () => {
    const f = fixture(); f.write([step(0, "hello")]);
    for (const root of [join(f.home, "antigravity"), join(f.data, "runs", "rfirst", "antigravity-home", ".gemini", "antigravity-cli")]) {
      const logs = join(root, "brain", id2, ".system_generated", "logs"); mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), JSON.stringify(step(0, "another")) + "\n");
      writeFileSync(join(logs, "transcript_full.jsonl"), "private reasoning");
    }
    const units = await adapter.discover(f.home, { dataDir: f.data });
    expect(units).toHaveLength(3);
    expect(units.filter((u) => u.kind === "hub_run")).toHaveLength(1);
    expect(units.every((u) => u.path?.endsWith("transcript.jsonl"))).toBe(true);
    expect(harnessHomesFromConfig({ ...f.cfg, node: { harnesses: { antigravity: { bin: "agy" } } } }).antigravity).toEndWith(".gemini");
  });

  test("bounded CRLF reads, stable step IDs, private field exclusion, completed prose only", async () => {
    const f = fixture();
    f.write([step(0, "<USER_REQUEST>alpha question</USER_REQUEST><ADDITIONAL_METADATA>private metadata</ADDITIONAL_METADATA>"), step(1, "beta answer", { thinking: "private reasoning", tool_calls: [{ args: "secret" }] }), step(2, "secret tool output", { type: "GENERIC" }), step(3, "unfinished", { status: "RUNNING" })]);
    const unit = (await adapter.discover(f.home))[0]!;
    const first = await adapter.read(unit, undefined, { maxChars: 1 });
    expect(first.events.map((e) => e.text)).toEqual(["alpha question"]);
    const second = await adapter.read(unit, first.nextCursor, { maxChars: 10000 });
    expect(second.events.map((e) => [e.seq, e.text])).toEqual([[1, "beta answer"]]);
    expect(JSON.stringify(second)).not.toContain("private reasoning");
    expect((await adapter.read(unit, second.nextCursor, { maxChars: 10000 })).events).toHaveLength(0);
    f.write([step(0, "alpha question"), step(1, "beta answer"), step(2, "secret tool output", { type: "GENERIC" }), step(3, "finished!")]);
    utimesSync(f.path, new Date(), new Date(Date.now() + 1000));
    const rewritten = await adapter.read(unit, second.nextCursor, { maxChars: 10000 });
    expect(rewritten.events.map((e) => e.seq)).toEqual([0, 1, 3]);
  });

  test("partial and malformed rows are retried instead of acknowledged past", async () => {
    const f = fixture(); f.write([step(0, "first question")]);
    appendFileSync(f.path, '{"step_index":1');
    const unit = (await adapter.discover(f.home))[0]!;
    const first = await adapter.read(unit, undefined, { maxChars: 10000 });
    appendFileSync(f.path, "broken\n");
    const broken = await adapter.read(unit, first.nextCursor, { maxChars: 10000 });
    expect(broken.degraded).toBeDefined();
    f.write([step(0, "first question"), step(1, "repaired answer")]);
    const fixed = await adapter.read(unit, broken.nextCursor, { maxChars: 10000 });
    expect(fixed.degraded).toBeUndefined(); expect(fixed.events).toHaveLength(2);
  });

  test("failed POST leaves cursors untouched; raw fetch exports only redacted dialogue", async () => {
    const f = fixture(); f.write([step(0, "user transcript marker"), step(1, "assistant answer", { thinking: "do not ship", tool_calls: [{ args: "private" }] })]);
    await ingestTick(f.data, "http://unused", "token", Date.now, () => {}, async () => { throw new Error("offline"); });
    const batches: { discovery?: unknown; events: unknown[] }[] = [];
    await ingestTick(f.data, "http://unused", "token", Date.now, () => {}, async (_s, _t, b) => { batches.push(b); return { accepted: b.events.length, duplicates: 0, rejected: 0 }; });
    expect(batches.filter(b => !b.discovery)).toHaveLength(1);
    expect(batches.filter(b => b.discovery)).toHaveLength(1);
    expect(batches.find(b => b.discovery)!.events).toHaveLength(0);
    const spec = { harness: "antigravity", native_id: id, raw_ref: f.path } as Parameters<typeof readRawTranscript>[0];
    const raw = readRawTranscript(spec, f.cfg, f.data);
    expect(raw.content).toContain("assistant answer"); expect(raw.content).not.toContain("do not ship"); expect(raw.content).not.toContain("private");
    expect(readRawTranscript({ ...spec, raw_ref: join(dirname(f.path), "transcript_full.jsonl") }, f.cfg, f.data).error).toContain("refused");
  });

  test("real HTTP ingestion creates searchable events and embedding work, duplicate backfill is idempotent", async () => {
    const f = fixture(); f.write([step(0, "Where is the Antigravity transcript nebula marker?"), step(1, "The nebula marker is preserved in this assistant transcript.")]);
    const db = openDb(join(f.data, "test.sqlite")); migrate(db, MIGRATIONS);
    const cfg: HubConfig = { version: 1, services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } }, auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 }, nodes: { laptop: { os: "windows", harnesses: { antigravity: {} } } } };
    const server = createServer({ db, config: cfg, configVersion: "v1", distDir: f.data, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const { code } = createEnrollCode(db, "laptop", ["ingest"], 10);
      const res = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "windows", hostname: "test", agent_version: "0.0.0" }) });
      const { token } = await res.json() as { token: string };
      await ingestTick(f.data, base, token, Date.now, () => {}, postIngestBatch);
      expect(db.query("SELECT count(*) AS n FROM events").get()).toEqual({ n: 2 });
      // A new cursor replays history, exactly like first enrollment or a requested backfill.
      writeFileSync(join(f.data, "cursors.json"), "{}");
      await ingestTick(f.data, base, token, Date.now, () => {}, postIngestBatch);
      expect(db.query("SELECT count(*) AS n FROM events").get()).toEqual({ n: 2 });
      expect(enqueueNewEvents(db)).toBe(2);
      expect(db.query("SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH 'nebula'").get()).toEqual({ n: 2 });
      expect(db.query("SELECT harness, native_id FROM sessions").get()).toEqual({ harness: "antigravity", native_id: id });
    } finally { server.stop(true); db.close(); }
  });
});
