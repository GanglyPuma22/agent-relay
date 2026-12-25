import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { formatShare, formatTeam } from "../src/cli/team.ts";
import { ask } from "../src/server/ask.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { offerHealthCheck } from "../src/server/health.ts";
import { createHybridRetrieve } from "../src/server/hybrid.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { search } from "../src/server/search.ts";
import { claimSkillOperation } from "../src/server/skill-ops.ts";
import { routePolicy, samePerson, syncTeam } from "../src/server/team.ts";
import type { AskResponse, RunDetail, SearchResponse, SessionShowResponse, StatusResponse, TargetsResponse, TeamInfo, TeamRead, TeamReadsResponse, TeamSession, TeamShareResponse } from "../src/shared/api.ts";

const NODES = ["ana-laptop", "ana-desktop", "ben-laptop", "cy-laptop", "stray"] as const;
type Node = (typeof NODES)[number];
/** A word that stands only in Ana's private session: wherever Ben sees it, something leaked. */
const SECRET = "zanzibar";
const fileInboxDir = mkdtempSync(join(tmpdir(), "hub-team-files-"));

function config(team = true): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: Object.fromEntries(NODES.map((n) => [n, { os: "linux", harnesses: { claude: { bin: "claude", home: "~/.claude" } } }])),
    targets: Object.fromEntries(NODES.map((n) => [`${n}:claude`, { note: n }])),
    rules: { dispatch_matrix: Object.fromEntries(NODES.map((n) => [n, ["*"]])), max_runs_per_hour: 100 },
    ...(team ? { team: { people: { ana: { nodes: ["ana-laptop", "ana-desktop"] }, ben: { nodes: ["ben-laptop"] }, cy: { nodes: ["cy-laptop"] } } } } : {}),
  });
}

interface World {
  db: ReturnType<typeof openDb>;
  tokens: Record<Node, string>;
  raw: (node: Node, path: string, init: RequestInit & { headers: Record<string, string> }) => Promise<Response>;
  call: <T = Record<string, unknown>>(node: Node, method: string, path: string, body?: unknown) => Promise<{ status: number; body: T; text: string }>;
  prompts: string[];
  /** Runs while a search waits for its embedding, or an ask for its answer. */
  during?: () => Promise<void>;
  duringModel?: () => Promise<void>;
  stop: () => void;
}

/** A server with everyone enrolled. `hub ask`'s model is a stand-in that keeps the prompts it gets. */
async function world(cfg = config(), db = freshDb(), known?: Record<Node, string>): Promise<World> {
  const prompts: string[] = [];
  let w = {} as World;
  const near = createHybridRetrieve({
    db,
    // Every stored chunk is as near as can be, so only the access rule keeps one out.
    index: { size: 1, search: () => (db.query("SELECT id AS chunkId, 0.99 AS score FROM chunks").all() as { chunkId: number; score: number }[]) },
    embedQuery: async () => {
      await w.during?.();
      return new Float32Array([1]);
    },
  });
  const model = (async (_: unknown, init: RequestInit) => {
    prompts.push(String(init.body));
    const plan = prompts.at(-1)!.includes("into search queries");
    const pick = prompts.at(-1)!.includes("You choose which passages");
    if (!plan && !pick) await w.duringModel?.();
    const content = JSON.stringify(pick ? { pick: [1, 2, 3] } : plan ? { queries: ["widget"] } : { answer: "It was the loader [1].", cited: [1], more_queries: [] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const server = createServer({
    db,
    config: cfg,
    configVersion: "v1",
    distDir: mkdtempSync(join(tmpdir(), "hub-team-dist-")),
    port: 0,
    retrieve: near,
    fileInboxDir,
    fileInboxServerRoom: () => 1e12,
    fileInboxRecipientSample: () => ({ os: "linux", disks: [{ name: "/", total: 1e12, free: 9e11 }] }),
    checkIngestStorage: () => undefined,
    ask: (req) => ask({ db, retrieve: near, targets: [{ name: "m", baseUrl: "http://model.invalid", model: "m", apiKey: "k" }], maxRounds: 1, timeoutMs: 1000, fetch: model }, req),
  });
  const base = `http://127.0.0.1:${server.port}`;
  const tokens = known ?? ({} as Record<Node, string>);
  if (!known) for (const n of NODES) {
    const { code } = createEnrollCode(db, n, ["ingest", "claim", "search", "dispatch"], 10);
    tokens[n] = ((await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux" }) })).json()) as { token: string }).token;
  }
  w = {
    db,
    tokens,
    raw: (node, path, init) => fetch(base + path, { ...init, headers: { ...init.headers, authorization: `Bearer ${tokens[node]}` } }),
    prompts,
    stop: () => server.stop(true),
    call: async (node, method, path, body) => {
      const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${tokens[node]}` }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as never };
    },
  };
  return w;
}

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "hub-team-test-"));
  mkdirSync(dir, { recursive: true });
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  return db;
}

async function ship(w: World, node: Node, id: string, repo: string | undefined, text: string, extra: Record<string, unknown> = {}) {
  const res = await w.call(node, "POST", "/v1/ingest", {
    harness: "claude",
    sessions: [{ native_id: id, kind: "main", title: `about ${id}`, cwd: `/home/me/${repo}`, cwd_norm: `/home/me/${repo}`, git_branch: "topic", repo, raw_ref: `/home/me/.claude/${id}.jsonl`, started_at: 1000, last_event_at: 2000, ...extra }],
    events: [{ session_native_id: id, seq: 1, ts: 1000, role: "user", text, orig_len: text.length, raw_pos: 1 }],
    source_health: { state: "ok" },
  });
  expect(res.status).toBe(200);
  const sid = `${node}:claude:${id}`;
  const e = w.db.query("SELECT id FROM events WHERE session_id = ?").get(sid) as { id: number };
  w.db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale) VALUES (?, ?, 0, ?, 'done', ?, ?)").run(e.id, sid, text.length, new Uint8Array([100]), 0.0099);
  return sid;
}

async function twoPeople() {
  const w = await world();
  const priv = await ship(w, "ana-laptop", "s-private", "diary", `the widget ${SECRET} plan`);
  const shared = await ship(w, "ana-laptop", "s-shared", "app", "the widget loader was fixed");
  const bens = await ship(w, "ben-laptop", "s-ben", "app", "the widget colour is teal");
  return { w, priv, shared, bens };
}

const share = (w: World, by: Node, project: string, to: string, level: string) => w.call<TeamShareResponse>(by, "POST", "/v1/team/share", { project, with: to, level });
const ids = (r: { body: SearchResponse }) => r.body.results.map((x) => x.session_id).sort();

describe("team mode keeps people apart", () => {
  test("a private session can't be reached by search, ask, show, raw or the list, and looks as if it didn't exist", async () => {
    const { w, priv, bens } = await twoPeople();
    const missing = "ana-laptop:claude:nope";
    for (const q of ["widget", SECRET, `"${SECRET} plan"`]) {
      for (const filter of [{}, { machine: "ana-laptop" }, { repo: "diary" }, { kind: "main" }, { min_score: 0 }]) {
        const r = await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q, ...filter });
        expect(r.status).toBe(200);
        expect(r.text).not.toContain(SECRET);
        expect(ids(r).every((id) => id === bens)).toBe(true);
      }
    }
    const a = await w.call<AskResponse>("ben-laptop", "POST", "/v1/ask", { q: "what is the widget plan?" });
    expect(a.status).toBe(200);
    expect(a.text).not.toContain(SECRET);
    // Nor did it reach the model that wrote the answer.
    expect(w.prompts.length).toBeGreaterThan(1);
    expect(w.prompts.join()).not.toContain(SECRET);
    expect(w.prompts.join()).toContain("teal");

    for (const [method, path] of [["GET", ""], ["GET", "?around=1&context=5"], ["POST", "/raw"]] as const) {
      const there = await w.call("ben-laptop", method, `/v1/sessions/${encodeURIComponent(priv)}${path}`);
      const gone = await w.call("ben-laptop", method, `/v1/sessions/${encodeURIComponent(missing)}${path}`);
      expect(there.status).toBe(404);
      expect(there.text.replaceAll(priv, "X")).toBe(gone.text.replaceAll(missing, "X"));
    }
    const list = await w.call<{ sessions: TeamSession[] }>("ben-laptop", "GET", "/v1/team/sessions");
    expect(list.body.sessions.map((s) => s.session_id)).toEqual([bens]);
    w.stop();
  });

  test("hub ask's picking of passages sees nothing private either, and what it saw of others' is logged", async () => {
    const w = await world();
    // More passages than fit in an answer, so that a model is asked to pick; the private ones fit the question best.
    for (let i = 0; i < 40; i++) await ship(w, "ana-laptop", `p${i}`, "diary", `widget plan ${SECRET} number ${i} ${"private words ".repeat(i)}`);
    for (let i = 0; i < 40; i++) await ship(w, "ben-laptop", `b${i}`, "app", `widget plan of ben, item ${"xyz".repeat(i + 1)}`);
    for (let i = 0; i < 5; i++) await ship(w, "ana-desktop", `s${i}`, "app", `widget plan shared by ana ${"uvw".repeat(i + 1)}`);
    await share(w, "ana-laptop", "app", "ben", "full");
    const a = await w.call<AskResponse>("ben-laptop", "POST", "/v1/ask", { q: "what is the widget plan?" });
    expect(a.status).toBe(200);
    const picking = w.prompts.filter((p) => p.includes("You choose which passages"));
    expect(picking).toHaveLength(1);
    expect(picking[0]).toContain("shared by ana");
    expect(w.prompts.join()).not.toContain(SECRET);
    expect(w.prompts.join()).not.toContain("private words");
    expect(a.text).not.toContain(SECRET);
    const reads = (await w.call<TeamReadsResponse>("ana-laptop", "GET", "/v1/team/reads")).body.reads;
    const seen = [0, 1, 2, 3, 4].filter((i) => w.prompts.some((p) => p.includes(`shared by ana ${"uvw".repeat(i + 1)}\\n`) || p.includes(`shared by ana ${"uvw".repeat(i + 1)}"`)));
    expect(seen.length).toBeGreaterThan(1);
    expect(reads.map((r) => [r.how, r.session_id]).sort()).toEqual(seen.map((i) => ["ask", `ana-desktop:claude:s${i}`]));
    w.stop();
  });

  test("the body can't say who is asking", async () => {
    const { w } = await twoPeople();
    const viewer = { person: "ana", node: "ana-laptop", people: '["ana"]' };
    for (const extra of [{ viewer }, { inside: ["ana-laptop:claude:s-private"], hits: 50 }, { person: "ana", owner: "ana" }, { node: "ana-laptop" }]) {
      expect((await w.call("ben-laptop", "POST", "/v1/search", { q: SECRET, ...extra })).text).not.toContain(SECRET);
      expect((await w.call("ben-laptop", "POST", "/v1/ask", { q: SECRET, ...extra })).text).not.toContain(`${SECRET} plan`);
    }
    w.stop();
  });

  test("one person's machines see all of that person's sessions", async () => {
    const { w, priv, shared } = await twoPeople();
    expect(ids(await w.call<SearchResponse>("ana-desktop", "POST", "/v1/search", { q: "widget" }))).toEqual([priv, shared]);
    expect((await w.call("ana-desktop", "GET", `/v1/sessions/${encodeURIComponent(priv)}`)).text).toContain(SECRET);
    expect((await w.call<{ reads: TeamRead[] }>("ana-laptop", "GET", "/v1/team/reads")).body.reads).toEqual([]);
    w.stop();
  });

  test("a machine that is nobody's reads nothing, and what it ships is hidden from everyone", async () => {
    const w = await world();
    const sid = await ship(w, "stray", "s1", "app", `stray ${SECRET}`);
    for (const [m, p, b] of [["POST", "/v1/search", { q: SECRET }], ["POST", "/v1/ask", { q: SECRET }], ["GET", `/v1/sessions/${encodeURIComponent(sid)}`], ["GET", "/v1/status"], ["GET", "/v1/team"]] as const) {
      const r = await w.call("stray", m, p, b);
      expect([r.status, r.body.error]).toEqual([403, "no_person"]);
    }
    for (const n of ["ana-laptop", "ben-laptop"] as const) expect((await w.call(n, "POST", "/v1/search", { q: SECRET })).body.results).toEqual([]);
    w.stop();
  });
});

describe("sharing a project", () => {
  test("summary shows that a session exists and none of its text", async () => {
    const { w, shared, bens } = await twoPeople();
    expect((await share(w, "ana-laptop", "app", "ben", "summary")).body).toMatchObject({ applied: true, sessions: 1, folders: ["ana-laptop:/home/me/app"] });
    // Not even that a word stands in it.
    expect(ids(await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "loader" }))).not.toContain(shared);
    const show = await w.call<SessionShowResponse>("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`);
    expect(show.body).toMatchObject({ shared: "summary", events: [], session: { title: "about s-shared", repo: "app", cwd: null, cwd_norm: null, raw_ref: null, git_branch: null } });
    expect(show.text).not.toContain("/home/me");
    expect((await w.call("ben-laptop", "POST", `/v1/sessions/${encodeURIComponent(shared)}/raw`)).status).toBe(403);
    const list = await w.call<{ sessions: TeamSession[] }>("ben-laptop", "GET", "/v1/team/sessions?person=ana");
    expect(list.body.sessions).toEqual([{ session_id: shared, owner: "ana", project: "app", title: "about s-shared", machine: "ana-laptop", harness: "claude", started_at: 1000, last_event_at: 2000, access: "summary" }]);
    // And only for Ben.
    expect((await w.call("cy-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).status).toBe(404);
    expect((await w.call<{ sessions: TeamSession[] }>("ben-laptop", "GET", "/v1/team/sessions")).body.sessions.map((s) => s.session_id).sort()).toEqual([shared, bens]);
    w.stop();
  });

  test("full opens that project's text to that person, now and for later sessions, until it's taken back", async () => {
    const { w, priv, shared } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    const later = await ship(w, "ana-desktop", "s-later", "app", "the widget loader broke again");
    const found = await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "loader" });
    expect(ids(found)).toEqual(expect.arrayContaining([shared, later]));
    expect(ids(found)).not.toContain(priv);
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).text).toContain("the widget loader was fixed");
    expect((await w.call("ben-laptop", "POST", "/v1/ask", { q: "what broke in the loader?" })).status).toBe(200);
    expect(w.prompts.join()).toContain("the widget loader was fixed");
    expect((await w.call("cy-laptop", "POST", "/v1/search", { q: "loader" })).body.results).toEqual([]);

    // Not the original: the file on Ana's machine can hold what Hub hasn't been told yet, like a move into a private project.
    const refused = await w.call("ben-laptop", "POST", `/v1/sessions/${encodeURIComponent(shared)}/raw`);
    expect([refused.status, refused.text]).toEqual([403, expect.stringContaining("raw_is_the_owners")]);
    expect((await w.call("cy-laptop", "POST", `/v1/sessions/${encodeURIComponent(shared)}/raw`)).status).toBe(404);
    const fetched = await w.call<{ id: string }>("ana-desktop", "POST", `/v1/sessions/${encodeURIComponent(shared)}/raw`);
    expect(fetched.status).toBe(201);
    const claim = await w.call<{ fetch: { id: string } }>("ana-laptop", "GET", "/v1/jobs/claim");
    expect(claim.body.fetch.id).toBe(fetched.body.id);
    await w.call("ana-laptop", "POST", `/v1/fetches/${fetched.body.id}/finish`, { content: "the original", bytes: 12 });
    expect((await w.call("ana-desktop", "GET", `/v1/fetches/${fetched.body.id}`)).text).toContain("the original");
    // One that Ben asked for on an older build, before this rule.
    w.db.query("UPDATE raw_fetches SET requester = 'ben-laptop' WHERE id = ?").run(fetched.body.id);
    for (const other of ["ben-laptop", "cy-laptop"] as const) expect((await w.call(other, "GET", `/v1/fetches/${fetched.body.id}`)).status).toBe(404);
    // Ana's laptop is Ben's now. What she shipped from it stays hers to read here; the files on it don't.
    w.db.query("UPDATE team_nodes SET person = 'ben' WHERE node = 'ana-laptop'").run();
    for (const who of ["ana-desktop", "ben-laptop"] as const) expect((await w.call(who, "POST", `/v1/sessions/${encodeURIComponent(shared)}/raw`)).status).toBe(403);
    expect((await w.call("ana-desktop", "GET", `/v1/fetches/${fetched.body.id}`)).status).toBe(404);
    expect((await w.call("ana-desktop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).text).toContain("the widget loader was fixed");
    w.db.query("UPDATE team_nodes SET person = 'ana' WHERE node = 'ana-laptop'").run();

    expect((await w.call("ana-desktop", "POST", "/v1/team/unshare", { project: "app" })).body).toEqual({ removed: 1 });
    expect(ids(await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "loader" }))).not.toContain(shared);
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).status).toBe(404);
    w.stop();
  });

  test("only the owner shares: Ben sharing the same project name shares his own sessions", async () => {
    const { w, shared, bens } = await twoPeople();
    await share(w, "ben-laptop", "app", "everyone", "full");
    expect(ids(await w.call<SearchResponse>("cy-laptop", "POST", "/v1/search", { q: "widget" }))).toEqual([bens]);
    expect((await w.call("cy-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).status).toBe(404);
    // Nor can he take back or hide what is Ana's.
    await share(w, "ana-laptop", "app", "cy", "full");
    expect((await w.call("ben-laptop", "POST", "/v1/team/unshare", { project: "app", with: "cy" })).body).toEqual({ removed: 0 });
    expect((await w.call("ben-laptop", "POST", "/v1/team/hide", { session_id: shared })).status).toBe(404);
    expect((await w.call("cy-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).status).toBe(200);
    w.stop();
  });

  test("a dry run says what it would cover and shares nothing; a wrong name or level is refused", async () => {
    const { w, shared } = await twoPeople();
    const dry = await w.call<TeamShareResponse>("ana-laptop", "POST", "/v1/team/share", { project: "app", with: "ben", level: "full", dry_run: true });
    expect(dry.body).toMatchObject({ applied: false, sessions: 1 });
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).status).toBe(404);
    expect((await share(w, "ana-laptop", "app", "dave", "full")).status).toBe(404);
    expect((await share(w, "ana-laptop", "app", "ana", "full")).status).toBe(400);
    expect((await share(w, "ana-laptop", "app", "ben", "hidden")).status).toBe(400);
    w.stop();
  });

  test("one session, and its sub-agents, can be kept private in a shared project", async () => {
    const { w, shared } = await twoPeople();
    const child = await ship(w, "ana-laptop", "s-child", "app", "loader sub-agent", { kind: "subagent", parent_id: "s-shared" });
    await share(w, "ana-laptop", "app", "ben", "full");
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(child)}`)).status).toBe(200);
    await w.call("ana-laptop", "POST", "/v1/team/hide", { session_id: shared });
    for (const id of [shared, child]) expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(id)}`)).status).toBe(404);
    expect(ids(await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "loader" })).some((id) => id.startsWith("ana"))).toBe(false);
    expect((await w.call<TeamInfo>("ana-laptop", "GET", "/v1/team")).body).toMatchObject({ person: "ana", hidden: [shared], given: [{ project: "app", shared_with: "ben", level: "full" }] });
    await w.call("ana-laptop", "POST", "/v1/team/hide", { session_id: shared, hidden: false });
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`)).status).toBe(200);
    w.stop();
  });

  test("a session with no project can't be shared by accident", async () => {
    const { w } = await twoPeople();
    const loose = await ship(w, "ana-laptop", "s-loose", undefined, "loader notes");
    await share(w, "ana-laptop", "app", "everyone", "full");
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(loose)}`)).status).toBe(404);
    w.stop();
  });

  test("the owner sees who read what, and how; the reader doesn't see others' reads", async () => {
    const { w, shared } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    const at = `/v1/sessions/${encodeURIComponent(shared)}`;
    await w.call("ben-laptop", "POST", "/v1/search", { q: "loader" });
    await w.call("ben-laptop", "POST", "/v1/ask", { q: "what about the loader?" });
    await w.call("ben-laptop", "GET", at);
    const reads = (await w.call<{ reads: TeamRead[] }>("ana-desktop", "GET", "/v1/team/reads")).body.reads;
    expect(reads.map((r) => r.how).reverse()).toEqual(["search", "ask", "show"]);
    expect(reads.every((r) => r.reader === "ben" && r.reader_node === "ben-laptop" && r.session_id === shared)).toBe(true);
    expect((await w.call<{ reads: TeamRead[] }>("ben-laptop", "GET", "/v1/team/reads")).body.reads).toEqual([]);
    // A read that can't be logged isn't answered.
    w.db.exec("ALTER TABLE team_reads RENAME TO gone");
    expect((await w.call("ben-laptop", "GET", at)).status).toBe(500);
    expect((await w.call("ben-laptop", "POST", "/v1/search", { q: "loader" })).text).not.toContain("fixed");
    w.stop();
  });

  test("the order of someone's own results doesn't tell what stands in sessions they can't see", async () => {
    // Ben guesses the next word of Ana's private text: he ships one session per guess and looks whether
    // one ranks differently because its words are less rare on the whole server.
    const guesses = ["eagle", "falcon", "heron", "osprey", "xqzt", "vvkp"];
    const order = async (private_: string[]) => {
      const w = await world();
      for (const [i, text] of private_.entries()) await ship(w, "ana-laptop", `p${i}`, "diary", text);
      for (const g of guesses) await ship(w, "ben-laptop", `g-${g}`, "guess", `codename ${g}`);
      const out = [];
      for (const q of [guesses.map((g) => `"codename ${g}"`).join(" "), guesses.join(" "), "codename falcon"]) {
        for (const min_score of [1, 0]) {
          const r = await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q, limit: 50, min_score });
          out.push(r.body.results.map((x) => [x.session_id, x.score]));
        }
      }
      w.stop();
      return out;
    };
    const without = await order([]);
    expect(without[0]).toHaveLength(guesses.length);
    expect(await order(["codename falcon closes on friday", "falcon falcon falcon", ...Array.from({ length: 30 }, (_, i) => `codename falcon ${i}`)])).toEqual(without);
  });

  test("words that are rare among what the asker may read count for more", async () => {
    const w = await world();
    for (let i = 0; i < 8; i++) await ship(w, "ben-laptop", `c${i}`, "app", `the build passed ${i}`);
    const rare = await ship(w, "ben-laptop", "rare", "app", "the quokka module");
    const r = await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "build quokka", min_score: 1 });
    expect(r.body.results[0]!.session_id).toBe(rare);
    w.stop();
  });

  test("hiding a session covers every sub-agent below it, and an approval reviewer's copy is never shared", async () => {
    const { w, shared } = await twoPeople();
    const child = await ship(w, "ana-laptop", "k1", "app", "loader child", { kind: "subagent", parent_id: "s-shared" });
    const grandchild = await ship(w, "ana-laptop", "k2", "app", "loader grandchild", { kind: "subagent", parent_id: "k1" });
    const guardian = await ship(w, "ana-laptop", "k3", "app", "loader transcript copy", { kind: "guardian" });
    await share(w, "ana-laptop", "app", "ben", "full");
    const status = async (id: string) => (await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(id)}`)).status;
    expect(await Promise.all([shared, child, grandchild, guardian].map(status))).toEqual([200, 200, 200, 404]);
    await w.call("ana-laptop", "POST", "/v1/team/hide", { session_id: shared });
    // One that comes later too.
    const late = await ship(w, "ana-laptop", "k4", "app", "loader late", { kind: "subagent", parent_id: "k2" });
    expect(await Promise.all([shared, child, grandchild, late].map(status))).toEqual([404, 404, 404, 404]);
    expect((await w.call("ben-laptop", "POST", "/v1/search", { q: "loader", kind: "guardian" })).body.results).toEqual([]);
    w.stop();
  });

  test("a private session that moves into a shared project stays private, until both are shared", async () => {
    const { w, priv } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    const move = (id: string, repo: string) => w.call("ana-laptop", "POST", "/v1/ingest", { harness: "claude", sessions: [{ native_id: id, kind: "main", repo }], events: [], source_health: { state: "ok" } });
    const status = async (id: string) => (await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(id)}`)).status;
    await move("s-private", "app");
    expect(w.db.query("SELECT repo FROM sessions WHERE id = ?").get(priv)).toEqual({ repo: "app" });
    expect(await status(priv)).toBe(404);
    await share(w, "ana-laptop", "diary", "everyone", "summary");
    expect((await w.call<SessionShowResponse>("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(priv)}`)).body.shared).toBe("summary");
    await share(w, "ana-laptop", "diary", "ben", "full");
    expect(await status(priv)).toBe(200);
    // Text from before it had any project was never in a shared one.
    const loose = await ship(w, "ana-laptop", "s-loose", undefined, "loose");
    await move("s-loose", "app");
    expect(await status(loose)).toBe(404);
    // Found first, with its project and text to follow: that's how a backfill comes in.
    await w.call("ana-laptop", "POST", "/v1/ingest", { harness: "claude", sessions: [{ native_id: "s-found", kind: "main", title: "t" }], events: [], source_health: { state: "ok" }, discovery: { processed: 1, total: 1, unresolved: 0, complete: true } });
    await ship(w, "ana-laptop", "s-found", "app", "found");
    expect(await status("ana-laptop:claude:s-found")).toBe(200);
    w.stop();
  });

  test("a session that worked in a private project and a shared one between two uploads stays private", async () => {
    const { w } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    const status = async (id: string) => (await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(id)}`)).status;
    expect(await status(await ship(w, "ana-laptop", "m1", "app", "loader", { projects: ["diary", "app"] }))).toBe(404);
    expect(await status(await ship(w, "ana-laptop", "m2", "app", "loader", { projects: ["", "app"] }))).toBe(404);
    expect(await status(await ship(w, "ana-laptop", "m3", "app", "loader", { projects: "diary" }))).toBe(404);
    expect(await status(await ship(w, "ana-laptop", "m4", "app", "loader", { projects: ["app"] }))).toBe(200);
    // Codex names a changed folder on its own, in an upload that doesn't name the session's first one.
    await w.call("ana-laptop", "POST", "/v1/ingest", { harness: "claude", sessions: [{ native_id: "m4", kind: "main", projects: ["diary"] }], events: [], source_health: { state: "ok" } });
    expect(await status("ana-laptop:claude:m4")).toBe(404);
    await share(w, "ana-laptop", "diary", "ben", "full");
    expect(await status("ana-laptop:claude:m1")).toBe(200);
    w.stop();
  });

  test("a sub-agent is shared only where the session that started it is", async () => {
    const { w } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    const child = await ship(w, "ana-laptop", "c1", "app", "loader child", { kind: "subagent", parent_id: "s-private" });
    const grandchild = await ship(w, "ana-laptop", "c2", "app", "loader grandchild", { kind: "subagent", parent_id: "c1" });
    const orphan = await ship(w, "ana-laptop", "c3", "app", "loader orphan", { kind: "subagent", parent_id: "never-seen" });
    const access = async () => Promise.all([child, grandchild, orphan].map(async (id): Promise<string> => {
      const r = await w.call<SessionShowResponse>("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(id)}`);
      return r.status === 404 ? "hidden" : (r.body.shared ?? "full");
    }));
    expect(await access()).toEqual(["hidden", "hidden", "hidden"]);
    expect(ids(await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "loader" })).filter((id) => /:c\d$/.test(id))).toEqual([]);
    await share(w, "ana-laptop", "diary", "ben", "summary");
    expect(await access()).toEqual(["summary", "summary", "hidden"]);
    await share(w, "ana-laptop", "diary", "ben", "full");
    expect(await access()).toEqual(["full", "full", "hidden"]);
    // The parent comes in later.
    await ship(w, "ana-laptop", "never-seen", "app", "loader parent");
    expect((await access())[2]).toBe("full");
    w.stop();
  });

  test("a project a session moved to while team mode was off still counts when it's switched on again", async () => {
    const { w } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    const id = "ana-laptop:claude:s-shared";
    syncTeam(w.db, config(false), 1);
    w.db.query("UPDATE sessions SET repo = 'diary' WHERE id = ?").run(id);
    syncTeam(w.db, config(), 2);
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(id)}`)).status).toBe(404);
    w.stop();
  });

  test("how near other people's sessions are doesn't change the order of someone's own", async () => {
    // Ben has more matching messages than a search weighs, some with several equally near passages.
    const order = async (ofAna: number) => {
      const w = await world();
      if (ofAna) {
        const id = await ship(w, "ana-laptop", "p", "diary", "private");
        w.db.query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale) SELECT e.id, e.session_id, n.i, n.i + 1, 'done', ?, 0.0099 FROM n, events e WHERE e.session_id = ?").run(ofAna, new Uint8Array([100]), id);
      }
      for (let i = 0; i < 230; i++) {
        const id = await ship(w, "ben-laptop", `b${i}`, "app", `note number ${i}`, { last_event_at: Date.now() - (230 - i) * 86_400_000 });
        w.db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, vec, scale) SELECT id, session_id, 0, 4, 'done', ?, 0.0099 FROM events WHERE session_id = ?").run(new Uint8Array([100]), id);
      }
      const r = await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "colour", limit: 50 });
      w.stop();
      return r.body.results.map((x) => [x.session_id, x.score]);
    };
    const alone = await order(0);
    expect(alone.length).toBeGreaterThan(10);
    // The ranking is read 2,000 passages at a time: here Ben's 460 fall in one piece, then in two.
    for (const n of [100, 1590, 1995]) expect(await order(n)).toEqual(alone);
  }, 20_000); // four servers with 230 sessions each: 5 s is close on a busy machine

  test("a page of text isn't a search in team mode", async () => {
    const { w } = await twoPeople();
    expect((await w.call("ben-laptop", "POST", "/v1/search", { q: "word ".repeat(500) })).status).toBe(400);
    expect((await w.call("ben-laptop", "POST", "/v1/search", { q: "word ".repeat(300) })).status).toBe(200);
    w.stop();
  });

  test("the same read again is counted, so it can't push another off the page; older ones are a page back", async () => {
    const { w, shared } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(shared)}`);
    await Bun.sleep(3);
    for (let i = 0; i < 5; i++) await w.call("ben-laptop", "POST", "/v1/search", { q: "loader" });
    const page = (await w.call<TeamReadsResponse>("ana-laptop", "GET", "/v1/team/reads?limit=1")).body;
    expect([page.reads.map((r) => [r.how, r.times]), page.more]).toEqual([[["search", 5]], true]);
    const back = (await w.call<TeamReadsResponse>("ana-laptop", "GET", `/v1/team/reads?limit=1&before=${page.reads[0]!.at}`)).body;
    expect([back.reads.map((r) => [r.how, r.times]), back.more]).toEqual([[["show", 1]], false]);
    w.stop();
  });

  test("a share taken back while the answer is being made: the answer isn't given", async () => {
    const { w, shared } = await twoPeople();
    await share(w, "ana-laptop", "app", "ben", "full");
    w.during = async () => void (await w.call("ana-laptop", "POST", "/v1/team/unshare", { project: "app" }));
    const s = await w.call<SearchResponse>("ben-laptop", "POST", "/v1/search", { q: "loader" });
    expect(ids(s)).not.toContain(shared);
    w.during = undefined;
    await share(w, "ana-laptop", "app", "ben", "full");
    w.duringModel = async () => void (await w.call("ana-laptop", "POST", "/v1/team/unshare", { project: "app" }));
    const a = await w.call("ben-laptop", "POST", "/v1/ask", { q: "what about the loader?" });
    expect([a.status, a.body.error]).toEqual([409, "sharing_changed"]);
    w.stop();
  });
});

describe("jobs in team mode", () => {
  const job = (to: Node, prompt = `do the ${SECRET} thing`) => ({ to: `${to}:claude`, prompt, profile: "read" });

  test("a job runs on the sender's own machines only", async () => {
    const w = await world();
    expect((await w.call("ana-laptop", "POST", "/v1/runs", job("ana-desktop"))).status).toBe(201);
    expect((await w.call("ben-laptop", "POST", "/v1/runs", job("ana-desktop"))).status).toBe(403);
    expect((await w.call<TargetsResponse>("ben-laptop", "GET", "/v1/targets")).body.targets.map((t) => t.target)).toEqual(["ben-laptop:claude"]);
    // The database refuses it too, whatever path it came by.
    expect(() => w.db.query("INSERT INTO runs (id, requester, target_node, harness, profile, title, prompt, state, created_at, timeout_seconds) VALUES ('rzzzzzz','ben-laptop','ana-laptop','claude','read','t','p','queued',1,60)").run()).toThrow(/own machines/);
    w.stop();
  });

  /** Both people have the repo, Ben's laptop is idle, and Ana's machines have a fallback on it in hub.yaml. */
  const movable = () => {
    const c = config();
    const t = (fallback: string[] = []) => ({ description: "Claude", tiers: { top: ["opus", "opus-old"] }, fallback });
    return hubConfigSchema.parse({
      ...c,
      targets: { "ana-laptop:claude": t(["ben-laptop:claude", "ana-desktop:claude"]), "ana-desktop:claude": t(["ben-laptop:claude"]), "ben-laptop:claude": t(["ana-desktop:claude"]), "cy-laptop:claude": t() },
      repos: { app: { policy: "worktree", paths: { "ana-laptop": "/a/app", "ana-desktop": "/a/app", "ben-laptop": "/b/app" } }, bens: { policy: "worktree", paths: { "ben-laptop": "/b/x" } } },
      rules: { ...c.rules, host_run_capacity: { "ana-laptop": 1, "ana-desktop": 1, "ben-laptop": 3 } },
    });
  };

  test("a movable job, its fallback and its retry stay on the sender's own machines", async () => {
    const w = await world(movable());
    const app = (to: Node, prompt: string) => ({ to: `${to}:claude`, prompt, profile: "read", repo: "app", base: "origin/HEAD" });
    expect((await w.call("ana-laptop", "POST", "/v1/runs", app("ben-laptop", "x"))).status).toBe(403);
    const at = (id: string) => w.db.query("SELECT target_node AS node, model, rerouted_to AS next FROM runs WHERE id = ?").get(id) as { node: string; model: string; next: string | null };
    const fail = async (node: Node, id: string, kind: string) => {
      w.db.query("UPDATE nodes SET last_seen_at = ?").run(Date.now());
      expect((await w.call<{ job: { id: string } }>(node, "GET", "/v1/jobs/claim?base=1")).body.job?.id).toBe(id);
      expect((await w.call(node, "POST", `/v1/runs/${id}/start`, {})).status).toBe(200);
      expect((await w.call(node, "POST", `/v1/runs/${id}/finish`, { state: "failed", error_kind: kind, error: "no" })).status).toBe(200);
      return at(id).next;
    };
    // Its model is gone: the next one, on the same machine. Then the limit: past Ben's, to Ana's other one. Then nowhere.
    const first = (await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", app("ana-laptop", "work"))).body.id;
    const second = (await fail("ana-laptop", first, "model"))!;
    expect(at(second)).toMatchObject({ node: "ana-laptop", model: "opus-old" });
    const third = await fail("ana-laptop", second, "rate_limit");
    // Usage limits are per person, so Ana's other Claude is used up too.
    expect(third).toBeNull();
    expect(w.db.query("SELECT COUNT(*) AS n FROM runs WHERE target_node = 'ben-laptop'").get()).toEqual({ n: 0 });
    // Sent while the limit lasts: never to Ben's either.
    const late = (await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", app("ana-laptop", "more"))).body;
    expect(late.target_node).toBe("ana-laptop");
    w.stop();
  });

  test("how busy machines are, the suggestion and the repos cover the caller's own machines only", async () => {
    const w = await world(movable());
    const targets = async (n: Node) => (await w.call<TargetsResponse>(n, "GET", "/v1/targets"));
    w.db.query("UPDATE nodes SET last_seen_at = ?").run(Date.now());
    // Ana's laptop is busy; Ben's has the most room of all, and she never hears of it.
    await w.call("ana-laptop", "POST", "/v1/runs", job("ana-laptop", "fill"));
    const ana = await targets("ana-laptop");
    expect(ana.body.targets.map((t) => [t.target, t.load?.hub_jobs, t.fallback])).toEqual([["ana-desktop:claude", 0, []], ["ana-laptop:claude", 1, ["ana-desktop:claude"]]]);
    expect(ana.body.suggested?.target).toBe("ana-desktop:claude");
    expect(ana.body.repos).toEqual([{ name: "app", policy: "worktree", nodes: ["ana-desktop", "ana-laptop"] }]);
    expect(ana.text).not.toMatch(/ben|cy-/);
    const ben = await targets("ben-laptop");
    expect(ben.body.suggested?.target).toBe("ben-laptop:claude");
    expect(ben.body.repos?.map((r) => [r.name, r.nodes])).toEqual([["app", ["ben-laptop"]], ["bens", ["ben-laptop"]]]);
    expect(ben.text).not.toMatch(/ana|cy-/);
    // All of Ana's are full: no suggestion, and still nothing about Ben.
    await w.call("ana-laptop", "POST", "/v1/runs", job("ana-desktop", "fill too"));
    const full = await targets("ana-desktop");
    expect(full.body.suggested).toBeNull();
    expect(full.text).not.toMatch(/ben|cy-/);
    const refused = await w.call("ana-laptop", "POST", "/v1/runs", job("ana-desktop", "one more"));
    expect([refused.status, /ben|cy-/.test(refused.text)]).toEqual([429, false]);
    w.stop();
  });

  test("two people's machines can't be one computer", () => {
    const c = config();
    const shared = { ...c, nodes: { ...c.nodes, "ana-laptop": { ...c.nodes["ana-laptop"], physical_host: "Box" }, "ben-laptop": { ...c.nodes["ben-laptop"], physical_host: "Box" } } };
    expect(() => hubConfigSchema.parse(shared)).toThrow("a computer belongs to one person");
    expect(() => hubConfigSchema.parse({ ...shared, team: undefined })).not.toThrow();
    const nobodys = { ...c, nodes: { ...c.nodes, "ana-laptop": { ...c.nodes["ana-laptop"], physical_host: "Box" }, stray: { ...c.nodes.stray, physical_host: "Box" } } };
    expect(() => hubConfigSchema.parse(nobodys)).toThrow("is on the same computer as ana's");
  });

  test("a machine that goes to someone else takes no job with it: no retry, no fallback, no joining, no finish that fails", async () => {
    const before = movable();
    const after = hubConfigSchema.parse({ ...before, team: { people: { ana: { nodes: ["ana-desktop"] }, ben: { nodes: ["ben-laptop", "ana-laptop"] }, cy: { nodes: ["cy-laptop"] } } } });
    for (const [on, kind] of [["ana-desktop", "rate_limit"], ["ana-laptop", "rate_limit"], ["ana-laptop", "model"], ["ana-desktop", "model"]] as const) {
      const db = freshDb();
      let w = await world(before, db);
      const sent = { to: `${on}:claude`, prompt: SECRET, profile: "read", request_id: "request-id-of-ana", join_active: true };
      const id = (await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", sent)).body.id;
      db.query("UPDATE runs SET state = 'running', started_at = 1, lease_until = ?, notify = 'openclaw:5', notify_node = 'ana-desktop', notify_state = 'pending' WHERE id = ?").run(Date.now() + 60_000, id);
      w.stop();
      w = await world(after, db);
      db.query("UPDATE nodes SET last_seen_at = ?").run(Date.now());
      // Only where the machine it runs on is the one that went.
      const cancelled = db.query("SELECT cancel_requested_at IS NOT NULL AS c FROM runs WHERE id = ?").get(id) as { c: number };
      expect([on, cancelled.c]).toEqual([on, on === "ana-laptop" ? 1 : 0]);
      // Ben sends the same words from what was Ana's laptop: his own job, and nothing of hers in the answer.
      const again = await w.call("ana-laptop", "POST", "/v1/runs", { ...sent, to: "ben-laptop:claude" });
      expect([again.status, again.body.error]).toEqual([409, "request_id_used"]);
      expect((await w.call("ana-laptop", "GET", "/v1/runs/by-request/request-id-of-ana")).status).toBe(404);
      const his = await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", { ...sent, to: "ben-laptop:claude", request_id: undefined });
      expect([his.status, his.body.target_node, his.text.includes(id)]).toEqual([201, "ben-laptop", false]);
      expect([on, kind, (await w.call(on, "POST", `/v1/runs/${id}/finish`, { state: "failed", error_kind: kind, error: "no" })).status]).toEqual([on, kind, 200]);
      expect(db.query("SELECT id FROM runs WHERE id NOT IN (?, ?)").all(id, his.body.id)).toEqual([]);
      w.stop();
    }
  });

  test("someone else's run can't be listed, read, answered, cancelled or probed", async () => {
    const w = await world();
    const run = (await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", job("ana-desktop"))).body;
    expect(run.id).toMatch(/^r/);
    expect((await w.call<{ runs: unknown[] }>("ben-laptop", "GET", "/v1/runs?state=all&node=ana-desktop")).body.runs).toEqual([]);
    expect((await w.call<{ runs: unknown[] }>("ana-desktop", "GET", "/v1/runs")).body.runs).toHaveLength(1);
    for (const [m, p, b] of [["GET", ""], ["GET", "/log"], ["POST", "/cancel"], ["POST", "/reply", { prompt: "x" }], ["POST", "/relaunch", { by_person: true }], ["POST", "/dismiss", { by_person: true }], ["POST", "/approve", { allow: true }]] as const) {
      const r = await w.call("ben-laptop", m, `/v1/runs/${run.id}${p}`, b);
      expect([p, r.status, r.body.error]).toEqual([p, 404, "run_not_found"]);
    }
    expect((await w.call("ben-laptop", "POST", "/v1/runs/threads", { ids: [run.id] })).body).toEqual({ threads: { [run.id]: null } });
    expect((await w.call<RunDetail>("ana-laptop", "GET", `/v1/runs/${run.id}`)).body.state).toBe("queued");
    // Its own machine gets it, and nobody else's does.
    expect((await w.call("ben-laptop", "GET", "/v1/jobs/claim")).body).toEqual({ job: null });
    expect((await w.call<{ job: { id: string } }>("ana-desktop", "GET", "/v1/jobs/claim")).body.job.id).toBe(run.id);
    w.stop();
  });

  test("one person's jobs, prompts and usage limits don't show in another's", async () => {
    const w = await world();
    const run = (await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", job("ana-desktop", "same words"))).body;
    const mine = (await w.call<RunDetail>("ben-laptop", "POST", "/v1/runs", job("ben-laptop", "same words"))).body;
    // Ben's job was dropped, and Ana sent the same prompt later.
    w.db.query("UPDATE runs SET state = 'expired', error_kind = 'expired', created_at = 1 WHERE id = ?").run(mine.id);
    w.db.query("INSERT INTO dropped_runs (run_id, dropped_at, reason) VALUES (?, 2, 'waited')").run(mine.id);
    const dropped = await w.call<{ dropped: { id: string }[] }>("ben-laptop", "GET", "/v1/runs/dropped");
    expect(dropped.body.dropped.map((d) => d.id)).toEqual([mine.id]);
    expect(dropped.text).not.toContain(run.id);
    expect((await w.call<{ dropped: unknown[] }>("ana-laptop", "GET", "/v1/runs/dropped")).body.dropped).toEqual([]);
    for (const step of ["reserve", "close", "release"]) {
      const r = await w.call("ben-laptop", "POST", `/v1/runs/threads/${step}`, { id: run.id, last_run_id: run.id, close_token: "0".repeat(32) });
      const none = await w.call("ben-laptop", "POST", `/v1/runs/threads/${step}`, { id: "rzzzzzz", last_run_id: "rzzzzzz", close_token: "0".repeat(32) });
      expect([step, r.status, r.text.replaceAll(run.id, "X")]).toEqual([step, 404, none.text.replaceAll("rzzzzzz", "X")]);
    }
    // Ben reports that his account is used up: Ana's isn't.
    await w.call("ben-laptop", "POST", "/v1/ingest", { harness: "claude", sessions: [], events: [], source_health: { state: "ok" }, quota: [{ window: "5h", used_pct: 100, resets_at: Date.now() + 3_600_000, observed_at: Date.now() }] });
    const pools = (n: Node) => w.call<TargetsResponse>(n, "GET", "/v1/targets").then((r) => r.body.targets.map((t) => [t.pool, t.pool_state]));
    expect(await pools("ana-laptop")).toEqual([["ana.claude", "ok"], ["ana.claude", "ok"]]);
    const unknown = await w.call("ben-laptop", "POST", "/v1/runs", { to: "nope:claude", prompt: "p", profile: "read" });
    expect(unknown.status).toBe(404);
    expect(unknown.text).not.toContain("ana-");
    w.stop();
  });

  test("the weekly message's list of everyone's unfinished work isn't made", async () => {
    const w = await world();
    const run = (await w.call<RunDetail>("ana-laptop", "POST", "/v1/runs", job("ana-desktop"))).body;
    w.db.query("UPDATE runs SET state = 'needs_input', question = ?, finished_at = ? WHERE id = ?").run(SECRET, Date.now(), run.id);
    const mine = (await w.call<RunDetail>("ben-laptop", "POST", "/v1/runs", { ...job("ben-laptop", "week"), tags: ["review", "weekly"] })).body;
    w.db.query("UPDATE runs SET state = 'succeeded', final_text = 'a\nb\nc', notify = 'openclaw:5', notify_node = 'ben-laptop', notify_state = 'pending', finished_at = 1 WHERE id = ?").run(mine.id);
    const claim = await w.call<{ notify: { run_id: string; unfinished: string | null } }>("ben-laptop", "GET", "/v1/jobs/claim");
    expect(claim.body.notify).toMatchObject({ run_id: mine.id, unfinished: null });
    expect(claim.text).not.toContain(SECRET);
    w.stop();
  });

  test("status names only the caller's own machines", async () => {
    const { w } = await twoPeople();
    const s = (await w.call<StatusResponse>("ben-laptop", "GET", "/v1/status")).body;
    expect(s.nodes.map((n) => n.name)).toEqual(["ben-laptop"]);
    expect(s.sources.map((x) => x.node)).toEqual(["ben-laptop"]);
    w.stop();
  });
});

describe("every route has a rule", () => {
  test("what isn't person-aware is refused, not answered", async () => {
    const { w } = await twoPeople();
    for (const [m, p] of [
      ["GET", "/v1/sessions"], ["POST", "/v1/work/status"], ["GET", "/v1/report"], ["GET", "/v1/notes"], ["POST", "/v1/notes"], ["GET", "/v1/unfinished"],
      ["GET", "/v1/health"], ["POST", "/v1/health/run"], ["GET", "/v1/quota"], ["POST", "/v1/quota/claude"], ["GET", "/v1/query-results"], ["GET", "/v1/services"],
      ["POST", "/v1/skill-ops"], ["GET", "/v1/skill-ops/abcdefgh"], ["POST", "/v1/skill-ops/abcdefgh/finish"], ["GET", "/v1/machine-status"], ["GET", "/v1/machine-status/stream"], ["GET", "/v1/not-a-route"],
    ] as const) {
      const r = await w.call("ben-laptop", m, p, m === "POST" ? {} : undefined);
      expect([p, r.status, r.body.error]).toEqual([p, 403, "not_in_team_mode"]);
    }
    w.stop();
  });

  test("the paths in http.ts are the ones the policy was written for: a new one is refused until someone decides", () => {
    const src = readFileSync(join(import.meta.dir, "../src/server/http.ts"), "utf8");
    const literal = [...src.matchAll(/pathname(?: ===|\.startsWith\()\s?"(\/[^"]*)"/g)].map((m) => m[1]!);
    const known = [
      "/healthz", "/status", "/status/", "/v1/ask", "/v1/config", "/v1/dist/", "/v1/enroll", "/v1/files", "/v1/files/library", "/v1/files/outbox", "/v1/health", "/v1/health/run",
      "/v1/heartbeat", "/v1/ingest", "/v1/jobs/claim", "/v1/machine-status", "/v1/machine-status/stream", "/v1/notes", "/v1/query-results", "/v1/query-results/", "/v1/quota",
      "/v1/report", "/v1/route", "/v1/runs", "/v1/runs/dropped", "/v1/runs/threads", "/v1/runs/threads/close", "/v1/runs/threads/release", "/v1/runs/threads/reserve", "/v1/search",
      "/v1/services", "/v1/sessions", "/v1/sessions/", "/v1/skill-ops", "/v1/status", "/v1/targets", "/v1/team", "/v1/team/", "/v1/team/files", "/v1/team/files/", "/v1/team/files/ask", "/v1/team/files/offer", "/v1/unfinished", "/v1/work/folders", "/v1/work/status",
    ];
    // Adding a path here means: its handler was read, and team.ts POLICIES says what it may answer.
    expect([...new Set(literal)].sort()).toEqual(known);
    expect(routePolicy("GET", "/v1/anything-new")).toBe("refused");
    expect(routePolicy("DELETE", "/v1/sessions/x")).toBe("refused");
    expect(routePolicy("GET", "/v1/sessions/x/raw")).toBe("refused");
  });

  test("a search that doesn't say who is asking fails instead of answering", async () => {
    const { w } = await twoPeople();
    expect(() => search(w.db, { q: "widget" })).toThrow(/without a viewer/);
    w.stop();
  });
});

describe("nothing but reading goes from one person to another", () => {
  const files = (team = true): HubConfig => ({
    ...config(team),
    file_inbox: { allow: [{ from: "ana-laptop", to: "ben-laptop" }, { from: "ana-laptop", to: "ana-desktop" }] },
    file_library: { members: ["ana-laptop", "ana-desktop", "ben-laptop"] },
  });
  const send = (w: World, from: Node, to: Node) =>
    w.raw(from, "/v1/files", { method: "POST", headers: { "x-hub-file-recipient": to, "x-hub-file-name": encodeURIComponent("a.txt"), "content-type": "application/octet-stream" }, body: SECRET });
  const list = async (w: World, node: Node, path = "/v1/files") => (await w.call<{ files: { id: string }[] }>(node, "GET", path)).body.files?.map((f) => f.id);

  test("files go between one person's machines only, whatever hub.yaml lists", async () => {
    // Without team mode the route works; the file still waits when team mode comes on.
    const db = freshDb();
    const off = await world(files(false), db);
    const queued = await send(off, "ana-laptop", "ben-laptop");
    expect(queued.status).toBe(201);
    const { id } = (await queued.json()) as { id: string };
    expect(await list(off, "ben-laptop")).toEqual([id]);
    const put = await off.raw("ana-laptop", "/v1/files/library", { method: "POST", headers: { "x-hub-file-name": encodeURIComponent("b.txt"), "content-type": "application/octet-stream" }, body: SECRET });
    const shared = ((await put.json()) as { id: string }).id;
    expect(await list(off, "ben-laptop", "/v1/files/library")).toEqual([shared]);
    off.stop();

    const on = await world(files(), db, off.tokens);
    const refused = await send(on, "ana-laptop", "ben-laptop");
    expect([refused.status, await refused.json()]).toEqual([403, { error: "file_between_people" }]);
    expect(await list(on, "ben-laptop")).toEqual([]);
    for (const path of [`/v1/files/${id}`, `/v1/files/${id}/content`, `/v1/files/library/${shared}`, `/v1/files/library/${shared}/content`]) expect([path, (await on.call("ben-laptop", "GET", path)).status]).toEqual([path, 404]);
    expect((await on.call("ben-laptop", "POST", `/v1/files/${id}/receipt`)).status).toBe(404);
    expect(await list(on, "ben-laptop", "/v1/files/library")).toEqual([]);
    // Ana's own machines keep all of it.
    expect(await list(on, "ana-desktop", "/v1/files/library")).toEqual([shared]);
    expect((await send(on, "ana-laptop", "ana-desktop")).status).toBe(201);
    expect(await list(on, "ana-desktop")).toHaveLength(1);
    expect((await on.call("ana-laptop", "DELETE", `/v1/files/${id}`)).status).toBe(204);
    on.stop();
  });

  test("two machines that are nobody's aren't one person's", () => {
    expect(samePerson(config(), "stray", "stray")).toBe(false);
    expect(samePerson(config(false), "stray", "ana-laptop")).toBe(true);
  });

  test("a skill queued before team mode isn't handed out", () => {
    const db = freshDb();
    db.query("INSERT INTO skill_operations (id, node, requester, input_json, state, created_at) VALUES ('s1', 'ben-laptop', 'ana-laptop', '{}', 'queued', 1)").run();
    expect(claimSkillOperation(db, config(), "ben-laptop", 10)).toBeNull();
    expect(claimSkillOperation(db, config(false), "ben-laptop", 10)?.requester).toBe("ana-laptop");
  });

  test("what was under way on someone else's machine when team mode comes on is stopped", async () => {
    const db = freshDb();
    const off = await world(config(false), db);
    const add = (id: string, from: Node, to: Node) =>
      db.query("INSERT INTO runs (id, requester, target_node, harness, profile, title, prompt, state, created_at, started_at, lease_until, timeout_seconds) VALUES (?, ?, ?, 'claude', 'read', 't', 'p', 'running', ?, ?, ?, 7200)").run(id, from, to, Date.now(), Date.now(), Date.now() + 60_000);
    add("raaaaaa", "ana-laptop", "ben-laptop");
    add("rbbbbbb", "ben-laptop", "ben-laptop");
    const bens = await ship(off, "ben-laptop", "s-ben", "app", "the widget colour is teal");
    expect((await off.call("ana-laptop", "POST", `/v1/sessions/${encodeURIComponent(bens)}/raw`)).status).toBe(201);
    off.stop();
    const on = await world(config(), db, off.tokens);
    expect((await on.call("ben-laptop", "POST", "/v1/heartbeat", { active_runs: ["raaaaaa", "rbbbbbb"] })).body.cancel).toEqual(["raaaaaa"]);
    expect((await on.call("ben-laptop", "GET", "/v1/jobs/claim")).body).toEqual({ job: null });
    on.stop();
  });

  test("a job isn't sent on when the machine that sent it is someone else's now", async () => {
    const targets = Object.fromEntries(Object.entries(config().targets!).map(([k, t]) => [k, { ...t, pool: k }]));
    const cfg: HubConfig = { ...config(), targets: { ...targets, "ana-desktop:claude": { ...targets["ana-desktop:claude"]!, fallback: ["ben-laptop:claude", "ana-laptop:claude"] } } };
    const moved = { ...cfg, team: { people: { ana: { nodes: ["ana-desktop"] }, ben: { nodes: ["ben-laptop", "ana-laptop"] }, cy: { nodes: ["cy-laptop"] } } } };
    for (const [after, next] of [[cfg, 1], [moved, 0]] as const) {
      const db = freshDb();
      const before = await world(cfg, db);
      const { id } = (await before.call<RunDetail>("ana-laptop", "POST", "/v1/runs", { to: "ana-desktop:claude", prompt: SECRET, profile: "read" })).body;
      expect((await before.call<{ job: { id: string } }>("ana-desktop", "GET", "/v1/jobs/claim")).body.job.id).toBe(id);
      expect((await before.call("ana-desktop", "POST", `/v1/runs/${id}/start`, {})).status).toBe(200);
      before.stop();
      const w = await world(after, db, before.tokens);
      for (const n of ["ana-laptop", "ben-laptop"] as const) await w.call(n, "POST", "/v1/heartbeat", {});
      expect((await w.call("ana-desktop", "POST", `/v1/runs/${id}/finish`, { state: "failed", error: "limit", error_kind: "rate_limit" })).status).toBe(200);
      expect(db.query("SELECT target_node FROM runs WHERE id != ?").all(id)).toHaveLength(next);
      w.stop();
    }
  });

  test("the server's health check makes no model call with a machine's login", () => {
    for (const [team, canary] of [[true, false], [false, true]] as const) {
      expect(offerHealthCheck(freshDb(), { ...config(team), health: { canary: true } }, "ben-laptop", true, 1)).toMatchObject({ harnesses: ["claude"], canary });
    }
  });

  test("hub team and hub team share say that sharing is reading and nothing more", () => {
    const t: TeamInfo = { person: "ana", people: ["ana", "ben"], machines: ["ana-laptop"], given: [], received: [], hidden: [], approvals: { way: null, pin: null }, files_waiting: 0 };
    expect(formatTeam(t).at(-2)).toMatch(/can be read, and nothing more: nobody can run a job on someone else's machine/);
    expect(formatShare({ project: "app", shared_with: "ben", level: "full", applied: false, sessions: 1, folders: [] }).join("\n")).toContain("can be read, and nothing more");
  });
});

describe("switching team mode on and off", () => {
  test("without a team: block nothing is held back, no owner is kept, and hub team says so", async () => {
    const w = await world(config(false));
    const sid = await ship(w, "ana-laptop", "s1", "diary", `the ${SECRET} plan`);
    expect((await w.call("ben-laptop", "POST", "/v1/search", { q: SECRET })).text).toContain(SECRET);
    expect((await w.call("ben-laptop", "GET", `/v1/sessions/${encodeURIComponent(sid)}`)).text).toContain(SECRET);
    expect((await w.call("ben-laptop", "GET", "/v1/report")).status).toBe(200);
    expect((await w.call("ben-laptop", "POST", "/v1/runs", { to: "ana-laptop:claude", prompt: "p", profile: "read" })).status).toBe(201);
    expect((await w.call("ben-laptop", "GET", "/v1/team")).body.error).toBe("team_mode_off");
    expect(w.db.query("SELECT DISTINCT owner FROM sessions UNION SELECT owner FROM runs").all()).toEqual([{ owner: null }]);
    w.stop();
  });

  test("what was stored before goes to its machine's owner, and stays theirs when the machine changes hands or they leave", async () => {
    const db = freshDb();
    const before = await world(config(false), db);
    const old = await ship(before, "ana-laptop", "s-old", "app", `old ${SECRET}`);
    const queued = (await before.call<RunDetail>("ben-laptop", "POST", "/v1/runs", { to: "ana-laptop:claude", prompt: SECRET, profile: "read" })).body.id;
    // One of his own whose result was to go to her machine, and one of hers that a machine of hers had taken.
    const own = (await before.call<RunDetail>("ben-laptop", "POST", "/v1/runs", { to: "ben-laptop:claude", prompt: "own", profile: "read" })).body.id;
    db.query("UPDATE runs SET notify = 'openclaw:5', notify_node = 'ana-laptop', notify_state = 'pending' WHERE id = ?").run(own);
    const taken = (await before.call<RunDetail>("ana-laptop", "POST", "/v1/runs", { to: "ben-laptop:claude", prompt: SECRET, profile: "read" })).body.id;
    db.query("UPDATE runs SET state = 'claimed', lease_until = 1 WHERE id = ?").run(taken);
    before.stop();

    const w = await world(config(), db);
    expect(db.query("SELECT state, notify_node FROM runs WHERE id = ?").get(own)).toEqual({ state: "queued", notify_node: null });
    expect(db.query("SELECT state FROM runs WHERE id = ?").get(taken)).toEqual({ state: "cancelled" });
    expect((await w.call("ben-laptop", "POST", "/v1/search", { q: SECRET })).body.results).toEqual([]);
    expect((await w.call("ana-laptop", "POST", "/v1/search", { q: SECRET })).text).toContain(SECRET);
    // Ben's job for Ana's machine was still waiting: it won't start there.
    expect(db.query("SELECT state FROM runs WHERE id = ?").get(queued)).toEqual({ state: "cancelled" });
    await share(w, "ana-laptop", "app", "everyone", "full");
    w.stop();

    const moved = config();
    moved.team!.people = { ben: { nodes: ["ana-laptop", "ben-laptop"] }, cy: { nodes: ["cy-laptop"] } };
    const after = await world(moved, db);
    // Ana has left: even what she shared is hidden, and Ben got the laptop but not her sessions.
    for (const n of ["ana-laptop", "ben-laptop", "cy-laptop"] as const) {
      expect((await after.call(n, "POST", "/v1/search", { q: SECRET })).body.results).toEqual([]);
      expect((await after.call(n, "GET", `/v1/sessions/${encodeURIComponent(old)}`)).status).toBe(404);
    }
    after.stop();
    syncTeam(db, config(false), 1);
    expect(db.query("SELECT COUNT(*) AS n FROM team_nodes").get()).toEqual({ n: 0 });
  });

  test("hub.yaml: a machine is one person's, exists, and nobody is called everyone", () => {
    const issues = (people: Record<string, unknown>) => {
      const r = hubConfigSchema.safeParse({ ...config(false), team: { people } });
      return r.success ? [] : r.error.issues.map((i) => i.message);
    };
    expect(issues({ ana: { nodes: ["ana-laptop"] } })).toEqual([]);
    expect(issues({ ana: { nodes: ["ana-laptop"] }, ben: { nodes: ["ana-laptop"] } })[0]).toContain("already ana's");
    expect(issues({ ana: { nodes: ["toaster"] } })[0]).toContain("unknown node");
    expect(issues({ everyone: { nodes: ["ana-laptop"] } })).toHaveLength(1);
    expect(issues({})).toHaveLength(1);
    expect(issues({ ana: { nodes: [] } })).toHaveLength(1);
  });
});
