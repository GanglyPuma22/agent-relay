import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import { run as searchCliRun } from "../src/cli/search.ts";
import { resumeHint, run as showCliRun } from "../src/cli/show.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";
import { writeNodeFile } from "../src/shared/nodefile.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "hub-cli-search-show-server-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir, port: 0 });
  return { server, db, baseUrl: `http://127.0.0.1:${server.port}` };
}

async function enrollAndIngest(): Promise<{ baseUrl: string; server: ReturnType<typeof createServer> }> {
  const { db, baseUrl, server } = startServer();
  const { code } = createEnrollCode(db, "atticpc", ["ingest", "search"] as never, 10);
  const enrollRes = await fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
  });
  const { token } = (await enrollRes.json()) as { token: string };

  const batch: IngestBatchRequest = {
    harness: "claude",
    sessions: [
      {
        native_id: "s1",
        kind: "main",
        cwd: "/home/demo/project",
        started_at: 1000,
        last_event_at: 5000,
        title: "Fix the widget loader",
      },
    ],
    events: [
      { session_native_id: "s1", seq: 1, ts: 1000, role: "user", text: "please fix the widget loader bug", orig_len: 33, raw_pos: 1 },
      { session_native_id: "s1", seq: 2, ts: 2000, role: "assistant", text: "sure, looking at the widget loader now", orig_len: 39, raw_pos: 2 },
      { session_native_id: "s1", seq: 3, ts: 3000, role: "tool_call", text: '{"cmd":"grep widget"}', orig_len: 22, raw_pos: 3 },
      { session_native_id: "s1", seq: 4, ts: 4000, role: "tool_result", text: "found it in loader.ts", orig_len: 22, raw_pos: 4 },
      { session_native_id: "s1", seq: 5, ts: 5000, role: "assistant", text: "fixed the widget loader bug", orig_len: 28, raw_pos: 5 },
    ],
    source_health: { state: "ok" },
  };
  const ingestRes = await fetch(`${baseUrl}/v1/ingest`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(batch),
  });
  expect(ingestRes.status).toBe(200);

  const configDir = mkdtempSync(join(tmpdir(), "hub-cli-search-show-config-"));
  process.env.HUB_CONFIG_DIR = configDir;
  writeNodeFile({ server_url: baseUrl, node: "atticpc", token });

  return { baseUrl, server };
}

/**
 * The in-process server's own access-log line (`POST /v1/search 200 ...`)
 * is printed via the same global console.log our capture() intercepts, and
 * can land in the captured buffer alongside the CLI's own --json output if
 * a request from server setup finishes logging while capture() is active.
 * Strip those lines before parsing so this test only depends on the CLI's
 * actual output, not on exact log/response interleaving.
 */
function parseJsonStdout(stdout: string): unknown {
  const jsonOnly = stdout
    .split("\n")
    .filter((line) => !/^(GET|POST|PUT|DELETE)\s+\S+\s+\d+\s+\S+\s+\d+ms$/.test(line))
    .join("\n");
  return JSON.parse(jsonOnly);
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => outLines.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => errLines.push(a.map(String).join(" "));
  try {
    const code = await fn();
    return { code, stdout: outLines.join("\n"), stderr: errLines.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("hub search (CLI)", () => {
  test("finds the ingested session and prints a hub show hint", async () => {
    const saved = process.env.HUB_CONFIG_DIR;
    const { server } = await enrollAndIngest();
    try {
      const { code, stdout } = await capture(() => searchCliRun(["widget", "loader"]));
      expect(code).toBe(0);
      expect(stdout).toContain("Fix the widget loader");
      expect(stdout).toContain("atticpc:claude:s1");
      expect(stdout).toContain("hub show atticpc:claude:s1");
    } finally {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });

  test("--json prints a parseable SearchResponse", async () => {
    const saved = process.env.HUB_CONFIG_DIR;
    const { server } = await enrollAndIngest();
    try {
      const { code, stdout } = await capture(() => searchCliRun(["widget", "loader", "--json"]));
      expect(code).toBe(0);
      const parsed = parseJsonStdout(stdout) as any;
      expect(parsed.results[0].session_id).toBe("atticpc:claude:s1");
    } finally {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });

  test("no query is a usage error, no network call made", async () => {
    const { code, stderr } = await capture(() => searchCliRun([]));
    expect(code).toBe(2);
    expect(stderr).toContain("usage: hub search");
    expect(stderr).toContain("--min-score");
  });

  test("--min-score is sent as a number, 0 too, and a bad one never leaves the machine", async () => {
    const saved = process.env.HUB_CONFIG_DIR;
    const sent: any[] = [];
    const server = Bun.serve({ port: 0, fetch: async (req) => (sent.push(await req.json()), Response.json({ results: [] })) });
    process.env.HUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), "hub-cli-search-show-config-"));
    writeNodeFile({ server_url: `http://127.0.0.1:${server.port}`, node: "atticpc", token: "t" });
    try {
      for (const args of [[], ["--min-score", "0"], ["--min-score=0.35"], ["--min-score", "1"]]) {
        expect((await capture(() => searchCliRun(["widget", ...args]))).code).toBe(0);
      }
      expect(sent).toEqual([{ q: "widget" }, { q: "widget", min_score: 0 }, { q: "widget", min_score: 0.35 }, { q: "widget", min_score: 1 }]);
      for (const bad of ["", " ", "high", "1.1", "-0.1", "NaN"]) {
        const { code, stderr } = await capture(() => searchCliRun(["widget", `--min-score=${bad}`]));
        expect(code).toBe(2);
        expect(stderr).toContain(`invalid --min-score: "${bad}"`);
      }
      expect(sent.length).toBe(4);
    } finally {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });
});

describe("hub show (CLI)", () => {
  test("shows session metadata, a resume hint, and the requested event window", async () => {
    const saved = process.env.HUB_CONFIG_DIR;
    const { server } = await enrollAndIngest();
    try {
      const { code, stdout } = await capture(() => showCliRun(["atticpc:claude:s1@3", "--context", "1"]));
      expect(code).toBe(0);
      expect(stdout).toContain('resume on atticpc: cd "/home/demo/project" && claude --resume s1');
      expect(stdout).toContain("seq=2");
      expect(stdout).toContain("seq=3");
      expect(stdout).toContain("seq=4");
      expect(stdout).not.toContain("seq=1");
      expect(stdout).not.toContain("seq=5");
    } finally {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });

  test("--json prints a parseable SessionShowResponse", async () => {
    const saved = process.env.HUB_CONFIG_DIR;
    const { server } = await enrollAndIngest();
    try {
      const { code, stdout } = await capture(() => showCliRun(["atticpc:claude:s1", "--json"]));
      expect(code).toBe(0);
      const parsed = parseJsonStdout(stdout) as any;
      expect(parsed.session.native_id).toBe("s1");
      expect(Array.isArray(parsed.events)).toBe(true);
    } finally {
      server.stop(true);
      if (saved === undefined) delete process.env.HUB_CONFIG_DIR;
      else process.env.HUB_CONFIG_DIR = saved;
    }
  });

  test("no session id is a usage error, no network call made", async () => {
    const { code, stderr } = await capture(() => showCliRun([]));
    expect(code).toBe(2);
    expect(stderr).toContain("usage: hub show");
  });
});

describe("resumeHint", () => {
  const base = {
    id: "laptop:codex:t1",
    node: "laptop",
    harness: "codex" as const,
    native_id: "t1",
    kind: "main" as const,
    parent_id: null,
    title: null,
    cwd: "C:\\Users\\me\\code\\note",
    cwd_norm: null,
    repo: null,
    git_branch: null,
    model: null,
    harness_version: null,
    started_at: null,
    last_event_at: null,
    raw_ref: null,
  };

  test("a Windows cwd gets PowerShell syntax and the desktop-app note", () => {
    const lines = resumeHint(base);
    expect(lines[0]).toBe('resume on laptop (PowerShell): cd "C:\\Users\\me\\code\\note"; codex resume t1');
    expect(lines.join("\n")).toContain("desktop app");
    expect(lines.join("\n")).not.toContain("&&");
  });

  test("a sub-agent thread points at its parent", () => {
    const lines = resumeHint({ ...base, harness: "claude", kind: "subagent", parent_id: "p1", cwd: "/home/u/x" });
    expect(lines[0]).toContain("hub show laptop:claude:p1");
    expect(lines[1]).toBe('resume on laptop: cd "/home/u/x" && claude --resume p1');
  });

  test("a guardian thread with no parent says it can't be resumed", () => {
    expect(resumeHint({ ...base, kind: "guardian" })).toEqual(["guardian thread on laptop; it can't be resumed on its own"]);
  });
});

