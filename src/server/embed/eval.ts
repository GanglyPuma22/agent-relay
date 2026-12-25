/**
 * Retrieval quality of one embedding model on a fixed query set (`hub embed eval`), so a
 * candidate model can be compared with the current one before any switch. Semantic ranking
 * only (no keyword fusion), at session level: a session scores its best chunk.
 */

export interface EvalQuery {
  id: string;
  q: string;
  /** Session ids that should come back. */
  expected: string[];
  reviewed: boolean;
}

export interface RankedSession {
  session: string;
  score: number;
}

export interface QueryEval {
  id: string;
  q: string;
  /** 1-based rank of the first expected session, or null when none is in the ranking. */
  first_rank: number | null;
  /** Fraction of expected sessions in the top k, per k. */
  recall: Record<string, number>;
  reciprocal_rank: number;
  top1_score: number | null;
  /** Each expected session's score, or null when it wasn't ranked at all. */
  expected_scores: (number | null)[];
  /** The best score of a session that wasn't expected. */
  best_other_score: number | null;
}

export interface ScoreStats {
  n: number;
  min: number | null;
  p10: number | null;
  p50: number | null;
  p90: number | null;
  max: number | null;
}

export interface EvalSummary {
  model: string;
  queries: number;
  unreviewed: number;
  ks: number[];
  recall: Record<string, number>;
  mrr: number;
  scores: {
    top1: ScoreStats;
    expected: ScoreStats;
    best_other: ScoreStats;
  };
  /** Share of expected sessions that score at or above min_score (would pass the search threshold). */
  expected_above_min_score: number | null;
  min_score: number;
  /** The threshold that best tells the expected sessions from the best other one, and what share of each it lets through. Null without both. */
  suggested: { min_score: number; expected: number; other: number } | null;
  per_query: QueryEval[];
}

/** Chunk hits -> sessions, each with its best chunk's score, best first. */
export function rankSessions(hits: { chunkId: number; score: number }[], sessionOf: (chunkId: number) => string | undefined): RankedSession[] {
  const best = new Map<string, number>();
  for (const h of hits) {
    const s = sessionOf(h.chunkId);
    if (s === undefined) continue;
    const cur = best.get(s);
    if (cur === undefined || h.score > cur) best.set(s, h.score);
  }
  return [...best].map(([session, score]) => ({ session, score })).sort((a, b) => b.score - a.score || (a.session < b.session ? -1 : 1));
}

export function evalQuery(query: EvalQuery, ranked: RankedSession[], ks: number[]): QueryEval {
  const expected = new Set(query.expected);
  const rankOf = new Map(ranked.map((r, i) => [r.session, i + 1]));
  const ranks = query.expected.map((e) => rankOf.get(e)).filter((r): r is number => r !== undefined);
  const first = ranks.length ? Math.min(...ranks) : null;
  const recall: Record<string, number> = {};
  for (const k of ks) recall[`@${k}`] = expected.size ? ranks.filter((r) => r <= k).length / expected.size : 0;
  const scoreOf = new Map(ranked.map((r) => [r.session, r.score]));
  const other = ranked.find((r) => !expected.has(r.session));
  return {
    id: query.id,
    q: query.q,
    first_rank: first,
    recall,
    reciprocal_rank: first ? 1 / first : 0,
    top1_score: ranked[0]?.score ?? null,
    expected_scores: query.expected.map((e) => scoreOf.get(e) ?? null),
    best_other_score: other?.score ?? null,
  };
}

/** Nearest-rank quantile of sorted values. */
function quantile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

export function scoreStats(values: number[]): ScoreStats {
  const s = [...values].sort((a, b) => a - b);
  return { n: s.length, min: s[0] ?? null, p10: quantile(s, 0.1), p50: quantile(s, 0.5), p90: quantile(s, 0.9), max: s.at(-1) ?? null };
}

const share = (scores: number[], min: number) => scores.filter((s) => s >= min).length / scores.length;

export function suggestMinScore(expected: number[], other: number[]): EvalSummary["suggested"] {
  if (!expected.length || !other.length) return null;
  let best: { min_score: number; expected: number; other: number; ties: number } | undefined;
  for (let i = 0; i <= 100; i++) {
    const min_score = i / 100;
    const at = { min_score, expected: share(expected, min_score), other: share(other, min_score), ties: 1 };
    const lead = best ? at.expected - at.other - (best.expected - best.other) : 1;
    if (lead > 1e-9) best = at;
    // Several in a row do as well: take their middle, as far from both groups as can be.
    else if (lead > -1e-9 && Math.round(best!.min_score * 100) + best!.ties === i) best!.ties++;
  }
  const { ties, ...found } = best!;
  return { ...found, min_score: Math.round(found.min_score * 100 + (ties - 1) / 2) / 100 };
}

export function summarize(model: string, queries: EvalQuery[], results: QueryEval[], ks: number[], minScore: number): EvalSummary {
  const n = results.length;
  const recall: Record<string, number> = {};
  for (const k of ks) recall[`@${k}`] = n ? results.reduce((a, r) => a + r.recall[`@${k}`]!, 0) / n : 0;
  const expectedScores = results.flatMap((r) => r.expected_scores.filter((s): s is number => s !== null));
  const expectedTotal = results.reduce((a, r) => a + r.expected_scores.length, 0);
  return {
    model,
    queries: n,
    unreviewed: queries.filter((q) => !q.reviewed).length,
    ks,
    recall,
    mrr: n ? results.reduce((a, r) => a + r.reciprocal_rank, 0) / n : 0,
    scores: {
      top1: scoreStats(results.map((r) => r.top1_score).filter((s): s is number => s !== null)),
      expected: scoreStats(expectedScores),
      best_other: scoreStats(results.map((r) => r.best_other_score).filter((s): s is number => s !== null)),
    },
    expected_above_min_score: expectedTotal ? expectedScores.filter((s) => s >= minScore).length / expectedTotal : null,
    min_score: minScore,
    suggested: suggestMinScore(expectedScores, results.map((r) => r.best_other_score).filter((s): s is number => s !== null)),
    per_query: results,
  };
}

/** Parses the query-set YAML (already turned into a value); throws with what's wrong. */
export function parseQuerySet(doc: unknown): EvalQuery[] {
  const list = (doc as { queries?: unknown } | null)?.queries;
  if (!Array.isArray(list) || list.length === 0) throw new Error("the query set has no queries list");
  const seen = new Set<string>();
  return list.map((raw, i) => {
    const q = raw as { id?: unknown; q?: unknown; expected?: unknown; reviewed?: unknown };
    const id = typeof q.id === "string" && q.id ? q.id : `#${i + 1}`;
    if (typeof q.q !== "string" || !q.q.trim()) throw new Error(`query ${id}: q must be a non-empty string`);
    if (!Array.isArray(q.expected) || q.expected.length === 0 || q.expected.some((e) => typeof e !== "string" || !e)) {
      throw new Error(`query ${id}: expected must be a non-empty list of session ids`);
    }
    if (seen.has(id)) throw new Error(`query ${id} is listed twice`);
    seen.add(id);
    return { id, q: q.q, expected: q.expected as string[], reviewed: q.reviewed === true };
  });
}

export function formatSummary(s: EvalSummary): string[] {
  const f = (v: number | null) => (v === null ? "-" : v.toFixed(3));
  const st = (x: ScoreStats) => `n=${x.n} min ${f(x.min)} p10 ${f(x.p10)} p50 ${f(x.p50)} p90 ${f(x.p90)} max ${f(x.max)}`;
  const lines = [
    `embed eval: ${s.model} · ${s.queries} queries${s.unreviewed ? ` (${s.unreviewed} not reviewed yet: the set is a DRAFT)` : ""}`,
    `  recall ${s.ks.map((k) => `@${k} ${f(s.recall[`@${k}`]!)}`).join(" · ")} · MRR ${f(s.mrr)}`,
    `  scores (cosine)  top-1      ${st(s.scores.top1)}`,
    `                   expected   ${st(s.scores.expected)}`,
    `                   best other ${st(s.scores.best_other)}`,
    `  expected sessions at or above min_score ${s.min_score}: ${s.expected_above_min_score === null ? "-" : `${Math.round(s.expected_above_min_score * 100)}%`}`,
  ];
  if (s.suggested) lines.push(`  a min_score of ${s.suggested.min_score.toFixed(2)} would tell them apart best: it keeps ${Math.round(s.suggested.expected * 100)}% of the expected sessions and ${Math.round(s.suggested.other * 100)}% of the best others`);
  const misses = s.per_query.filter((r) => r.first_rank === null);
  if (misses.length) lines.push(`  no expected session ranked: ${misses.map((r) => r.id).join(", ")}`);
  return lines;
}
