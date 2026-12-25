/**
 * `hub embed eval`: how well an embedding model's stored vectors find the sessions a fixed
 * query set expects. `hub embed compare`: whether a model id still produces the vectors that are
 * stored. Measurement only; they change nothing. See docs/embedding-migration.md.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { ConfigError, loadConfig } from "../config/load.ts";
import { embedModel, embedStoredAs, sameEmbeddingSpace } from "../config/models.ts";
import type { HubConfig } from "../config/schema.ts";
import { evalQuery, formatSummary, parseQuerySet, rankSessions, summarize, type EvalSummary } from "../server/embed/eval.ts";
import { makeEmbedder } from "../server/embed/make.ts";
import { dotQuantized } from "../server/embed/quantize.ts";
import type { TaskType } from "../server/embed/types.ts";
import { VectorIndex } from "../server/embed/vector.ts";
import { loadSecrets } from "../server/secrets.ts";
import { EMBED_BATCH_SIZE } from "../shared/limits.ts";
import { configDir, dataDir } from "../shared/paths.ts";

const USAGE = `usage: hub embed eval [--model <id>] [--queries <file>] [--k 1,5,10] [--json] [--db <path>] [--config <path>]
       hub embed compare --model <id> [--sample 100] [--json] [--db <path>] [--config <path>]
  Run them on the server machine: they read the hub database read-only.

  eval
  Scores semantic search (vectors only, no keyword fusion) on a fixed query set: recall@k, MRR, and
  the score distribution of the top hit, the expected sessions and the best other session.
  --model <id>    the embedding model whose stored vectors to score (default: the registry's embed role).
                  A candidate has vectors only once it has been embedded alongside the current one
                  (docs/embedding-migration.md); with none stored, eval stops and says so.
  --queries       the query set (default <data dir>/embed-eval/queries.yaml, kept out of git;
                  format: experiments/embed-eval/queries.example.yaml)
  --k             recall cut-offs (default 1,5,10)
  Cost: one embedding call per ${EMBED_BATCH_SIZE} queries (the queries themselves), nothing else.

  compare
  Embeds a sample of the stored texts again with --model and compares each new vector with the stored
  one, to check that a new id for the current model searches the same vectors. Exits 1 on NO MATCH.
  --sample <n>    how many stored texts, spread over the whole index (1 to 1000, default ${EMBED_BATCH_SIZE})
  Cost: one embedding call per ${EMBED_BATCH_SIZE} texts of about 800 characters (under a cent).`;

/**
 * The real query set lives outside git, next to the database it describes (it holds real queries
 * and session ids). experiments/embed-eval/queries.example.yaml shows the format.
 */
export function defaultQueriesPath(): string {
  return join(dataDir(), "embed-eval", "queries.yaml");
}

/** How deep the vector search goes before sessions are ranked. */
const CHUNK_DEPTH = 500;

export interface EmbedEvalDeps {
  /** Embeds texts (unit length); tests replace it. */
  embed?: (model: string, texts: string[], task: TaskType) => Promise<Float32Array[]>;
  openDb?: (path: string) => Database;
}

/** Runs the eval against an open database. Exported for tests. */
export async function evaluate(
  db: Database,
  opts: { model: string; dims: number; queriesDoc: unknown; ks: number[]; minScore: number },
  embedQueries: (model: string, texts: string[]) => Promise<Float32Array[]>,
): Promise<{ summary?: EvalSummary; coverage: { done: number; total: number }; error?: string }> {
  const queries = parseQuerySet(opts.queriesDoc);
  const total = (db.query("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n;
  const index = VectorIndex.load(db, opts.model, opts.dims);
  const coverage = { done: index.size, total };
  if (index.size === 0) {
    return { coverage, error: `no stored ${opts.dims}-d vectors for ${opts.model}: embed it alongside the current model first (docs/embedding-migration.md)` };
  }
  const vectors: Float32Array[] = [];
  for (let i = 0; i < queries.length; i += EMBED_BATCH_SIZE) {
    vectors.push(...(await embedQueries(opts.model, queries.slice(i, i + EMBED_BATCH_SIZE).map((q) => q.q))));
  }
  const sessionStmt = db.query("SELECT session_id FROM chunks WHERE id = ?");
  const sessionOf = (id: number) => (sessionStmt.get(id) as { session_id: string } | null)?.session_id;
  const results = queries.map((q, i) => evalQuery(q, rankSessions(index.search(vectors[i]!, CHUNK_DEPTH), sessionOf), opts.ks));
  return { summary: summarize(opts.model, queries, results, opts.ks, opts.minScore), coverage };
}

/** The same text embedded twice scores about 0.999 (the stored copy is rounded); two unrelated texts, 0.4 to 0.6. */
const MATCH_MEDIAN = 0.99;
const MATCH_LOWEST = 0.95;

export interface CompareReport {
  model: string;
  sampled: number;
  match: boolean;
  median: number;
  lowest: number;
  /** By the month the stored vector was made, oldest first. */
  months: { month: string; texts: number; median: number; lowest: number }[];
  /** For scale: each stored vector against the next text's new one. */
  different_texts_median: number | null;
  /** Chunk ids under MATCH_LOWEST, worst first. */
  low: { chunk: number; score: number }[];
}

const medianOf = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1]!;
};

/**
 * Embeds stored texts, spread evenly over the index, again with `model` and scores each against its
 * stored vector the way search does. Read-only. Exported for tests.
 */
export async function compareStored(
  db: Database,
  opts: { current: string; model: string; dims: number; sample: number },
  embedDocs: (model: string, texts: string[]) => Promise<Float32Array[]>,
): Promise<CompareReport | { error: string }> {
  const stored = `c.status = 'done' AND length(c.vec) = ? AND c.scale IS NOT NULL AND c.model IN (SELECT value FROM json_each(?))`;
  const spaces = JSON.stringify(sameEmbeddingSpace(opts.current));
  const end = (dir: "ASC" | "DESC") => (db.query(`SELECT c.id AS id FROM chunks c WHERE ${stored} ORDER BY c.id ${dir} LIMIT 1`).get(opts.dims, spaces) as { id: number } | null)?.id;
  const [lo, hi] = [end("ASC"), end("DESC")];
  if (lo === undefined || hi === undefined) return { error: `no stored ${opts.dims}-d vectors for ${opts.current}` };
  const at = db.query(
    `SELECT c.id AS id, c.vec AS vec, c.scale AS scale, c.embedded_at AS embedded_at, c.start_pos AS start_pos, c.end_pos AS end_pos, e.text AS text
       FROM chunks c JOIN events e ON e.id = c.event_id
      WHERE c.id >= ? AND ${stored} ORDER BY c.id LIMIT 1`,
  );
  type Row = { id: number; vec: Uint8Array; scale: number; embedded_at: number | null; start_pos: number; end_pos: number; text: string };
  const rows = new Map<number, Row>();
  for (let i = 0; i < opts.sample; i++) {
    const row = at.get(lo + Math.floor(((hi - lo) * i) / Math.max(1, opts.sample - 1)), opts.dims, spaces) as Row | null;
    if (row) rows.set(row.id, row);
  }
  const picked = [...rows.values()];
  if (picked.length === 0) return { error: "the stored vectors have no text left to embed" };
  const fresh: Float32Array[] = [];
  for (let i = 0; i < picked.length; i += EMBED_BATCH_SIZE) fresh.push(...(await embedDocs(opts.model, picked.slice(i, i + EMBED_BATCH_SIZE).map((r) => r.text.slice(r.start_pos, r.end_pos)))));

  const against = (r: Row, v: Float32Array) => dotQuantized(new Int8Array(r.vec), r.scale, v);
  const scored = picked.map((r, i) => ({ chunk: r.id, score: against(r, fresh[i]!), month: r.embedded_at === null ? "unknown" : new Date(r.embedded_at).toISOString().slice(0, 7) }));
  const scores = scored.map((s) => s.score);
  const [median, lowest] = [medianOf(scores), Math.min(...scores)];
  return {
    model: opts.model,
    sampled: picked.length,
    match: median >= MATCH_MEDIAN && lowest >= MATCH_LOWEST,
    median,
    lowest,
    months: [...new Set(scored.map((s) => s.month))].sort().map((month) => {
      const of = scored.filter((s) => s.month === month).map((s) => s.score);
      return { month, texts: of.length, median: medianOf(of), lowest: Math.min(...of) };
    }),
    different_texts_median: picked.length > 1 ? medianOf(picked.map((r, i) => against(r, fresh[(i + 1) % picked.length]!))) : null,
    low: scored.filter((s) => s.score < MATCH_LOWEST).sort((a, b) => a.score - b.score).slice(0, 10).map(({ chunk, score }) => ({ chunk, score })),
  };
}

export function formatCompare(r: CompareReport): string[] {
  const n = (x: number) => x.toFixed(4);
  return [
    `${r.model} against the stored vectors: ${r.sampled} stored texts embedded again (1 = the same vector)`,
    `  made in    texts  median  lowest`,
    ...r.months.map((m) => `  ${m.month.padEnd(9)}  ${String(m.texts).padStart(5)}  ${n(m.median)}  ${n(m.lowest)}`),
    `  all        ${String(r.sampled).padStart(5)}  ${n(r.median)}  ${n(r.lowest)}`,
    ...(r.different_texts_median === null ? [] : [`  for scale, two different texts: ${n(r.different_texts_median)}`]),
    r.match
      ? `MATCH: ${r.model} makes the vectors that are stored`
      : `NO MATCH (needs a median of ${MATCH_MEDIAN} and nothing under ${MATCH_LOWEST}): don't switch. ${r.low.length ? `Lowest chunks: ${r.low.map((l) => `${l.chunk} (${n(l.score)})`).join(", ")}` : ""}`.trim(),
  ];
}

export function parseKs(s: string): number[] | undefined {
  const ks = s.split(",").map((x) => Number(x.trim()));
  return ks.length && ks.every((k) => Number.isInteger(k) && k >= 1 && k <= 100) ? [...new Set(ks)].sort((a, b) => a - b) : undefined;
}

/** `hub embed eval|compare ...` */
export async function run(args: string[], deps: EmbedEvalDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const compare = args[0] === "compare";
  if (!compare && args[0] !== "eval") {
    console.error(USAGE);
    return 2;
  }
  let values;
  try {
    ({ values } = parseArgs({
      args: args.slice(1),
      options: {
        model: { type: "string" },
        queries: { type: "string", default: defaultQueriesPath() },
        k: { type: "string", default: "1,5,10" },
        sample: { type: "string", default: String(EMBED_BATCH_SIZE) },
        json: { type: "boolean", default: false },
        db: { type: "string" },
        config: { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const ks = parseKs(values.k);
  if (!ks) {
    console.error("--k takes whole numbers from 1 to 100, comma-separated (e.g. 1,5,10)");
    return 2;
  }
  const sample = Number(values.sample);
  if (compare && (!values.model || !Number.isInteger(sample) || sample < 1 || sample > 1000)) {
    console.error(values.model ? "--sample takes a whole number from 1 to 1000" : "compare needs --model <id>");
    return 2;
  }
  let config: HubConfig;
  try {
    config = loadConfig(values.config ?? join(configDir(), "hub.yaml")).config;
  } catch (err) {
    if (err instanceof ConfigError) for (const issue of err.issues) console.error(issue);
    else console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (!config.embed) {
    console.error("hub.yaml has no embed section: semantic search is off");
    return 1;
  }
  let queriesDoc: unknown;
  if (!compare) {
    try {
      queriesDoc = parseYaml(readFileSync(values.queries, "utf8"));
    } catch (err) {
      console.error(`can't read the query set ${values.queries}: ${(err as Error).message}`);
      return 1;
    }
  }
  const dbPath = values.db ?? join(dataDir(), "hub.sqlite");
  if (!existsSync(dbPath)) {
    console.error(`no hub database at ${dbPath} (run this on the server machine, or pass --db)`);
    return 1;
  }
  const e = config.embed;
  // Vectors are found by the name they are stored under, and the provider is asked by its own id.
  const current = embedStoredAs(config);
  const model = values.model ?? current;
  let embed = deps.embed;
  if (!embed) {
    const apiKey = loadSecrets(config.secrets?.env_files ?? []).get(e.key_env);
    if (!apiKey) {
      console.error(`${e.key_env} is not set: nothing can be embedded`);
      return 1;
    }
    embed = (m, texts, task) => makeEmbedder(e, { apiKey, model: m === current ? embedModel(config) : m }).embed(texts, task);
  }
  const db = (deps.openDb ?? ((p) => new Database(p, { readonly: true })))(dbPath);
  try {
    if (compare) {
      const report = await compareStored(db, { current, model, dims: e.dims, sample }, (m, texts) => embed(m, texts, "RETRIEVAL_DOCUMENT"));
      if ("error" in report) {
        console.error(report.error);
        return 1;
      }
      console.log(values.json ? JSON.stringify(report, null, 2) : formatCompare(report).join("\n"));
      return report.match ? 0 : 1;
    }
    // min_score is calibrated for the configured model; for a candidate it is the number to recalibrate.
    const minScore = e.min_score ?? 0;
    const out = await evaluate(db, { model, dims: e.dims, queriesDoc, ks, minScore }, (m, texts) => embed(m, texts, "RETRIEVAL_QUERY"));
    if (out.error) {
      console.error(out.error);
      return 1;
    }
    const s = out.summary!;
    if (values.json) console.log(JSON.stringify({ ...s, coverage: out.coverage }, null, 2));
    else {
      for (const l of formatSummary(s)) console.log(l);
      console.log(`  coverage: ${out.coverage.done} of ${out.coverage.total} chunks have ${model} vectors`);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    db.close();
  }
}
