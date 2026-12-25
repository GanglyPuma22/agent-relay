/**
 * Hybrid retrieval for /v1/search and `hub ask`: the keyword ranking (FTS5,
 * see search.ts) and a semantic ranking (the query's embedding against the
 * in-memory chunk index) are fused per event with reciprocal rank fusion,
 * then grouped by session. A conversation ranks by its best messages and by
 * how well its title fits; for a name, those that have it come first.
 *
 * Semantic is best effort. With an empty index (backfill still running) or a
 * failed query embedding, results are keyword-only and say so (`mode`).
 * Filters (machine, harness, repo, kind, since) are applied to vector hits in
 * SQL after the index search, so a filtered query searches deeper.
 *
 * `hub ask` also looks inside the conversations it found (`inside`): there every
 * passage is ranked by meaning, from the stored vectors, not only those that made
 * it into the nearest few of the whole index.
 */
import type { Database } from "bun:sqlite";
import { sameEmbeddingSpace } from "../config/models.ts";
import { KIND_WEIGHT, SEARCH_DEFAULT_SESSION_LIMIT, SEARCH_HITS_PER_SESSION } from "../shared/limits.ts";
import type { EventRole, SearchResponse, SearchResultEntry } from "../shared/api.ts";
import { dotQuantized } from "./embed/quantize.ts";
import { filtersSql, keywordRows, previewLookup, recencyFactor, searchWords, type CandidateRow, type RetrieveRequest } from "./search.ts";
import { requireViewer } from "./team.ts";

export interface VectorSearcher {
  readonly size: number;
  search(query: Float32Array, k: number): { chunkId: number; score: number }[];
  /** Forgets chunks whose rows were deleted (e.g. a rewritten markdown digest). */
  remove?(chunkIds: number[]): unknown;
}

export interface HybridDeps {
  db: Database;
  index: VectorSearcher;
  /** Unit-length query embedding (RETRIEVAL_QUERY). */
  embedQuery: (q: string) => Promise<Float32Array>;
  /** The model `index` was made with; without it, every stored vector counts as comparable. */
  model?: string;
  /** The cutoff for a search that brings none of its own; default VECTOR_MIN_SCORE. */
  minScore?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

const RRF_K = 60;
/** Events taken from each ranking before fusion. */
const KEYWORD_EVENTS = 200;
const VECTOR_CHUNKS = 200;
/** A filtered query throws most global neighbors away, so it searches deeper. */
const VECTOR_CHUNKS_FILTERED = 2000;
/**
 * Cosine similarity below this is noise, not a match. gemini-embedding-2 at
 * 768d (2026-09-25): unrelated query/text pairs scored 0.42–0.58, related
 * ones 0.70–0.88. `embed.min_score` or a search's own `min_score` replaces it.
 */
export const VECTOR_MIN_SCORE = 0.62;
/** Chars of chunk text shown as the snippet of a hit only semantic search found. */
const VECTOR_SNIPPET_CHARS = 400;
/**
 * A conversation ranks by its best message, plus this much (in percent) of the next one's score, half of that
 * of the third's: several good messages say more about what it is about than one.
 */
const MORE_HITS_PERCENT = 20;
/** What a title that holds all the words searched for adds, in percent of a first place in one ranking. Untitled, the first request stands in. */
const TITLE_PERCENT = 100;
/** Conversations whose titles are compared: far more than are shown. */
const TITLED = 100;

interface Fused {
  row: CandidateRow;
  score: number;
  snippet: string;
}

/** The part of a passage with the most of the words searched for; its start when none stands in it. */
export function bestPart(text: string, words: string[], size = VECTOR_SNIPPET_CHARS): string {
  if (text.length <= size) return text;
  const lower = text.toLowerCase();
  // The first run of equally good places to start; its middle leaves room on both sides of the words.
  let best = { from: 0, to: 0, n: 0 };
  for (let at = 0; at <= text.length - size; at += 25) {
    const part = lower.slice(at, at + size);
    const n = words.filter((w) => part.includes(w)).length;
    if (n > best.n) best = { from: at, to: at, n };
    else if (n === best.n && at === best.to + 25) best.to = at;
  }
  let at = best.n === 0 ? 0 : Math.floor((best.from + best.to) / 2);
  // Start where a word does, if one is near.
  const space = text.indexOf(" ", at);
  if (at > 0 && space >= 0 && space - at < 40) at = space + 1;
  return `${at > 0 ? "…" : ""}${text.slice(at, at + size)}${at + size < text.length ? "…" : ""}`;
}

/** How much of the words searched for each label holds, 0 to 1. A word that few labels hold weighs more. */
export function labelShares(words: string[], labels: (string | null)[]): number[] {
  const has = labels.map((label) => {
    const own = searchWords(label ?? "");
    return words.map((w) => own.some((o) => o === w || (Math.min(o.length, w.length) >= 4 && (o.startsWith(w) || w.startsWith(o)))));
  });
  const weights = words.map((_, i) => Math.log(1 + labels.length / (1 + has.filter((h) => h[i]).length)));
  const all = weights.reduce((a, b) => a + b, 0) || 1;
  return has.map((h) => h.reduce((sum, yes, i) => sum + (yes ? weights[i]! : 0), 0) / all);
}

function hasFilters(req: RetrieveRequest): boolean {
  return Boolean(req.machine || req.harness || req.repo || req.kind || req.since);
}

/** Chunk rows are deleted when their event is (a replaced session); drop their vectors from the live index too. */
function evictDeleted(db: Database, hits: { chunkId: number }[], index?: VectorSearcher): void {
  if (!index?.remove || hits.length === 0) return;
  const present = new Set(
    (
      db
        .query("SELECT id FROM chunks WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(hits.map((h) => h.chunkId))) as { id: number }[]
    ).map((r) => r.id),
  );
  const gone = hits.map((h) => h.chunkId).filter((id) => !present.has(id));
  if (gone.length > 0) index.remove(gone);
}

/** Every embedded passage of the conversations in `req.inside`, scored; the best `per` messages of each. */
function insideHits(db: Database, req: RetrieveRequest, query: Float32Array, now: number, per: number, model?: string): { chunkId: number; score: number }[] {
  requireViewer(db, req.viewer);
  const filters = filtersSql(req, now);
  const where = ["e.session_id IN (SELECT value FROM json_each(?))", "c.status = 'done'", "c.vec IS NOT NULL", ...filters.where];
  const params: (string | number)[] = [JSON.stringify(req.inside)];
  if (model) {
    where.splice(1, 0, "c.model IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(sameEmbeddingSpace(model)));
  }
  const rows = db.query(
    `SELECT c.id AS id, c.vec AS vec, c.scale AS scale, e.id AS event, e.session_id AS session
       FROM events e CROSS JOIN chunks c ON c.event_id = e.id CROSS JOIN sessions s ON s.id = e.session_id
      WHERE ${where.join(" AND ")}`,
  );
  const best = new Map<string, Map<number, { chunkId: number; score: number }>>();
  for (const r of rows.iterate(...params, ...filters.params) as Iterable<{ id: number; vec: Uint8Array; scale: number; event: number; session: string }>) {
    if (r.vec.length !== query.length) continue;
    const score = dotQuantized(new Int8Array(r.vec.buffer, r.vec.byteOffset, r.vec.length), r.scale, query);
    let events = best.get(r.session);
    if (!events) best.set(r.session, (events = new Map()));
    if (score > (events.get(r.event)?.score ?? -Infinity)) events.set(r.event, { chunkId: r.id, score });
  }
  return [...best.values()].flatMap((events) => [...events.values()].sort((a, b) => b.score - a.score).slice(0, per)).sort((a, b) => b.score - a.score);
}

/** Best chunk per event among the index's nearest neighbors that pass the filters, best first. */
function vectorRows(
  db: Database,
  req: RetrieveRequest,
  hits: { chunkId: number; score: number }[],
  now: number,
  minScore: number,
  index?: VectorSearcher,
  cap = Infinity,
  seen = new Set<string>(),
) {
  requireViewer(db, req.viewer);
  evictDeleted(db, hits, index);
  const good = hits.filter((h) => h.score >= minScore);
  if (good.length === 0) return [];
  const filters = filtersSql(req, now);
  const rows = db
    .query(
      `SELECT c.id AS chunk_id, s.id AS session_id, s.node, s.harness, s.kind, s.title, s.cwd, s.repo, s.last_event_at,
              e.seq, e.ts, e.role, substr(e.text, c.start_pos + 1, c.end_pos - c.start_pos) AS chunk_text
       FROM chunks c
       JOIN events e ON e.id = c.event_id
       JOIN sessions s ON s.id = e.session_id
       WHERE c.id IN (SELECT value FROM json_each(?))${filters.where.map((w) => ` AND ${w}`).join("")}`,
    )
    .all(JSON.stringify(good.map((h) => h.chunkId)), ...filters.params) as (CandidateRow & {
    chunk_id: number;
    chunk_text: string;
  })[];
  const byChunk = new Map(rows.map((r) => [r.chunk_id, r]));
  const words = searchWords(req.q);
  const out: { row: CandidateRow; score: number; snippet: string }[] = [];
  for (const h of good) {
    if (out.length >= cap) break;
    const r = byChunk.get(h.chunkId);
    if (!r) continue;
    const key = `${r.session_id}@${r.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const flat = r.chunk_text.replace(/\s+/g, " ").trim();
    // `hub ask` finds the place in the message by it, and shows a longer piece from there: it gets the whole passage.
    const snippet = req.hits ? flat : bestPart(flat, words);
    const weighted = h.score * (KIND_WEIGHT[r.kind] ?? 0.5) * recencyFactor(r.last_event_at, now);
    out.push({ row: { ...r, raw_bm25: 0, snippet_text: snippet }, score: weighted, snippet });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function createHybridRetrieve(deps: HybridDeps): (req: RetrieveRequest) => Promise<SearchResponse> {
  const now = deps.now ?? Date.now;
  let failing = false;

  return async (req) => {
    const t = now();
    const limit = req.inside?.length ?? req.limit ?? SEARCH_DEFAULT_SESSION_LIMIT;
    const perSession = req.hits ?? SEARCH_HITS_PER_SESSION;
    const minScore = req.min_score ?? deps.minScore ?? VECTOR_MIN_SCORE;
    // Asked for more of each conversation, the messages past the first KEYWORD_EVENTS count too: they are read already.
    const keyword = req.inside ? [] : keywordRows(deps.db, req, t).slice(0, req.hits ? undefined : KEYWORD_EVENTS);

    let semantic: ReturnType<typeof vectorRows> = [];
    let mode: SearchResponse["mode"] = "keyword";
    if (deps.index.size > 0 && req.q?.trim()) {
      try {
        const qv = await deps.embedQuery(req.q);
        if (req.inside) {
          // These conversations were chosen already: their best passages count, however weak.
          semantic = vectorRows(deps.db, req, insideHits(deps.db, req, qv, t, perSession, deps.model), t, -Infinity);
        } else if (req.viewer) {
          // Down the whole ranking until enough of it is readable: a fixed cut would be filled by others' sessions.
          const near = deps.index.search(qv, deps.index.size).filter((h) => h.score >= minScore).sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
          const once = new Set<string>();
          for (let at = 0; at < near.length && semantic.length < VECTOR_CHUNKS; at += VECTOR_CHUNKS_FILTERED) {
            semantic.push(...vectorRows(deps.db, req, near.slice(at, at + VECTOR_CHUNKS_FILTERED), t, minScore, deps.index, VECTOR_CHUNKS - semantic.length, once));
          }
          semantic.sort((a, b) => b.score - a.score);
        } else {
          const hits = deps.index.search(qv, hasFilters(req) ? VECTOR_CHUNKS_FILTERED : VECTOR_CHUNKS);
          semantic = vectorRows(deps.db, req, hits, t, minScore, deps.index);
        }
        mode = "hybrid";
        if (failing) deps.log?.("semantic search recovered");
        failing = false;
      } catch (err) {
        if (!failing) deps.log?.(`semantic search unavailable, keyword only: ${(err as Error).message}`);
        failing = true;
      }
    }

    const fused = new Map<string, Fused>();
    const add = (row: CandidateRow, rank: number, snippet: string) => {
      const key = `${row.session_id}@${row.seq}`;
      const cur = fused.get(key);
      if (cur) cur.score += 1 / (RRF_K + rank);
      else fused.set(key, { row, score: 1 / (RRF_K + rank), snippet });
    };
    // Keyword first, so an event both rankings found keeps the «marked» snippet.
    keyword.forEach((r, i) => add(r, i + 1, r.snippet_text));
    semantic.forEach((v, i) => add(v.row, i + 1, v.snippet));

    const sessions = new Map<string, { meta: CandidateRow; hits: Fused[]; score: number }>();
    for (const f of fused.values()) {
      let s = sessions.get(f.row.session_id);
      if (!s) {
        s = { meta: f.row, hits: [], score: 0 };
        sessions.set(f.row.session_id, s);
      }
      s.hits.push(f);
    }

    const previewOf = previewLookup(deps.db);
    const byScore = (a: { score: number }, b: { score: number }) => b.score - a.score;
    // Whoever searches for a name (a file, an id, a version) wants the conversations that have it, with everything else asked for.
    const exact = new Set(/[\p{L}\p{N}][_./:#-][\p{L}\p{N}]|_|\d/u.test(req.q) ? keyword.filter((r) => r.tier === 0).map((r) => r.session_id) : []);
    const byRank = (a: { meta: CandidateRow; score: number }, b: { meta: CandidateRow; score: number }) =>
      Number(exact.has(b.meta.session_id)) - Number(exact.has(a.meta.session_id)) || byScore(a, b);
    for (const s of sessions.values()) {
      const [first, second, third] = s.hits.sort(byScore);
      s.score = first!.score + (((second?.score ?? 0) + (third?.score ?? 0) / 2) * MORE_HITS_PERCENT) / 100;
    }
    const ordered = [...sessions.values()].sort(byRank);
    if (!req.inside) {
      const titled = ordered.slice(0, TITLED);
      const labels = titled.map((s) => s.meta.title ?? previewOf(s.meta.session_id));
      const shares = labelShares(searchWords(req.q), labels);
      const paid = new Set<string>();
      titled.forEach((s, i) => {
        // Thirty runs that start with the same words say it once.
        const label = searchWords(labels[i] ?? "").filter((w) => !/^\d+$/.test(w)).join(" ");
        if (paid.has(label)) return;
        paid.add(label);
        s.score += (shares[i]! * (KIND_WEIGHT[s.meta.kind] ?? 0.5) * TITLE_PERCENT) / 100 / (RRF_K + 1);
      });
      ordered.sort(byRank);
    }
    const results: SearchResultEntry[] = ordered
      .slice(0, limit)
      .map((s) => ({
        node: s.meta.node,
        harness: s.meta.harness,
        kind: s.meta.kind,
        title: s.meta.title,
        preview: s.meta.title ? null : previewOf(s.meta.session_id),
        cwd: s.meta.cwd,
        repo: s.meta.repo,
        last_event_at: s.meta.last_event_at,
        session_id: s.meta.session_id,
        score: s.score,
        hits: s.hits
          .slice(0, perSession)
          .map((h) => ({ seq: h.row.seq, ts: h.row.ts, role: h.row.role as EventRole, snippet: h.snippet })),
      }));
    return { results, mode };
  };
}

/** Wraps a query embedder with a small LRU cache; `hub ask` repeats queries across rounds. */
export function cachedEmbedder(
  embed: (q: string) => Promise<Float32Array>,
  max = 256,
): (q: string) => Promise<Float32Array> {
  const cache = new Map<string, Float32Array>();
  return async (q) => {
    const key = q.trim();
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const v = await embed(key);
    cache.set(key, v);
    if (cache.size > max) cache.delete(cache.keys().next().value!);
    return v;
  };
}
