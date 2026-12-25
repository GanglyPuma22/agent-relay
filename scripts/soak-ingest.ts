#!/usr/bin/env bun
/**
 * Leak check for the agent's ingest loop: runs the real loop against this
 * node's session stores with the hub stubbed out, and writes the process's
 * memory to <data-dir>/soak.log once a minute. Nothing is sent anywhere and
 * the node's own cursors.json is not touched; give it a scratch --data-dir.
 *
 *   bun scripts/soak-ingest.ts --data-dir <scratch> [--claude <home>] [--codex <home>]
 *       [--cursors <cursors.json to start from>] [--minutes 30] [--interval-ms 5000]
 *
 * Start from a copy of the node's cursors.json, or the first ticks read the
 * whole backfill window. To test a Windows build, compile this file with
 * `bun build --compile --target=bun-windows-x64`.
 *
 * Which number to read: on Windows commit_mb is the process's private commit,
 * the figure that grew with an older Bun. On Linux it is an allocator counter that only
 * goes up while the process stays flat; read rss_mb there.
 */
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { memoryUsage } from "bun:jsc";
import { runIngestLoop, type PostIngestFn } from "../src/agent/ingest.ts";

const { values } = parseArgs({
  options: {
    "data-dir": { type: "string" },
    claude: { type: "string" },
    codex: { type: "string" },
    cursors: { type: "string" },
    minutes: { type: "string", default: "30" },
    "interval-ms": { type: "string", default: "5000" },
  },
  strict: true,
});
const dataDir = values["data-dir"];
if (!dataDir || (!values.claude && !values.codex)) {
  console.error("usage: soak-ingest --data-dir <scratch> [--claude <home>] [--codex <home>] [--cursors <file>] [--minutes 30] [--interval-ms 5000]");
  process.exit(2);
}

mkdirSync(dataDir, { recursive: true });
if (values.cursors) copyFileSync(values.cursors, join(dataDir, "cursors.json"));
const harnesses: Record<string, { home: string }> = {};
if (values.claude) harnesses.claude = { home: values.claude };
if (values.codex) harnesses.codex = { home: values.codex };
writeFileSync(
  join(dataDir, "config-cache.json"),
  JSON.stringify({ config_version: "soak", services: {}, node: { harnesses }, ingest: {}, redact: {} }, null, 2),
);

let posts = 0;
let events = 0;
const post: PostIngestFn = async (_url, _token, body) => {
  posts++;
  events += body.events.length;
  return { accepted: body.events.length, duplicates: 0 };
};

const logPath = join(dataDir, "soak.log");
const mb = (n: number) => Math.round(n / (1024 * 1024));
function sample(): void {
  const m = memoryUsage();
  const line = `${new Date().toISOString()} bun=${Bun.version} rss_mb=${mb(m.current)} commit_mb=${mb(m.currentCommit)} heap_mb=${mb(process.memoryUsage().heapUsed)} posts=${posts} events=${events}`;
  appendFileSync(logPath, line + "\n");
  console.log(line);
}

const stop = new AbortController();
sample();
const sampler = setInterval(sample, 60_000);
setTimeout(() => stop.abort(), Number(values.minutes) * 60_000);
await runIngestLoop({
  signal: stop.signal,
  serverUrl: "http://hub.invalid",
  token: "soak",
  dataDir,
  intervalMs: Number(values["interval-ms"]),
  log: (level, msg) => {
    if (level === "error") appendFileSync(logPath, `${new Date().toISOString()} error ${msg}\n`);
  },
  post,
});
clearInterval(sampler);
sample();
