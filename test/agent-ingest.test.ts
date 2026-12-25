import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "../src/config/schema.ts";
import {
  expandNodePath,
  harnessHomesFromConfig,
  ingestTick,
  newIngestState,
  postIngestBatch,
} from "../src/agent/ingest.ts";
import { resetCodexDiscoverCache } from "../src/agent/sources/codex.ts";
import { INGEST_DISCOVER_INTERVAL_MS, INGEST_STORAGE_RETRY_SECONDS } from "../src/shared/limits.ts";
import type { PostIngestFn } from "../src/agent/ingest.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer, type CreateServerOptions } from "../src/server/http.ts";
import { createIngestStorageLook } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { uploadsWatch } from "../src/server/watch.ts";
import type { IngestBatchRequest, IngestResponse } from "../src/shared/api.ts";

function testConfig(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

test("an unsupported OpenClaw database reports degraded health even with zero events", async () => {
  const { db, baseUrl, server } = startServer();
  try {
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-openclaw-health-"));
    const sourcePath = join(dataDir, "openclaw-agent.sqlite");
    const source = new Database(sourcePath, { create: true });
    source.exec("PRAGMA user_version = 25;");
    source.close();
    writeFileSync(join(dataDir, "config-cache.json"), JSON.stringify({
      config_version: "v1", services: {}, node: { os: "linux", harnesses: { openclaw: { db: sourcePath } } },
      ingest: {}, redact: { extra_patterns: [], never_ship_paths: [] },
    }));
    let posts = 0;
    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, async (...args) => {
      posts++;
      return postIngestBatch(...args);
    });
    expect(posts).toBe(1);
    expect(db.query("SELECT state, last_error, events_count FROM sources WHERE harness = 'openclaw'").get()).toMatchObject({
      state: "degraded", events_count: 0,
    });
    expect((db.query("SELECT last_error FROM sources WHERE harness = 'openclaw'").get() as { last_error: string }).last_error).toContain("25");
  } finally {
    server.stop(true);
  }
});

function startServer(checkIngestStorage?: CreateServerOptions["checkIngestStorage"]) {
  const dir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-server-"));
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const server = createServer({ db, config: testConfig(), configVersion: "v1", distDir, port: 0, checkIngestStorage });
  return { server, db, baseUrl: `http://127.0.0.1:${server.port}` };
}

async function enrollToken(db: ReturnType<typeof openDb>, baseUrl: string): Promise<string> {
  const { code } = createEnrollCode(db, "atticpc", ["ingest"], 10);
  const res = await fetch(`${baseUrl}/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0.0.0" }),
  });
  const body = (await res.json()) as { token: string };
  return body.token;
}

function writeConfigCache(
  dataDir: string,
  claudeHome: string,
  extra: { backfill_days?: number; extra_patterns?: string[]; never_ship_paths?: string[] } = {},
): void {
  const cache = {
    config_version: "v1",
    services: {},
    node: { os: "linux", harnesses: { claude: { home: claudeHome } } },
    ingest: extra.backfill_days !== undefined ? { backfill_days: extra.backfill_days } : {},
    redact: {
      extra_patterns: extra.extra_patterns ?? [],
      never_ship_paths: extra.never_ship_paths ?? [],
    },
  };
  writeFileSync(join(dataDir, "config-cache.json"), JSON.stringify(cache, null, 2));
}

function writeClaudeFixture(home: string, opts: { withSecret?: boolean } = {}): string {
  const projectDir = join(home, "projects", "demo");
  mkdirSync(projectDir, { recursive: true });
  const sid = "99999999-9999-9999-9999-999999999999";
  const path = join(projectDir, `${sid}.jsonl`);
  const lines = [
    {
      type: "user",
      uuid: "u1",
      sessionId: sid,
      cwd: "/home/demo/agent-ingest-project",
      gitBranch: "main",
      version: "2.1.280",
      timestamp: "2026-09-24T00:00:00.000Z",
      isSidechain: false,
      message: {
        role: "user",
        content: opts.withSecret
          ? "here is my key sk-ant-api03-abcdefghijklmnopqrstuvwx1234, please use it"
          : "please refactor the widget loader",
      },
    },
    {
      type: "assistant",
      uuid: "a1",
      sessionId: sid,
      cwd: "/home/demo/agent-ingest-project",
      gitBranch: "main",
      version: "2.1.280",
      timestamp: "2026-09-24T00:00:05.000Z",
      isSidechain: false,
      message: { role: "assistant", model: "claude-opus-5", content: "sure, looking now" },
    },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

function writeCodexConfigCache(dataDir: string, codexHome: string): void {
  const cache = {
    config_version: "v1",
    services: {},
    node: { os: "linux", harnesses: { codex: { home: codexHome } } },
    ingest: {},
    redact: { extra_patterns: [], never_ship_paths: [] },
  };
  writeFileSync(join(dataDir, "config-cache.json"), JSON.stringify(cache, null, 2));
}

function tokenCountLine(timestamp: string, usedPercent: number, windowMinutes: number, resetsAt: number): string {
  return (
    JSON.stringify({
      timestamp,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {},
        rate_limits: {
          limit_id: "codex",
          limit_name: null,
          primary: { used_percent: usedPercent, window_minutes: windowMinutes, resets_at: resetsAt },
          secondary: null,
          credits: { has_credits: false, unlimited: false, balance: "0" },
          plan_type: "pro",
          rate_limit_reached_type: null,
        },
      },
    }) + "\n"
  );
}

/** A minimal codex rollout: session_meta + one user message, optionally followed by token_count lines. */
function writeCodexFixture(home: string, tokenCounts: { ts: string; usedPercent: number; windowMinutes: number; resetsAt: number }[] = []): string {
  const dir = join(home, "sessions", "2026", "09", "25");
  mkdirSync(dir, { recursive: true });
  const sid = "aaaaaaaa-1111-2222-3333-444444444444";
  const path = join(dir, "rollout-2026-09-25T10-00-00-abc.jsonl");
  let text =
    JSON.stringify({
      timestamp: "2026-09-25T10:00:00.000Z",
      type: "session_meta",
      payload: { id: sid, cwd: "/home/demo/agent-ingest-codex-project", cli_version: "0.156.1", thread_source: "user" },
    }) +
    "\n" +
    JSON.stringify({
      timestamp: "2026-09-25T10:00:01.000Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "how's my quota" }] },
    }) +
    "\n";
  for (const tc of tokenCounts) text += tokenCountLine(tc.ts, tc.usedPercent, tc.windowMinutes, tc.resetsAt);
  writeFileSync(path, text);
  return path;
}

describe("expandNodePath", () => {
  test("expands ~ and %USERPROFILE%", () => {
    const home = homedir();
    expect(expandNodePath("~/.claude")).toBe(`${home}/.claude`);
    process.env.USERPROFILE = "C:\\Users\\demo";
    expect(expandNodePath("%USERPROFILE%\\.claude")).toBe("C:\\Users\\demo\\.claude");
    delete process.env.USERPROFILE;
  });
});

describe("harnessHomesFromConfig", () => {
  test("respects ingest.enabled_harnesses", () => {
    const cfg = {
      config_version: "v1",
      services: {},
      node: { harnesses: { claude: { home: "/h/.claude" }, codex: { home: "/h/.codex" } } },
      ingest: { enabled_harnesses: ["claude"] },
      redact: null,
    };
    const homes = harnessHomesFromConfig(cfg as never);
    expect(homes.claude).toBe("/h/.claude");
    expect(homes.codex).toBeUndefined();
  });
});

describe("ingestTick: end-to-end against a real server", () => {
  test("names every project a session worked in, and only when one name doesn't say it", async () => {
    const sent = async (harness: "claude" | "codex", write: (home: string) => void) => {
      const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-projects-"));
      const home = mkdtempSync(join(tmpdir(), "hub-agent-projects-home-"));
      if (harness === "claude") writeConfigCache(dataDir, home);
      else writeCodexConfigCache(dataDir, home);
      resetCodexDiscoverCache();
      write(home);
      const sessions: IngestBatchRequest["sessions"] = [];
      await ingestTick(dataDir, "http://hub.invalid", "t", Date.now, () => {}, async (_url, _token, body) => {
        if (!body.discovery) sessions.push(...body.sessions);
        return { accepted: body.events.length, duplicates: 0 };
      }, newIngestState());
      return sessions.map((s) => [s.repo, s.projects]);
    };
    const claude = (home: string) => appendFileSync(writeClaudeFixture(home), `${JSON.stringify({ type: "user", uuid: "u2", sessionId: "99999999-9999-9999-9999-999999999999", cwd: "/home/demo/other", timestamp: "2026-09-24T00:00:06.000Z", isSidechain: false, message: { role: "user", content: "now here" } })}\n`);
    const codex = (cwd: string) => (home: string) => appendFileSync(writeCodexFixture(home), `${JSON.stringify({ timestamp: "2026-09-25T10:00:02.000Z", type: "turn_context", payload: { cwd, model: "m" } })}\n`);
    expect(await sent("claude", (home) => void writeClaudeFixture(home))).toEqual([["agent-ingest-project", undefined]]);
    expect(await sent("claude", claude)).toEqual([["other", ["agent-ingest-project", "other"]]]);
    expect(await sent("codex", codex("/home/demo/agent-ingest-codex-project"))).toEqual([["agent-ingest-codex-project", undefined]]);
    expect(await sent("codex", codex("/home/demo/other"))).toEqual([["agent-ingest-codex-project", ["agent-ingest-codex-project", "other"]]]);
  });

  test("ingests a claude fixture, redacts a planted secret, and persists the cursor only on 200", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    writeClaudeFixture(claudeHome, { withSecret: true });
    writeConfigCache(dataDir, claudeHome);

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, postIngestBatch);

    const events = db.query("SELECT text FROM events ORDER BY seq").all() as { text: string }[];
    expect(events.length).toBe(2);
    const allText = events.map((e) => e.text).join(" ");
    expect(allText).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwx1234");
    expect(allText).toContain("[REDACTED:anthropic_key]");
    expect(allText).toContain("sure, looking now");

    const cursors = JSON.parse(readFileSync(join(dataDir, "cursors.json"), "utf8"));
    expect(Object.keys(cursors).length).toBe(1);

    const source = db.query("SELECT state, events_count FROM sources WHERE node = 'atticpc' AND harness = 'claude'").get() as {
      state: string;
      events_count: number;
    };
    expect(source.state).toBe("ok");
    expect(source.events_count).toBe(2);

    server.stop(true);
  });

  test("a failed POST does not advance the cursor; the identical batch is resent and eventually accepted", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    writeClaudeFixture(claudeHome);
    writeConfigCache(dataDir, claudeHome);

    let calls = 0;
    const flakyPost: PostIngestFn = async (url, tok, body) => {
      if (body.discovery) return postIngestBatch(url, tok, body);
      calls++;
      if (calls === 1) throw new Error("simulated 500");
      return postIngestBatch(url, tok, body);
    };

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, flakyPost);
    expect(existsSync(join(dataDir, "cursors.json"))).toBe(false);
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(0);

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, flakyPost);
    expect(calls).toBe(2);
    expect(existsSync(join(dataDir, "cursors.json"))).toBe(true);
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(2);

    server.stop(true);
  });

  test("low host space pauses ingest and resumes without dropping the batch", async () => {
    const gib = 1024 ** 3;
    const host = "/mounted/host";
    const config = { ...testConfig().services.hub, ingest_host_volume: host };
    let hostFree = 9 * gib;
    const { space } = uploadsWatch(createIngestStorageLook("/data", config, async (path) => path === host ? hostFree : 100 * gib));
    // As the server's own watch does twice a minute.
    const look = async () => (space(), await Bun.sleep(1));
    await look();
    const { db, baseUrl, server } = startServer(() => space());
    try {
      const token = await enrollToken(db, baseUrl);
      const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
      const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
      writeClaudeFixture(claudeHome);
      writeConfigCache(dataDir, claudeHome);

      let time = Date.now();
      const state = newIngestState();
      const errors: string[] = [];
      const tick = () => ingestTick(dataDir, baseUrl, token, () => time, (level, message) => {
        if (level === "error") errors.push(message);
      }, postIngestBatch, state);
      const cursorFile = join(dataDir, "cursors.json");

      await tick();
      expect(errors).toEqual([expect.stringContaining("host backing volume has 9.00 GiB free and requires 10 GiB")]);
      expect(existsSync(cursorFile)).toBe(false);
      expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) AS n FROM sources").get()).toEqual({ n: 0 });

      hostFree = 10 * gib;
      await look();
      await tick();
      expect(errors).toHaveLength(1);
      expect(existsSync(cursorFile)).toBe(false);

      time += INGEST_STORAGE_RETRY_SECONDS * 1000;
      await tick();
      expect(existsSync(cursorFile)).toBe(true);
      expect(db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 2 });
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("a file older than the backfill window is skipped on first sight", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    const path = writeClaudeFixture(claudeHome);
    const veryOld = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, veryOld, veryOld);
    writeConfigCache(dataDir, claudeHome, { backfill_days: 1 });

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, postIngestBatch);

    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(1);
    expect(db.query("SELECT last_ingested_at FROM session_inventory").get()).toEqual({last_ingested_at:null});
    const cursors = JSON.parse(readFileSync(join(dataDir, "cursors.json"), "utf8"));
    const entry = Object.values(cursors)[0] as { cursor: { offset: number } };
    const fileSize = readFileSync(path).length;
    expect(entry.cursor.offset).toBe(fileSize);

    server.stop(true);
  });

  test("a session title is redacted before it leaves the node", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    const path = writeClaudeFixture(claudeHome);
    const sid = "99999999-9999-9999-9999-999999999999";
    appendFileSync(
      path,
      JSON.stringify({ type: "custom-title", customTitle: "try sk-ant-api03-abcdefghijklmnopqrstuvwx1234", sessionId: sid }) + "\n",
    );
    writeConfigCache(dataDir, claudeHome);

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, postIngestBatch);
    const row = db.query("SELECT title FROM sessions").get() as { title: string };
    expect(row.title).toBe("try [REDACTED:anthropic_key]");

    server.stop(true);
  });

  test("a degraded unit logs its error once, not every tick", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    const path = writeClaudeFixture(claudeHome);
    appendFileSync(path, JSON.stringify({ type: "user", uuid: "u9", sessionId: "x", timestamp: "2026-09-24T00:00:00Z" }) + "\n");
    writeConfigCache(dataDir, claudeHome);

    const errors: string[] = [];
    const log = (level: "info" | "error", msg: string) => {
      if (level === "error") errors.push(msg);
    };
    for (let i = 0; i < 3; i++) await ingestTick(dataDir, baseUrl, token, Date.now, log, postIngestBatch);
    expect(errors.filter((m) => m.includes("degraded")).length).toBe(1);

    server.stop(true);
  });

  test("a backlog bigger than one batch drains within a single tick", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    const path = writeClaudeFixture(claudeHome);
    const sid = "99999999-9999-9999-9999-999999999999";
    const big = "lorem ipsum ".repeat(2_500); // 30k chars, under TEXT_MAX_CHARS
    let lines = "";
    for (let i = 0; i < 100; i++) {
      lines +=
        JSON.stringify({
          type: "user",
          uuid: `big-${i}`,
          sessionId: sid,
          timestamp: "2026-09-24T00:00:00.000Z",
          message: { role: "user", content: `${i} ${big}` },
        }) + "\n";
    }
    appendFileSync(path, lines); // ~3MB of text: more than one 2MB batch
    writeConfigCache(dataDir, claudeHome);

    let posts = 0;
    const countingPost: PostIngestFn = async (url, tok, body) => {
      if (!body.discovery) posts++;
      return postIngestBatch(url, tok, body);
    };
    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, countingPost);
    expect(posts).toBeGreaterThan(1);
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(102);

    server.stop(true);
  });

  test("an idle tick sends nothing and leaves cursors.json alone", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    writeClaudeFixture(claudeHome);
    writeConfigCache(dataDir, claudeHome);

    let posts = 0;
    const countingPost: PostIngestFn = async (url, tok, body) => {
      if (!body.discovery) posts++;
      return postIngestBatch(url, tok, body);
    };
    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, countingPost);
    expect(posts).toBe(1);
    const cursorsPath = join(dataDir, "cursors.json");
    const past = new Date("2020-01-01T00:00:00Z");
    utimesSync(cursorsPath, past, past);

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, countingPost);
    expect(posts).toBe(1);
    expect(statSync(cursorsPath).mtime.getTime()).toBe(past.getTime());

    server.stop(true);
  });

  test("no config-cache.json yet: the tick is a silent no-op", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    await expect(
      ingestTick(dataDir, "http://127.0.0.1:1", "tok", Date.now, () => {}, postIngestBatch),
    ).resolves.toBeUndefined();
  });
});

/** One claude user line for session `sid`. */
function claudeUserLine(sid: string, uuid: string, text: string): string {
  return (
    JSON.stringify({
      type: "user",
      uuid,
      sessionId: sid,
      version: "2.1.280",
      timestamp: "2026-09-24T00:01:00.000Z",
      isSidechain: false,
      message: { role: "user", content: text },
    }) + "\n"
  );
}

describe("ingestTick: state kept between ticks", () => {
  /** A stub hub that accepts everything and records the texts it was sent. */
  function recordingPost(): { post: PostIngestFn; texts: string[] } {
    const texts: string[] = [];
    const post: PostIngestFn = async (_url, _tok, body: IngestBatchRequest): Promise<IngestResponse> => {
      for (const e of body.events) texts.push(e.text);
      return { accepted: body.events.length, duplicates: 0 };
    };
    return { post, texts };
  }

  function setup() {
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const claudeHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-claude-home-"));
    const path = writeClaudeFixture(claudeHome);
    writeConfigCache(dataDir, claudeHome);
    return { dataDir, claudeHome, path };
  }

  test("appends to a known file are read every tick; a new file waits for the next discover", async () => {
    const { dataDir, claudeHome, path } = setup();
    const { post, texts } = recordingPost();
    const state = newIngestState();
    let clock = 1_000_000;
    const tick = () => ingestTick(dataDir, "http://hub.invalid", "tok", () => clock, () => {}, post, state);

    await tick();
    expect(texts.length).toBe(2);

    appendFileSync(path, claudeUserLine("99999999-9999-9999-9999-999999999999", "u2", "appended to the known file"));
    const newSid = "88888888-8888-8888-8888-888888888888";
    writeFileSync(join(claudeHome, "projects", "demo", `${newSid}.jsonl`), claudeUserLine(newSid, "n1", "first line of a new session"));

    clock += 5_000;
    await tick();
    expect(texts).toContain("appended to the known file");
    expect(texts).not.toContain("first line of a new session");

    clock += INGEST_DISCOVER_INTERVAL_MS;
    await tick();
    expect(texts).toContain("first line of a new session");
    expect(texts.length).toBe(4);
  });

  test("cursors.json is not re-read while nothing else touches it", async () => {
    const { dataDir } = setup();
    const { post, texts } = recordingPost();
    const state = newIngestState();
    const tick = () => ingestTick(dataDir, "http://hub.invalid", "tok", Date.now, () => {}, post, state);

    await tick();
    expect(texts.length).toBe(2);

    // Pin the mtime to a value utimes can set again exactly; this tick re-reads the (still valid) file.
    const cursorsPath = join(dataDir, "cursors.json");
    const pinned = new Date("2026-01-01T00:00:00Z");
    utimesSync(cursorsPath, pinned, pinned);
    await tick();
    expect(texts.length).toBe(2);

    // Same size and mtime, so nothing says it changed. A fresh read would find it corrupt, start over and resend.
    writeFileSync(cursorsPath, "x".repeat(statSync(cursorsPath).size));
    utimesSync(cursorsPath, pinned, pinned);
    await tick();
    expect(texts.length).toBe(2);
  });

  test("cursors.json removed by someone else is noticed: the units start over", async () => {
    const { dataDir } = setup();
    const { post, texts } = recordingPost();
    const state = newIngestState();
    const tick = () => ingestTick(dataDir, "http://hub.invalid", "tok", Date.now, () => {}, post, state);

    await tick();
    rmSync(join(dataDir, "cursors.json"));
    await tick();
    expect(texts.length).toBe(4);
    expect(existsSync(join(dataDir, "cursors.json"))).toBe(true);
  });

  test("a file deleted since the last discover is skipped without an error", async () => {
    const { dataDir, path } = setup();
    const { post } = recordingPost();
    const state = newIngestState();
    const errors: string[] = [];
    const log = (level: "info" | "error", msg: string) => {
      if (level === "error") errors.push(msg);
    };
    const tick = () => ingestTick(dataDir, "http://hub.invalid", "tok", Date.now, log, post, state);

    await tick();
    rmSync(path);
    await tick();
    expect(errors).toEqual([]);
  });

  test("a codex fork caught mid-write is described again on the next tick, so its copied history stays out", async () => {
    resetCodexDiscoverCache();
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const codexHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-codex-home-"));
    const dir = join(codexHome, "sessions", "2026", "09", "25");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout-2026-09-25T10-00-00-fork.jsonl");
    const line = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-09-25T10:00:00.000Z", type, payload }) + "\n";
    const msg = (role: string, text: string) => line("response_item", { type: "message", role, content: [{ type: "input_text", text }] });
    const lines = [
      line("session_meta", { id: "child", forked_from_id: "parent", subagent_history_start_ordinal: 4, thread_source: "subagent", cli_version: "0.156.1" }),
      line("session_meta", { id: "parent", cli_version: "0.156.1", thread_source: "user" }),
      msg("user", "parent question"),
      msg("assistant", "parent answer"),
      line("event_msg", { type: "thread_settings_applied" }),
      msg("user", "child task"),
    ];
    writeFileSync(path, lines.slice(0, 3).join("")); // the copy of the parent's history is still arriving
    writeCodexConfigCache(dataDir, codexHome);
    const { post, texts } = recordingPost();
    const state = newIngestState();
    let clock = 1_000_000;
    const tick = () => ingestTick(dataDir, "http://hub.invalid", "tok", () => clock, () => {}, post, state);

    await tick();
    appendFileSync(path, lines.slice(3).join(""));
    clock += 5_000; // well inside the discover interval
    await tick();
    expect(texts).toEqual(["child task"]);
  });

  test("without a state, every call lists the files again", async () => {
    const { dataDir, claudeHome } = setup();
    const { post, texts } = recordingPost();
    await ingestTick(dataDir, "http://hub.invalid", "tok", Date.now, () => {}, post);
    const newSid = "77777777-7777-7777-7777-777777777777";
    writeFileSync(join(claudeHome, "projects", "demo", `${newSid}.jsonl`), claudeUserLine(newSid, "n1", "seen at once"));
    await ingestTick(dataDir, "http://hub.invalid", "tok", Date.now, () => {}, post);
    expect(texts).toContain("seen at once");
  });
});

describe("ingestTick: codex quota observations", () => {
  test("the POSTed body carries quota with the newest observation", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const codexHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-codex-home-"));
    writeCodexFixture(codexHome, [
      { ts: "2026-09-25T10:00:02.000Z", usedPercent: 40, windowMinutes: 300, resetsAt: 1790400000 },
      { ts: "2026-09-25T10:00:05.000Z", usedPercent: 80, windowMinutes: 10080, resetsAt: 1800300000 },
    ]);
    writeCodexConfigCache(dataDir, codexHome);

    let captured: IngestBatchRequest | undefined;
    const capturingPost: PostIngestFn = async (url, tok, body) => {
      captured = body;
      return postIngestBatch(url, tok, body);
    };

    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, capturingPost);

    expect(captured).toBeDefined();
    expect(captured!.sessions.length).toBe(1);
    expect(captured!.events.length).toBe(1);
    expect(captured!.quota).toEqual([
      {
        observed_at: Date.parse("2026-09-25T10:00:05.000Z"),
        windows: [{ window: "7d", used_pct: 80, resets_at: 1800300000000 }],
      },
    ]);

    server.stop(true);
  });

  test("a read producing only a quota observation (no sessions/events) still POSTs", async () => {
    const { db, baseUrl, server } = startServer();
    const token = await enrollToken(db, baseUrl);
    const dataDir = mkdtempSync(join(tmpdir(), "hub-agent-ingest-data-"));
    const codexHome = mkdtempSync(join(tmpdir(), "hub-agent-ingest-codex-home-"));
    const path = writeCodexFixture(codexHome);
    writeCodexConfigCache(dataDir, codexHome);

    // First tick: ships the session/message and advances the cursor to EOF.
    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, postIngestBatch);

    // Append a lone token_count line: the next read() sees no new sessions/events, only quota.
    appendFileSync(path, tokenCountLine("2026-09-25T10:05:00.000Z", 55, 300, 1790400000));

    let posts = 0;
    let captured: IngestBatchRequest | undefined;
    const capturingPost: PostIngestFn = async (url, tok, body) => {
      if (!body.discovery) { posts++; captured = body; }
      return postIngestBatch(url, tok, body);
    };
    await ingestTick(dataDir, baseUrl, token, Date.now, () => {}, capturingPost);

    expect(posts).toBe(1);
    expect(captured).toBeDefined();
    expect(captured!.sessions.length).toBe(0);
    expect(captured!.events.length).toBe(0);
    expect(captured!.quota?.length).toBe(1);
    expect(captured!.quota![0]!.windows[0]!.used_pct).toBe(55);

    server.stop(true);
  });
});
