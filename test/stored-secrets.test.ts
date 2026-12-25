import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestTick, newIngestState, postIngestBatch } from "../src/agent/ingest.ts";
import { OMITTED_MARKER, redactText, scrubEvents } from "../src/agent/redact.ts";
import { codexAdapter } from "../src/agent/sources/codex.ts";
import { run as adminCli } from "../src/cli/admin.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { ask } from "../src/server/ask.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { chunkText } from "../src/server/embed/chunk.ts";
import { EmbedQueue, embedStats, enqueueNewEvents } from "../src/server/embed/queue.ts";
import { VectorIndex } from "../src/server/embed/vector.ts";
import { createServer } from "../src/server/http.ts";
import { ingestBatch, scrubBatch } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { createRun, getRunLog } from "../src/server/runs.ts";
import { search } from "../src/server/search.ts";
import { cleanStoredSecrets, CleanRefused, CleanUnfinished, cleanWasCutOff, SCANNED_COLUMNS, scanStoredSecrets } from "../src/server/stored-secrets.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";

// Made-up values. FRAGMENT is in all of them: nothing may print it, store it or send it out.
const FRAGMENT = "Tr0ub4dor";
const PW = `${FRAGMENT}MadeUp`;
const STRIPE = ["sk", "_live_", FRAGMENT, "MadeUp1234567890"].join("");
const DAY = Date.UTC(2026, 11, 3);

function config(): HubConfig {
  return {
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { atticpc: { os: "linux", harnesses: {} } },
  };
}

function freshDb(name = "hub-stored-secrets-") {
  const dir = mkdtempSync(join(tmpdir(), name));
  const path = join(dir, "hub.sqlite");
  const db = openDb(path);
  migrate(db, MIGRATIONS);
  return { dir, path, db };
}

/** What an older build would have stored: ingestBatch writes what it is given. */
function oldBatch(): IngestBatchRequest {
  const event = (seq: number, role: "user" | "assistant" | "tool_call" | "tool_result", text: string) => ({
    session_native_id: "s1",
    seq,
    ts: DAY + seq,
    role,
    text,
    orig_len: text.length,
    raw_pos: seq,
  });
  return {
    harness: "claude",
    sessions: [{ native_id: "s1", kind: "main", title: `use {"password":"${PW}"}`, started_at: DAY, last_event_at: DAY }],
    events: [
      event(1, "user", `please connect the walrus service with postgres://app:${PW}@db/app and check that it answers`),
      event(2, "assistant", "the walrus service answers now, nothing else to do here"),
      event(3, "tool_call", JSON.stringify({ command: `STRIPE=${STRIPE} ./run` })),
      event(4, "tool_result", `DB_PASSWORD=${PW}\ncommit 0a1b2c3d4e5f60718293a4b5c6d7e8f901234567`),
    ],
    source_health: { state: "ok" },
  };
}

const RUN = `INSERT INTO runs (id, requester, target_node, harness, profile, title, prompt, state, created_at, timeout_seconds, denials_json)
  VALUES (?, 'atticpc', 'laptop', 'claude', 'read', 't', ?, ?, ?, 60, ?)`;

function seeded() {
  const made = freshDb();
  const { db } = made;
  ingestBatch(db, "atticpc", oldBatch(), DAY);
  db.query(RUN).run("r000001", `log in with DB_PASSWORD=${PW}`, "succeeded", DAY, JSON.stringify([{ tool: "Bash", input: `x --password ${PW}` }]));
  db.query(RUN).run("r000002", `log in with DB_PASSWORD=${PW}`, "queued", DAY, null);
  enqueueNewEvents(db);
  db.query("UPDATE chunks SET status = 'done', model = 'm', vec = x'00', scale = 1").run();
  return made;
}

describe("the server's own pass", () => {
  test("text and titles from a node on an older build are redacted before they are stored", async () => {
    const { dir, db } = freshDb();
    mkdirSync(join(dir, "dist"));
    const server = createServer({ db, config: { ...config(), redact: { extra_patterns: ["nothing else"] } }, configVersion: "v1", distDir: join(dir, "dist"), port: 0 });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const { code } = createEnrollCode(db, "atticpc", ["ingest"], 10);
      const enrolled = await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux", hostname: "h", agent_version: "0" }) });
      const { token } = (await enrolled.json()) as { token: string };
      const res = await fetch(`${base}/v1/ingest`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(oldBatch()) });
      expect(res.status).toBe(200);
      const stored = JSON.stringify([db.query("SELECT text FROM events").all(), db.query("SELECT title FROM sessions").all()]);
      expect(stored).not.toContain(FRAGMENT);
      expect(stored).toContain("[REDACTED:url_password]");
      expect(stored).toContain("[REDACTED:custom] to do here"); // hub.yaml's own pattern
      expect(stored).toContain("0a1b2c3d4e5f60718293a4b5c6d7e8f901234567");
    } finally {
      server.stop(true);
    }
  });

  test("old rows are redacted on their way to the embedder and to the ask model", async () => {
    const { db } = freshDb();
    ingestBatch(db, "atticpc", oldBatch(), DAY);
    const sent: string[] = [];
    const embedder = {
      async embed(texts: string[]) {
        sent.push(...texts);
        return texts.map(() => new Float32Array([1, 0]));
      },
    };
    await new EmbedQueue(db, embedder, new VectorIndex(2), { model: "m", dims: 2 }).tick();
    expect(sent.join(" ")).toContain("walrus");
    const f = (async (_url: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    }) as unknown as typeof fetch;
    await ask(
      { db, targets: [{ name: "t", baseUrl: "https://llm.example", model: "m", apiKey: "k" }], retrieve: async (req) => search(db, req, DAY), maxRounds: 1, timeoutMs: 1000, fetch: f },
      { q: `walrus service with password=${PW}` },
    );
    expect(sent.length).toBeGreaterThan(2);
    expect(sent.join(" ")).not.toContain(FRAGMENT);
  });

  test("an excerpt that ends in \"password:\" doesn't take the next one's number with it", async () => {
    const { db } = freshDb();
    const batch = oldBatch();
    // More passages than an answer gets, so the picking step runs too.
    batch.events = Array.from({ length: 30 }, (_, i) => ({ ...batch.events[0]!, seq: i, ts: DAY + i, text: `walrus ${"abcdefghijklmnopqrstuvwxyz"[i % 26]!.repeat(4 + i)} asks for the password:` }));
    for (const x of batch.sessions) x.title = "walrus";
    ingestBatch(db, "atticpc", batch, DAY);
    const sent: { messages: { content: string }[] }[] = [];
    const f = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    }) as unknown as typeof fetch;
    const retrieve = async (req: Parameters<typeof search>[1]) => {
      const res = search(db, req, DAY);
      for (const r of res.results) r.hits = batch.events.map((e) => ({ ...r.hits[0]!, seq: e.seq, ts: e.ts, snippet: e.text }));
      return res;
    };
    await ask({ db, targets: [{ name: "t", baseUrl: "https://llm.example", model: "m", apiKey: "k" }], retrieve, maxRounds: 1, timeoutMs: 1000, fetch: f }, { q: "walrus" });
    const texts = sent.map((s) => s.messages.at(-1)!.content);
    const picked = texts.find((t) => t.includes("Passages:"))!;
    for (let n = 1; n <= 30; n++) expect(picked).toContain(`[${n}] `);
    const asked = texts.find((t) => t.includes("Excerpts:"))!;
    for (let n = 1; n <= 16; n++) expect(asked).toContain(`[${n}] atticpc`);
    expect(texts.join()).not.toContain("[REDACTED");
  });
});

describe("the agent", () => {
  test("drops the output of a sensitive call even when it is written after the call was sent", async () => {
    const data = mkdtempSync(join(tmpdir(), "hub-late-result-data-"));
    const home = mkdtempSync(join(tmpdir(), "hub-late-result-home-"));
    const project = join(home, "projects", "-home-demo-x");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(data, "config-cache.json"), JSON.stringify({ config_version: "v1", services: {}, node: { os: "linux", harnesses: { claude: { home } } }, ingest: {}, redact: {} }));
    const line = (uuid: string, type: string, content: unknown) =>
      `${JSON.stringify({ type, uuid, timestamp: new Date().toISOString(), sessionId: "s1", cwd: "/home/demo/x", version: "2.1.280", message: { role: type, content } })}\n`;
    const command = `${"echo x; ".repeat(100)}cat ~/.aws/credentials`; // the path is past the 512 characters that are kept
    const file = join(project, "s1.jsonl");
    writeFileSync(file, line("a", "assistant", [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command } }]));
    const batches: IngestBatchRequest[] = [];
    const post: typeof postIngestBatch = async (_url, _token, body) => {
      batches.push(body);
      return { accepted: body.events.length, duplicates: 0 };
    };
    const state = newIngestState();
    await ingestTick(data, "http://x", "t", Date.now, () => {}, post, state);
    writeFileSync(file, readFileSync(file, "utf8") + line("b", "user", [{ type: "tool_result", tool_use_id: "toolu_1", content: "words no pattern would catch" }]));
    await ingestTick(data, "http://x", "t", Date.now, () => {}, post, state);
    const events = batches.flatMap((b) => b.events);
    expect(events.map((e) => e.role)).toEqual(["tool_call", "tool_result"]);
    expect(events[1]!.text).toBe(OMITTED_MARKER);
    expect(JSON.stringify(batches)).not.toContain("full_input");
  });

  test("a failed upload is judged again from the same start, and a subagent's late report is kept", async () => {
    const data = mkdtempSync(join(tmpdir(), "hub-retry-data-"));
    const home = mkdtempSync(join(tmpdir(), "hub-retry-home-"));
    const project = join(home, "projects", "-home-demo-x");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(data, "config-cache.json"), JSON.stringify({ config_version: "v1", services: {}, node: { os: "linux", harnesses: { claude: { home } } }, ingest: {}, redact: {} }));
    let n = 0;
    const line = (type: string, content: unknown) =>
      `${JSON.stringify({ type, uuid: `u${++n}`, timestamp: new Date().toISOString(), sessionId: "s1", cwd: "/home/demo/x", version: "2.1.280", message: { role: type, content } })}\n`;
    const use = (id: string, name: string, input: unknown) => line("assistant", [{ type: "tool_use", id, name, input }]);
    const done = (id: string, content: string) => line("user", [{ type: "tool_result", tool_use_id: id, content }]);
    const file = join(project, "s1.jsonl");
    const add = (text: string) => writeFileSync(file, (existsSync(file) ? readFileSync(file, "utf8") : "") + text);
    let up = true;
    const results: string[] = [];
    const post: typeof postIngestBatch = async (_url, _token, body) => {
      if (!up) throw new Error("offline");
      results.push(...body.events.filter((e) => e.role === "tool_result").map((e) => e.text));
      return { accepted: body.events.length, duplicates: 0 };
    };
    const state = newIngestState();
    const tick = () => ingestTick(data, "http://x", "t", Date.now, () => {}, post, state);
    add(use("c1", "Bash", { command: "cat .env" }) + use("c2", "Task", { description: "Review", prompt: "Review it. Do not touch .env." }));
    await tick();
    add(done("c1", "secret words") + use("c1", "Bash", { command: "ls" }) + done("c1", "file list") + done("c2", "the report"));
    up = false;
    await tick();
    up = true;
    await tick();
    expect(results).toEqual([OMITTED_MARKER, "file list", "the report"]);
  });

  test("Codex calls carry their whole input too when the stored part is cut", async () => {
    const command = `${"echo x; ".repeat(100)}cat ~/.aws/credentials`;
    const home = mkdtempSync(join(tmpdir(), "hub-codex-input-"));
    const dir = join(home, "sessions", "2026", "12", "03");
    mkdirSync(dir, { recursive: true });
    const id = "01a26c2a-0000-7000-8000-000000000001";
    const at = "2026-12-03T10:00:00.000Z";
    const lines = [
      { timestamp: at, type: "session_meta", payload: { id, cwd: "/home/demo/x", cli_version: "0.156.1", thread_source: "user" } },
      { timestamp: at, type: "response_item", payload: { type: "function_call", name: "shell", call_id: "call_1", arguments: JSON.stringify({ command }) } },
      { timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: "words no pattern would catch" } },
    ];
    writeFileSync(join(dir, `rollout-2026-12-03T10-00-00-${id}.jsonl`), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const units = await codexAdapter.discover(home);
    const read = await codexAdapter.read(units[0]!, undefined, { maxChars: 1e6 });
    expect(scrubEvents(read.events).map((e) => [e.role, e.text === OMITTED_MARKER])).toEqual([["tool_call", false], ["tool_result", true]]);
  });
});

describe("jobs", () => {
  test("a title is redacted before it is cut, and a run's log is still found by its prompt", () => {
    const { db } = freshDb();
    const c = hubConfigSchema.parse({ ...config(), nodes: { atticpc: { os: "linux", harnesses: { claude: {} } } }, targets: { "atticpc:claude": {} }, rules: { dispatch_matrix: { atticpc: ["*"] } } });
    const t0 = DAY;
    const title = createRun(db, c, "atticpc", { to: "atticpc:claude", prompt: `${"x".repeat(60)} ${STRIPE} and more` }, t0).title;
    expect(title).not.toContain(FRAGMENT);

    const prompt = `Set DB_PASSWORD=${PW} on the walrus service`;
    db.query(`INSERT INTO runs (id, requester, target_node, harness, profile, title, prompt, state, created_at, started_at, finished_at, timeout_seconds, session_native_id, session_id)
      VALUES ('r000009', 'atticpc', 'atticpc', 'claude', 'read', 't', ?, 'succeeded', ?, ?, ?, 60, 's9', 'atticpc:claude:s9')`).run(prompt, t0, t0, t0 + 1000);
    const skewed = t0 + 3_600_000; // the node's clock is an hour off, so only the prompt can place the run
    const event = (seq: number, role: "user" | "assistant", text: string) => ({ session_native_id: "s9", seq, ts: skewed + seq, role, text, orig_len: text.length, raw_pos: seq });
    const batch: IngestBatchRequest = { harness: "claude", sessions: [{ native_id: "s9", kind: "main" }], events: [event(1, "user", prompt), event(2, "assistant", "done")], source_health: { state: "ok" } };
    scrubBatch(batch);
    ingestBatch(db, "atticpc", batch, t0);
    expect(getRunLog(db, "r000009", 10, t0 + 5000)!.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("a chunk from the middle of an old private key is not sent to the embedder", async () => {
    const { db } = freshDb();
    const keyLine = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5eg";
    const text = `here is the key I meant, please use it\n-----BEGIN OPENSSH PRIVATE KEY-----\n${`${keyLine}\n`.repeat(38)}-----END OPENSSH PRIVATE KEY-----\nthat was all of it, thank you`;
    ingestBatch(db, "atticpc", { ...oldBatch(), events: [{ session_native_id: "s1", seq: 1, ts: DAY, role: "user", text, orig_len: text.length, raw_pos: 1 }] }, DAY);
    const sent: string[] = [];
    const embedder = { embed: async (texts: string[]) => (sent.push(...texts), texts.map(() => new Float32Array([1, 0]))) };
    await new EmbedQueue(db, embedder, new VectorIndex(2), { model: "m", dims: 2 }).tick();
    expect(sent.length).toBeGreaterThan(2);
    expect(sent[0]).toContain("here is the key I meant");
    expect(sent.join("\n")).not.toContain(keyLine.slice(0, 30));
  });

  test("each chunk of a changed message is cut from the redacted text, in order", async () => {
    const { db } = freshDb();
    const text = `DB_PASSWORD=${PW} ${Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ")}`;
    ingestBatch(db, "atticpc", { ...oldBatch(), events: [{ session_native_id: "s1", seq: 1, ts: DAY, role: "user", text, orig_len: text.length, raw_pos: 1 }] }, DAY);
    const sent: string[] = [];
    const embedder = { embed: async (texts: string[]) => (sent.push(...texts), texts.map(() => new Float32Array([1, 0]))) };
    await new EmbedQueue(db, embedder, new VectorIndex(2), { model: "m", dims: 2, redactPatterns: ["word7\\b"] }).tick();
    const clean = redactText(text, ["word7\\b"]);
    expect(clean).toContain("[REDACTED:custom]");
    expect(sent).toEqual(chunkText(clean).map((r) => clean.slice(r.start, r.end)));
  });
});

describe("scanStoredSecrets", () => {
  test("every text column of the schema is scanned, or listed here with a reason", () => {
    const { db } = freshDb();
    const skipped: Record<string, string> = {
      "ids, names, states and enums": `nodes.* enroll_codes.* sources.node sources.harness sources.state schema_migrations.* embed_state.key
        sessions.id sessions.node sessions.harness sessions.native_id sessions.kind sessions.parent_id sessions.model sessions.harness_version sessions.run_id
        events.session_id events.role events.tool_name chunks.session_id chunks.status chunks.model
        runs.id runs.requester runs.target_node runs.harness runs.model runs.profile runs.repo runs.state runs.session_native_id runs.session_id
        runs.error_kind runs.parent_id runs.workdir_id runs.resume_ref runs.harness_ref runs.notify runs.notify_node runs.notify_state runs.pool
        runs.rerouted_from runs.rerouted_to runs.decision_id runs.tier runs.effort runs.effort_asked runs.model_resolved runs.model_decision_id
        runs.workdir_close_token runs.tags runs.resolved_by runs.resolution runs.request_id
        run_joins.requester run_joins.request_id run_joins.run_id
        dropped_runs.run_id dropped_runs.resolution dropped_runs.resolved_by dropped_runs.relaunch_id work_folders.run_id
        raw_fetches.id raw_fetches.session_id raw_fetches.node raw_fetches.harness raw_fetches.native_id raw_fetches.requester raw_fetches.state
        quota_windows.* quota_pools.* route_decisions.id route_decisions.requester route_decisions.mode route_decisions.classifier route_decisions.action
        route_decisions.target route_decisions.outcome route_decisions.chosen_target route_decisions.run_id route_decisions.tags
        model_decisions.id model_decisions.requester model_decisions.mode model_decisions.target model_decisions.classifier model_decisions.tier model_decisions.run_id
        notes.id notes.node notes.run_id usage_log.node usage_log.kind usage_log.outcome
        service_requests.id service_requests.service service_requests.requester_node service_requests.environment service_requests.session_ref
        service_requests.run_ref service_requests.state service_requests.claim_token
        skill_operations.id skill_operations.node skill_operations.requester skill_operations.state session_inventory.session_id source_discovery.*
        file_inbox.id file_inbox.sender file_inbox.recipient file_inbox.sha256 file_library.id file_library.owner file_library.owner_token_hash file_library.sha256
        health_targets.target health_targets.node health_targets.kind health_targets.state health_targets.trigger health_targets.notice_state
        health_checks.target health_checks.node health_checks.state health_checks.trigger health_schedule.node`,
      "folders, branches and paths, which other code looks up": "sessions.cwd sessions.cwd_norm sessions.repo sessions.git_branch sessions.raw_ref runs.cwd runs.branch runs.changes_json raw_fetches.raw_ref pull_requests.repo pull_requests.url",
      "message ids of the owner's chat": "runs.approval_owner_json",
      "token counts": "runs.usage_json",
      "a machine's name and how busy it was, in numbers": "runs.load_json",
      "team mode: people's names, project names, ids and choices": "sessions.owner runs.owner team_nodes.* team_shares.* team_session_projects.* team_hidden.* team_reads.* team_pins.* team_pin_codes.* team_files.id team_files.state team_files.started_by team_files.owner team_files.recipient team_files.asked_node team_files.owner_node team_files.sha256 team_files.approved_node team_files.approved_via team_files.accepted_via team_files.recipient_node team_files.closed_by team_files.closed_why",
      "vectors, and the text index over events": "chunks.vec events_fts.*",
    };
    const known = new Set(Object.values(skipped).join(" ").split(/\s+/));
    const missing: string[] = [];
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'events_fts%'").all() as { name: string }[];
    for (const { name } of tables) {
      for (const c of db.query(`PRAGMA table_info(${name})`).all() as { name: string; type: string }[]) {
        const id = `${name}.${c.name}`;
        if (!/TEXT|BLOB/i.test(c.type) || known.has(id) || known.has(`${name}.*`) || SCANNED_COLUMNS.has(id)) continue;
        missing.push(id);
      }
    }
    expect(missing).toEqual([]);
  });

  test("finds one in every place it says it reads", () => {
    const { path, db } = freshDb();
    const value = `DB_PASSWORD=${PW}`;
    db.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;");
    for (const column of SCANNED_COLUMNS) {
      const [table, name] = column.split(".") as [string, string];
      const info = db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[];
      const row: Record<string, string | number> = { [name]: name.endsWith("_json") ? JSON.stringify({ note: value }) : value };
      for (const c of info) {
        if (c.name in row || (c.pk && c.type === "INTEGER" && info.filter((o) => o.pk).length === 1) || !(c.notnull || c.pk) || c.dflt_value !== null) continue;
        row[c.name] = c.type === "INTEGER" ? 1 : `x-${name}`;
      }
      db.query(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
    }
    db.close();
    const scan = scanStoredSecrets(path);
    expect(scan.matches).toBe(SCANNED_COLUMNS.size);
    expect(scan.records).toBe(SCANNED_COLUMNS.size);
  });

  test("a time that is no date doesn't stop it", () => {
    const { path, db } = seeded();
    db.query("UPDATE events SET ts = 1e18 WHERE seq = 1").run();
    db.close();
    expect(scanStoredSecrets(path).counts.find((c) => c.kind === "url_password")!.date).toBe("unknown");
  });

  test("counts by kind, machine and date beside an open server database, and changes nothing", () => {
    const { path, db } = seeded();
    const before = JSON.stringify(db.query("SELECT * FROM events").all());
    const scan = scanStoredSecrets(path);
    const found = Object.fromEntries(scan.counts.map((c) => [`${c.where}/${c.kind}/${c.machine}/${c.date}`, c.matches]));
    expect(found).toEqual({
      "sessions/url_password/atticpc/2026-12": 1,
      "sessions/stripe_key/atticpc/2026-12": 1,
      "sessions/credential/atticpc/2026-12": 1,
      "session titles/credential/atticpc/2026-12": 1,
      "jobs/credential/laptop/2026-12": 3,
    });
    expect(scan).toMatchObject({ matches: 7, records: 6, embedded: 1, notCleanable: 1 });
    expect(JSON.stringify(scan)).not.toContain(FRAGMENT);
    expect(JSON.stringify(db.query("SELECT * FROM events").all())).toBe(before);
    expect(scanStoredSecrets(path, { by: "day" }).counts[0]!.date).toBe("2026-12-03");
    db.close();
    expect(scanStoredSecrets(path).matches).toBe(7); // and with the server stopped
  });

  test("hub.yaml's own patterns are counted too", () => {
    const { path, db } = seeded();
    db.close();
    expect(scanStoredSecrets(path, { extraPatterns: ["walrus"] }).counts.filter((c) => c.kind === "custom")).toHaveLength(1);
  });
});

describe("cleanStoredSecrets", () => {
  test("refuses while a server has the database open, and never overwrites a backup", () => {
    const { dir, path, db } = seeded();
    const backup = join(dir, "backup.sqlite");
    expect(() => cleanStoredSecrets(path, backup)).toThrow(/stop the hub server/);
    expect(existsSync(backup)).toBe(false);
    db.close();
    writeFileSync(backup, "mine");
    expect(() => cleanStoredSecrets(path, backup)).toThrow(CleanRefused);
    expect(readFileSync(backup, "utf8")).toBe("mine");
    expect(() => cleanStoredSecrets(path, `${path}-wal`)).toThrow(/another one/);
    expect(() => cleanStoredSecrets(path, join(dir, "none", "b.sqlite"))).toThrow(/folder doesn't exist/);
    expect(scanStoredSecrets(path).matches).toBe(7);
    const old = openDb(path);
    old.query("DELETE FROM schema_migrations WHERE id LIKE '030%'").run();
    old.close();
    expect(() => cleanStoredSecrets(path, join(dir, "b2.sqlite"))).toThrow(/older version/);
    expect(existsSync(join(dir, "b2.sqlite"))).toBe(false);
  });

  test("leaves a job with an open question as it is, so a new try can still close it", () => {
    const { dir, path, db } = seeded();
    db.query("UPDATE runs SET state = 'needs_input' WHERE id = 'r000001'").run();
    db.close();
    cleanStoredSecrets(path, join(dir, "b.sqlite"));
    const after = openDb(path);
    expect((after.query("SELECT prompt FROM runs WHERE id = 'r000001'").get() as { prompt: string }).prompt).toContain(PW);
    after.close();
  });

  test("rewrites what is finished, and leaves shared files, skill changes, permissions and open requests alone", () => {
    const { dir, path, db } = seeded();
    const value = `DB_PASSWORD=${PW}`;
    const json = JSON.stringify({ note: value });
    db.exec("PRAGMA foreign_keys = OFF;");
    db.query("UPDATE runs SET access_json = ? WHERE id = 'r000001'").run(json);
    db.query("INSERT INTO file_library (id, owner, owner_token_hash, filename, size, sha256, created_at, payload) VALUES ('f1', 'atticpc', 'h', 'x.env', ?, 's', 1, ?)").run(value.length, Buffer.from(value));
    db.query("INSERT INTO skill_operations (id, node, requester, input_json, state, created_at) VALUES ('k1', 'atticpc', 'atticpc', ?, 'succeeded', 1)").run(json);
    const request = db.query("INSERT INTO service_requests (id, service, requester_node, environment, prompt, state, created_at, updated_at, expires_at) VALUES (?, 's', 'atticpc', 'e', ?, ?, 1, 1, 1)");
    request.run("open", value, "queued");
    request.run("closed", value, "delivered");
    db.query("INSERT INTO notes (id, created_at, node, text) VALUES ('n1', 1, 'atticpc', 'the walrus note')").run();
    const kept = () => {
      const at = openDb(path);
      const rows = [
        at.query("SELECT access_json AS v FROM runs WHERE id = 'r000001'").get(),
        at.query("SELECT CAST(payload AS TEXT) AS v FROM file_library").get(),
        at.query("SELECT input_json AS v FROM skill_operations").get(),
        at.query("SELECT prompt AS v FROM service_requests WHERE id = 'open'").get(),
      ];
      at.close();
      return JSON.stringify(rows);
    };
    db.close();
    const before = kept();
    expect(cleanStoredSecrets(path, join(dir, "b.sqlite"), { extraPatterns: ["walrus note"] }).left).toBe(0);
    expect(kept()).toBe(before);
    const after = openDb(path);
    expect(after.query("SELECT prompt FROM service_requests WHERE id = 'closed'").get()).toEqual({ prompt: "DB_PASSWORD=[REDACTED:credential]" });
    expect(after.query("SELECT text FROM notes").get()).toEqual({ text: "the [REDACTED:custom]" });
    after.close();
  });

  test("nobody else can write while it runs", () => {
    const { dir, path, db } = seeded();
    db.close();
    const errors: string[] = [];
    cleanStoredSecrets(path, join(dir, "b.sqlite"), {
      onProgress: () => {
        const other = new Database(path);
        try {
          other.exec("DELETE FROM notes");
          errors.push("wrote");
        } catch (err) {
          errors.push((err as Error).message);
        } finally {
          other.close();
        }
      },
    });
    expect(new Set(errors)).toEqual(new Set(["database is locked"]));
  });

  test("a clean cut off after the rows changed says so until it is run again", () => {
    const { dir, path, db } = seeded();
    db.close();
    // VACUUM is the step after the rows are replaced: make it fail.
    const original = Database.prototype.exec;
    Database.prototype.exec = function (this: Database, sql: string, ...rest: never[]) {
      if (sql === "VACUUM") throw new Error("database or disk is full");
      return original.call(this, sql, ...rest);
    } as typeof original;
    try {
      expect(() => cleanStoredSecrets(path, join(dir, "b1.sqlite"))).toThrow(CleanUnfinished);
    } finally {
      Database.prototype.exec = original;
    }
    expect(cleanWasCutOff(path)).toBe(true);
    expect(cleanStoredSecrets(path, join(dir, "b2.sqlite")).left).toBe(0);
    expect(cleanWasCutOff(path)).toBe(false);
  });

  test("killed partway, the database recovers by itself, and the documented undo works", async () => {
    const { dir, path, db } = seeded();
    const insert = db.query("INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES ('atticpc:claude:s1', ?, ?, 'tool_result', ?, 1, 1)");
    db.transaction(() => {
      for (let i = 10; i < 6010; i++) insert.run(i, DAY, `DB_PASSWORD=${PW} ${"filler ".repeat(60)}`);
    })();
    db.close();
    const backup = join(dir, "backup.sqlite");
    const code = `import { cleanStoredSecrets } from ${JSON.stringify(join(import.meta.dir, "../src/server/stored-secrets.ts"))};
      let n = 0;
      cleanStoredSecrets(${JSON.stringify(path)}, ${JSON.stringify(backup)}, { onProgress: () => { if (++n === 5) process.kill(process.pid, "SIGKILL"); } });`;
    await Bun.spawn([process.execPath, "-e", code], { stdout: "ignore", stderr: "ignore" }).exited;
    expect(existsSync(`${path}-journal`)).toBe(true); // cut off inside the rewrite
    const copy = join(dir, "restored.sqlite");
    for (const end of ["", "-journal"]) copyFileSync(path + end, copy + end);
    const recovered = openDb(copy);
    expect(recovered.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    recovered.close();
    expect(scanStoredSecrets(copy).matches).toBe(6007);
    // docs/stored-secrets.md, "To undo it"
    for (const end of ["-wal", "-shm", "-journal", ".clean-unfinished"]) rmSync(path + end, { force: true });
    copyFileSync(backup, path);
    const undone = openDb(path);
    expect(undone.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    undone.close();
    expect(scanStoredSecrets(path).matches).toBe(6007);
  });

  test("replaces the values everywhere in the file, keeps a copy, and queues new vectors", () => {
    const { dir, path, db } = seeded();
    db.close();
    const backup = join(dir, "backup.sqlite");
    const result = cleanStoredSecrets(path, backup);
    expect(result).toMatchObject({ matches: 7, notCleanable: 1, left: 0 });

    expect(statSync(backup).mode & 0o077).toBe(0);
    expect(scanStoredSecrets(backup).matches).toBe(7);

    // Not in freed pages or index leftovers either (the index folds case). The queued job keeps its own.
    const raw = readFileSync(path).toString("latin1").toLowerCase();
    expect(raw.split(FRAGMENT.toLowerCase()).length - 1).toBe(1);
    expect(existsSync(`${path}-journal`)).toBe(false);
    const after = openDb(path);
    const texts = after.query("SELECT text FROM events ORDER BY seq").all() as { text: string }[];
    expect(texts[0]!.text).toBe("please connect the walrus service with postgres://app:[REDACTED:url_password]@db/app and check that it answers");
    expect(texts[1]!.text).toBe("the walrus service answers now, nothing else to do here");
    const chunk = after.query("SELECT start_pos, end_pos FROM chunks WHERE status = 'pending'").get();
    expect(chunk).toEqual({ start_pos: 0, end_pos: texts[0]!.text.length });
    const denials = after.query("SELECT denials_json AS d FROM runs WHERE id = 'r000001'").get() as { d: string };
    expect(JSON.parse(denials.d)).toEqual([{ tool: "Bash", input: "x --password [REDACTED:credential]" }]);
    // the search index follows, and the untouched message keeps its vector
    const hits = (q: string) => after.query("SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?").get(q) as { n: number };
    expect(hits(PW.toLowerCase()).n).toBe(0);
    expect(hits("walrus").n).toBe(2);
    expect(embedStats(after)).toEqual({ pending: 1, done: 1, failed: 0 });
    after.close();
  });
});

describe("hub admin secrets", () => {
  test("prints counts and never a value; a clean without --apply is a dry run", () => {
    const { dir, path, db } = seeded();
    db.close();
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
    const error = spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
    try {
      const at = ["--data", dir, "--config", join(dir, "none.yaml")];
      expect(adminCli(["secrets", "scan", ...at])).toBe(0);
      expect(adminCli(["secrets", "scan", "--json", ...at])).toBe(0);
      expect(adminCli(["secrets", "clean", ...at])).toBe(0);
      expect(adminCli(["secrets", "clean", "--apply", ...at])).toBe(2); // no backup named
      expect(scanStoredSecrets(path).matches).toBe(7);
      expect(adminCli(["secrets", "clean", "--apply", "--backup", join(dir, "b.sqlite"), ...at])).toBe(0);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    const out = lines.join("\n");
    expect(out).toContain("7 found in 6 of");
    expect(out).toContain("Dry run: nothing was changed. To replace 6 of them");
    expect(out).toContain("Replaced 6, 0 left.");
    expect(out).not.toContain(FRAGMENT);
  });
});
