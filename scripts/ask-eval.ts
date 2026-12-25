#!/usr/bin/env bun
/**
 * Measures `hub ask` on the server machine, on the real index: how often it finds the passage that
 * answers a real question, and where it loses the others. Opens the database read-only and changes
 * nothing in Hub.
 *
 *   bun scripts/ask-eval.ts pick [--limit 40]     drafts the question set from real asks (no model calls)
 *   bun scripts/ask-eval.ts score [--answers]     how many questions get an excerpt holding their phrase; with
 *                                                 --answers it also asks for real and keeps the answers to read
 *   bun scripts/ask-eval.ts why                   for each question, where its passage ranks and what cut it off
 *
 * Options: --src <dir> runs another checkout's src/ (score main and a branch with the same script),
 * --questions <file>, --data <dir>, --config <file>.
 *
 * The question set holds real questions, so it stays next to the database, never in git:
 * <data dir>/ask-eval/questions.json, [{"q": "...", "asked_at": 1766000000000, "phrases": ["..."]}].
 * A phrase is text copied from the passage that answers the question; any one of them counts. It is one
 * wording of the answer, so a miss can still be a right answer: compare versions, don't read it as a grade.
 * Each question is asked of the index as it was at `asked_at`: later messages, the asking session's answer
 * among them, are hidden. What this prints is counts and timings; answers go to files in that same folder.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

interface Question {
  q: string;
  asked_at?: number;
  phrases?: string[];
}
interface ChatBody {
  messages: { role: string; content: string }[];
  [k: string]: unknown;
}

const { values: opt, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    src: { type: "string", default: join(import.meta.dir, "..", "src") },
    questions: { type: "string" },
    data: { type: "string" },
    config: { type: "string" },
    limit: { type: "string" },
    answers: { type: "boolean", default: false },
  },
  allowPositionals: true,
  strict: true,
});

const src = resolve(opt.src);
const load = (path: string) => import(join(src, path));
const { configDir, dataDir } = await load("shared/paths.ts");
const data: string = opt.data ?? dataDir();
const evalDir = join(data, "ask-eval");
const questionsPath = opt.questions ?? join(evalDir, "questions.json");
const db = new Database(join(data, "hub.sqlite"), { readonly: true });

const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const holds = (text: string, q: Question) => q.phrases!.some((p) => flat(text).includes(flat(p)));
const quantile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;

function save(name: string, value: unknown): string {
  mkdirSync(evalDir, { recursive: true, mode: 0o700 });
  const path = join(evalDir, name);
  writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 });
  return path;
}

function readQuestions(): Question[] {
  if (!existsSync(questionsPath)) throw new Error(`no question set at ${questionsPath}: run "pick" first`);
  const questions = (JSON.parse(readFileSync(questionsPath, "utf8")) as Question[]).filter((q) => q.phrases?.length);
  if (questions.length === 0) throw new Error("no question has a phrase yet");
  return questions;
}

function pick(limit: number): void {
  if (existsSync(questionsPath)) throw new Error(`${questionsPath} exists already; move it away first`);
  const rows = db
    .query("SELECT query AS q, MIN(ts) AS asked_at, outcome FROM usage_log WHERE kind = 'ask' AND outcome <> 'no_matches' AND length(query) BETWEEN 15 AND 290 GROUP BY query ORDER BY asked_at DESC LIMIT ?")
    .all(limit) as { q: string; asked_at: number; outcome: string }[];
  console.log(`wrote ${rows.length} draft questions to ${save("questions.json", rows.map((r) => ({ ...r, phrases: [] })))}`);
}

let clock = Date.now();
/** Hides everything written since: a temporary view, on this connection only, stands in front of the table. */
function goBackTo(ts: number | undefined): void {
  clock = ts ?? Date.now();
  db.exec("DROP VIEW IF EXISTS temp.events");
  if (ts) db.exec(`CREATE TEMP VIEW events AS SELECT * FROM main.events WHERE ts < ${Number(ts)}`);
}

const planFile = () => join(evalDir, "plans.json");
const plans: Record<string, string> = existsSync(planFile()) ? JSON.parse(readFileSync(planFile(), "utf8")) : {};

/**
 * Hub's own services on this database. `onAnswer` gets the prompt meant for the answer model and replies in its
 * place; without it the model is really asked. The search plan is made once per question and kept, so every
 * version under test runs the same searches.
 */
async function services(current: () => string, onAnswer?: (prompt: string) => void) {
  const { loadConfig } = await load("config/load.ts");
  const { loadSecrets } = await load("server/secrets.ts");
  const { buildServices } = await load("server/services.ts");
  const config = loadConfig(opt.config ?? join(configDir(), "hub.yaml")).config;
  const say = (content: string) => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  const viaPlans = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/chat/completions")) return fetch(input, init);
    const body = JSON.parse(String(init?.body)) as ChatBody;
    if (!body.messages[0]!.content.includes("into search queries")) {
      if (!onAnswer) return fetch(input, init);
      onAnswer(body.messages.at(-1)!.content);
      return say(JSON.stringify({ answer: "x [1]", cited: [1], more_queries: [] }));
    }
    if (!plans[current()]) {
      const res = await fetch(input, { ...init, body: JSON.stringify({ ...body, max_tokens: 6000 }) });
      const content = res.ok ? ((await res.json()) as any).choices?.[0]?.message?.content : undefined;
      if (!content?.trim()) return new Response("", { status: 502 });
      plans[current()] = content;
      save("plans.json", plans);
    }
    return say(plans[current()]!);
  }) as typeof fetch;
  const s = buildServices(db, config, loadSecrets(config.secrets?.env_files ?? []), {
    fetch: viaPlans,
    now: () => clock,
    log: (level: string, m: string) => level === "error" && console.error(m),
  }) as { ask?: (r: { q: string }) => Promise<any>; retrieve: (r: Record<string, unknown>) => Promise<any>; warnings: string[] };
  for (const w of s.warnings) console.error(w);
  if (!s.ask) throw new Error("hub ask isn't configured here");
  return { ...s, ask: s.ask, config };
}

async function score(): Promise<void> {
  const questions = readQuestions();
  let current = "";
  let prompt = "";
  const dry = await services(() => current, (p) => (prompt = p));
  const missed: number[] = [];
  for (const [i, q] of questions.entries()) {
    current = q.q;
    prompt = "";
    goBackTo(q.asked_at);
    await dry.ask({ q: q.q });
    if (!holds(prompt.slice(prompt.indexOf("\n\nExcerpts:")), q)) missed.push(i + 1);
  }
  console.log(`passage found: ${questions.length - missed.length}/${questions.length} | missed questions (number in the file's order): ${missed.join(", ") || "none"}`);
  if (!opt.answers) return;

  const real = await services(() => current);
  const answered: any[] = [];
  for (const q of questions) {
    current = q.q;
    goBackTo(q.asked_at);
    answered.push(await real.ask({ q: q.q }));
  }
  const status = new Map<string, number>();
  for (const a of answered) status.set(a.status, (status.get(a.status) ?? 0) + 1);
  const secs = answered.map((a) => a.ms / 1000);
  console.log(`answers: ${[...status].map(([k, n]) => `${n} ${k}`).join(", ")} | ${answered.filter((a) => a.rounds > 1).length} searched twice | seconds p50/p90/max ${[0.5, 0.9, 1].map((p) => quantile(secs, p).toFixed(1)).join("/")}`);
  for (const e of new Set(answered.map((a) => a.error).filter(Boolean))) console.log(`  error: ${e}`);
  console.log(`answers to read: ${save(`answers-${Date.now()}.json`, answered.map((a, i) => ({ q: questions[i]!.q, status: a.status, answer: a.answer })))}`);
}

/** Sessions per query to try: what `hub ask` takes now, and more. */
const DEPTHS = [6, 12, 25, 50];

async function why(): Promise<void> {
  const questions = readQuestions();
  let current = "";
  const s = await services(() => current, () => {});
  const { keywordRows } = await load("server/search.ts");
  const { excerptOf } = await load("server/ask.ts");
  const { VectorIndex } = await load("server/embed/vector.ts");
  const { makeEmbedder } = await load("server/embed/make.ts");
  const { embedModel, embedStoredAs } = await load("config/models.ts");
  const { loadSecrets } = await load("server/secrets.ts");
  const e = s.config.embed;
  const index = e && VectorIndex.load(db, embedStoredAs(s.config), e.dims);
  const embedder = e && makeEmbedder(e, { apiKey: loadSecrets(s.config.secrets?.env_files ?? []).get(e.key_env), model: embedModel(s.config) });

  console.log("place = the passage's place among all excerpts when that many sessions per query are kept (12 are shown today; - = not there)");
  console.log(`question | passage: messages, role, kind, chars, vectors | best by words | best by meaning (score) | place at ${DEPTHS.join("/")} sessions | its session shown, other message | excerpts repeating the question`);
  const places: Record<number, (number | undefined)[]> = Object.fromEntries(DEPTHS.map((d) => [d, []]));
  for (const [i, q] of questions.entries()) {
    current = q.q;
    goBackTo(q.asked_at);
    // Every message that holds the phrase, by its words, then checked as text.
    const gold = new Map<string, { id: number; role: string; kind: string; chars: number; vectors: number }>();
    for (const p of q.phrases!) {
      const rows = db
        .query(
          `SELECT e.id, e.session_id, e.seq, e.role, e.text, s.kind, (SELECT COUNT(*) FROM chunks WHERE event_id = e.id) AS vectors
           FROM events_fts CROSS JOIN events e ON e.id = events_fts.rowid CROSS JOIN sessions s ON s.id = e.session_id WHERE events_fts MATCH ?`,
        )
        .all(`"${p.replace(/"/g, " ")}"`) as { id: number; session_id: string; seq: number; role: string; text: string; kind: string; vectors: number }[];
      for (const r of rows) if (r.kind !== "guardian" && holds(r.text, q)) gold.set(`${r.session_id}@${r.seq}`, { id: r.id, role: r.role, kind: r.kind, chars: r.text.length, vectors: r.vectors });
    }
    await s.ask({ q: q.q }); // makes the plan if there is none yet
    let planned: string[] = [];
    let since: string | undefined;
    try {
      const plan = JSON.parse(plans[q.q]!.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
      planned = (plan.queries ?? []).slice(0, 3);
      since = plan.since ?? undefined;
    } catch {}
    const queries = [...new Set([q.q, ...planned])];

    let byWords: number | undefined;
    let byMeaning: { rank: number; score: number } | undefined;
    const vectors: Float32Array[] = embedder ? await embedder.embed(queries, "RETRIEVAL_QUERY") : [];
    const chunkOf = db.query("SELECT event_id FROM chunks WHERE id = ?");
    const goldIds = new Set([...gold.values()].map((g) => g.id));
    for (const [n, query] of queries.entries()) {
      const at = (keywordRows(db, { q: query, since, limit: 6 }, clock) as { session_id: string; seq: number }[]).findIndex((r) => gold.has(`${r.session_id}@${r.seq}`));
      if (at >= 0 && at + 1 < (byWords ?? Infinity)) byWords = at + 1;
      const near = (index?.search(vectors[n]!, 5000) ?? []) as { chunkId: number; score: number }[];
      const v = near.findIndex((h) => goldIds.has((chunkOf.get(h.chunkId) as { event_id: number } | null)?.event_id ?? -1));
      if (v >= 0 && v + 1 < (byMeaning?.rank ?? Infinity)) byMeaning = { rank: v + 1, score: near[v]!.score };
    }

    // The same fusion as ask.ts gather(), with more sessions kept.
    let sameSession = false;
    let echoes = 0;
    const place: (number | undefined)[] = [];
    for (const depth of DEPTHS) {
      const fused = new Map<string, { score: number; snippet: string }>();
      for (const query of queries) {
        let rank = 0;
        for (const r of (await s.retrieve({ q: query, since, limit: depth })).results) {
          for (const h of r.hits) {
            const key = `${r.session_id}@${h.seq}`;
            const cur = fused.get(key) ?? { score: 0, snippet: h.snippet };
            fused.set(key, { ...cur, score: cur.score + 1 / (60 + ++rank) });
          }
        }
      }
      const ranked = [...fused.entries()].sort((a, b) => b[1].score - a[1].score);
      const textOf = db.query("SELECT text FROM events WHERE session_id = ? AND seq = ?");
      const text = (key: string) => (textOf.get(key.slice(0, key.lastIndexOf("@")), Number(key.slice(key.lastIndexOf("@") + 1))) as { text: string }).text;
      const at = ranked.findIndex(([key, h]) => gold.has(key) && holds(excerptOf(text(key), h.snippet), q));
      place.push(at >= 0 ? at + 1 : undefined);
      places[depth]!.push(place.at(-1));
      if (depth === DEPTHS[0]) {
        const top = ranked.slice(0, 12).map(([key]) => key);
        const goldSessions = new Set([...gold.keys()].map((k) => k.slice(0, k.lastIndexOf("@"))));
        sameSession = top.some((k) => goldSessions.has(k.slice(0, k.lastIndexOf("@"))) && !gold.has(k));
        echoes = top.filter((k) => flat(text(k)).includes(flat(q.q).slice(0, 80))).length;
      }
    }
    const g = [...gold.values()][0];
    console.log(
      `${i + 1} | ${gold.size}, ${g?.role}, ${g?.kind}, ${g?.chars}, ${[...gold.values()].reduce((n, x) => n + x.vectors, 0)} | ${byWords ?? "-"} | ${byMeaning ? `${byMeaning.rank} (${byMeaning.score.toFixed(2)})` : "-"} | ${place.map((p) => p ?? "-").join("/")} | ${sameSession ? "yes" : "no"} | ${echoes}`,
    );
  }
  console.log("\npassages that would be shown, by sessions kept per query and excerpts shown:");
  for (const d of DEPTHS) console.log(`  ${d} sessions: ${[12, 20, 30, 40, 60].map((n) => `${places[d]!.filter((p) => p !== undefined && p <= n).length} in ${n}`).join(", ")}`);
}

const limit = opt.limit ? Number(opt.limit) : undefined;
switch (positionals[0]) {
  case "pick": pick(limit ?? 40); break;
  case "score": await score(); break;
  case "why": await why(); break;
  default:
    console.error("usage: bun scripts/ask-eval.ts pick|score|why [--src <dir>] [--questions <file>] [--limit <n>] [--answers]");
    process.exit(2);
}
