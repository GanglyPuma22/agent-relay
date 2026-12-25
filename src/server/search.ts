/**
 * POST /v1/search: free-text -> a SAFE FTS5 MATCH query (every token is
 * quoted, so raw FTS syntax like `OR`, `*`, `-`, `:` from the user is
 * never interpreted — a `"` inside a token is escaped by doubling it, FTS5's
 * own escape convention), bm25 ranked, weighted by role and session kind
 * with a mild recency boost, then grouped by session (top N sessions,
 * default 8, with up to 3 hits each).
 *
 * Recall: FTS5 matches per event row, so requiring every word (AND) misses
 * natural questions whose words are spread across a conversation. We run
 * AND first (precise), and if that fills fewer than `limit` sessions, an OR
 * query over the non-stopword terms (bm25 still favors rows sharing more
 * rare terms). AND sessions always rank above OR-only sessions. The porter
 * tokenizer (migration 002) folds cache/caching/cached together.
 */
import type { Database } from "bun:sqlite";
import {
  KIND_WEIGHT,
  ROLE_WEIGHT,
  SEARCH_DEFAULT_SESSION_LIMIT,
  SEARCH_HITS_PER_SESSION,
  SEARCH_PREVIEW_CHARS,
} from "../shared/limits.ts";
import { isCopySql, isHubLookup, NOT_A_COPY } from "./copies.ts";
import { accessParams, READABLE, requireViewer, type Viewer } from "./team.ts";
import type { EventRole, Harness, SearchRequest, SearchResponse, SearchResultEntry, SessionKind } from "../shared/api.ts";

/** How many candidate event rows we pull from FTS before grouping by session. */
const CANDIDATE_ROW_LIMIT = 1000;
/** Recency boost half-life-ish decay constant, in days. */
const RECENCY_DECAY_DAYS = 30;
/** Max recency multiplier bonus (applied at age 0, decaying to ~0 past a few half-lives). */
const RECENCY_MAX_BONUS = 0.2;

/**
 * Turns free text into a safe FTS5 MATCH string: each bare word becomes its
 * own quoted literal token (AND'ed together, FTS5's default), and each
 * "quoted phrase" becomes one quoted multi-word phrase (adjacency match).
 * Every double-quote in the user's input is escaped by doubling it, so
 * nothing the user types can break out of a quoted literal.
 */
export function buildMatchQuery(q: string): string {
  return queryTerms(q)
    .map((t) => t.quoted)
    .join(" ");
}

/** Common English filler words dropped from the OR fallback (never from AND or phrases). */
const STOPWORDS = new Set(
  (
    "a an and are as at be but by can could did do does for from had has have how i if in into is it its " +
    "me my no not of on or our should so than that the their them then there they this to was we were " +
    "what when where which who why will with would you your about any some all just also"
  ).split(" "),
);

/** Words around a keyword match in its snippet (FTS5 allows 64). */
const SNIPPET_WORDS = 32;

interface QueryTerm {
  /** The FTS5-safe quoted literal. */
  quoted: string;
  /** True for a "quoted phrase" the user typed (kept even if it's a stopword). */
  phrase: boolean;
  lower: string;
}

function queryTerms(q: string): QueryTerm[] {
  const terms: QueryTerm[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q)) !== null) {
    const phrase = m[1] !== undefined;
    const trimmed = (phrase ? m[1]! : m[2]!).trim();
    if (!trimmed) continue;
    terms.push({ quoted: `"${trimmed.replace(/"/g, '""')}"`, phrase, lower: trimmed.toLowerCase() });
  }
  return terms;
}

/** The words of a search that say something, for comparing with a title or a passage. */
export function searchWords(q: string): string[] {
  const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((w) => w.length > 1 && !STOPWORDS.has(w)))];
}

/** The OR fallback: phrases + non-stopword words; undefined if it wouldn't differ from AND. */
export function buildOrQuery(q: string): string | undefined {
  const kept = queryTerms(q).filter((t) => t.phrase || !STOPWORDS.has(t.lower.replace(/[?.,!:;]+$/, "")));
  if (kept.length < 2) return kept.length === 1 && queryTerms(q).length > 1 ? kept[0]!.quoted : undefined;
  return kept.map((t) => t.quoted).join(" OR ");
}

/** "7d" (relative days) or an absolute date string; returns an epoch-ms cutoff, or undefined if unparseable. */
export function parseSince(value: string, now: number): number | undefined {
  const relative = /^(\d+)d$/.exec(value);
  if (relative) return now - Number(relative[1]) * 86_400_000;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function recencyFactor(lastEventAt: number | null, now: number): number {
  if (lastEventAt === null) return 1;
  const ageDays = Math.max(0, (now - lastEventAt) / 86_400_000);
  return 1 + RECENCY_MAX_BONUS * Math.exp(-ageDays / RECENCY_DECAY_DAYS);
}

/** What the server can ask of a search beyond the public request. Never read from an HTTP body. */
export interface RetrieveRequest extends SearchRequest {
  /** Who is asking (team mode), from the token: only what they may read is found. */
  viewer?: Viewer;
  /** Messages returned per conversation (default SEARCH_HITS_PER_SESSION). */
  hits?: number;
  /** Rank the passages of these conversations by meaning, however weak, instead of searching everything. */
  inside?: string[];
  /** Nothing rather than copies and lookups in Hub, when nothing else matches. */
  noCopies?: boolean;
}

export interface CandidateRow {
  session_id: string;
  node: string;
  harness: Harness;
  kind: SessionKind;
  title: string | null;
  cwd: string | null;
  repo: string | null;
  last_event_at: number | null;
  seq: number;
  ts: number;
  role: EventRole;
  raw_bm25: number;
  snippet_text: string;
}

/** One matching event with its weighted keyword score (higher is better). */
export interface ScoredRow extends CandidateRow {
  score: number;
  /** 0 = matched every word (AND), 1 = OR fallback only. */
  tier: 0 | 1;
}

interface SessionGroup {
  meta: CandidateRow;
  hits: { seq: number; ts: number; role: EventRole; snippet: string; score: number }[];
  score: number;
}

/** `copies`: also look at the text Codex copies into transcripts (copies.ts), which is left out otherwise. */
export function filtersSql(req: RetrieveRequest, now: number, copies = req.kind === "guardian"): { where: string[]; params: (string | number)[] } {
  const where: string[] = copies ? [] : [NOT_A_COPY];
  const params: (string | number)[] = [];
  if (req.viewer) {
    where.push(READABLE);
    params.push(...accessParams(req.viewer));
  }
  if (req.machine) {
    where.push("s.node = ?");
    params.push(req.machine);
  }
  if (req.harness) {
    where.push("s.harness = ?");
    params.push(req.harness);
  }
  if (req.repo) {
    where.push("s.repo = ?");
    params.push(req.repo);
  }
  if (req.kind) {
    where.push("s.kind = ?");
    params.push(req.kind);
  }
  if (req.since) {
    const cutoff = parseSince(req.since, now);
    if (cutoff !== undefined) {
      where.push("e.ts >= ?");
      params.push(cutoff);
    }
  }
  return { where, params };
}

/**
 * The keyword query. CROSS JOIN pins the join order to start from the FTS index: with a plain
 * JOIN and a --machine/--harness filter, SQLite started from sessions and ran MATCH once per
 * event (42 s for a query with 7 hits, blocking the server; 4 ms this way).
 */
export function scoredSql(where: string[]): string {
  return `SELECT s.id AS session_id, s.node, s.harness, s.kind, s.title, s.cwd, s.repo, s.last_event_at,
              e.seq, e.ts, e.role,
              bm25(events_fts) AS raw_bm25,
              snippet(events_fts, 0, '«', '»', '…', ${SNIPPET_WORDS}) AS snippet_text,
              CASE WHEN e.role IN ('tool_call', 'tool_result') THEN e.text END AS tool_text
       FROM events_fts
       CROSS JOIN events e ON e.id = events_fts.rowid
       CROSS JOIN sessions s ON s.id = e.session_id
       WHERE ${where.join(" AND ")}
       ORDER BY raw_bm25 ASC
       LIMIT ${CANDIDATE_ROW_LIMIT}`;
}

/** Runs one MATCH query; rows come back weighted by role, kind and recency, best first. */
function runScored(db: Database, matchQuery: string, req: RetrieveRequest, now: number, tier: 0 | 1, copies?: boolean): ScoredRow[] {
  const filters = filtersSql(req, now, copies);
  const where = ["events_fts MATCH ?", ...filters.where];
  const rows = db
    .query(scoredSql(where))
    .all(matchQuery, ...filters.params) as (CandidateRow & { tool_text: string | null })[];
  return rows
    .filter((row) => copies || row.tool_text === null || !isHubLookup(row.role, row.tool_text))
    .map(({ tool_text, ...row }) => {
      const roleWeight = ROLE_WEIGHT[row.role] ?? 0.5;
      const kindWeight = KIND_WEIGHT[row.kind] ?? 0.5;
      return { ...row, score: -row.raw_bm25 * roleWeight * kindWeight * recencyFactor(row.last_event_at, now), tier };
    })
    .sort((a, b) => b.score - a.score);
}

/** Matching events a viewer's search weighs, newest first, and how many of those it shows. */
const VIEWER_ROWS = 20_000;
const VIEWER_TERMS = 16;

/**
 * The keyword ranking in team mode. FTS5's bm25 weighs a word by how rare it is among everyone's events, so the
 * order of a viewer's own results would tell which words and phrases stand in sessions they may not see. Here
 * everything that decides the order is counted over the events they may read: how rare each word is, how many of
 * the words an event has, how long it is, who wrote it and when.
 */
function viewerRows(db: Database, matchQuery: string, terms: string[], req: RetrieveRequest, now: number, tier: 0 | 1, copies?: boolean): ScoredRow[] {
  const filters = filtersSql(req, now, copies);
  const from = `FROM events_fts CROSS JOIN events e ON e.id = events_fts.rowid CROSS JOIN sessions s ON s.id = e.session_id
    WHERE ${["events_fts MATCH ?", ...filters.where].join(" AND ")}`;
  const weights = new Map<number, number>();
  for (const term of [...new Set(terms)].slice(0, VIEWER_TERMS)) {
    const hits = db.query(`SELECT e.id ${from} ORDER BY events_fts.rowid DESC LIMIT ${VIEWER_ROWS}`).all(term, ...filters.params) as { id: number }[];
    const weight = 1 / Math.log2(2 + hits.length);
    for (const { id } of hits) weights.set(id, (weights.get(id) ?? 0) + weight);
  }
  type Match = { id: number; bytes: number; role: EventRole; kind: SessionKind; last_event_at: number | null };
  const matches = db
    .query(`SELECT e.id, octet_length(e.text) AS bytes, e.role, s.kind, s.last_event_at ${from} ORDER BY events_fts.rowid DESC LIMIT ${VIEWER_ROWS}`)
    .all(matchQuery, ...filters.params) as Match[];
  const scores = new Map(
    matches
      .map((m) => {
        const length = 1 / (1 + m.bytes / 4000);
        return [m.id, (weights.get(m.id) ?? 0.01) * (0.25 + 0.75 * length) * (ROLE_WEIGHT[m.role] ?? 0.5) * (KIND_WEIGHT[m.kind] ?? 0.5) * recencyFactor(m.last_event_at, now)] as const;
      })
      .sort((a, b) => b[1] - a[1] || b[0] - a[0])
      .slice(0, CANDIDATE_ROW_LIMIT),
  );
  const rows = db
    .query(
      `SELECT e.id, s.id AS session_id, s.node, s.harness, s.kind, s.title, s.cwd, s.repo, s.last_event_at, e.seq, e.ts, e.role, 0 AS raw_bm25,
         snippet(events_fts, 0, '«', '»', '…', ${SNIPPET_WORDS}) AS snippet_text,
         CASE WHEN e.role IN ('tool_call', 'tool_result') THEN e.text END AS tool_text ${from} AND +events_fts.rowid IN (SELECT value FROM json_each(?))`,
    )
    .all(matchQuery, ...filters.params, JSON.stringify([...scores.keys()])) as (CandidateRow & { id: number; tool_text: string | null })[];
  return rows
    .filter((row) => copies || row.tool_text === null || !isHubLookup(row.role, row.tool_text))
    .map(({ id, tool_text, ...row }) => ({ ...row, score: scores.get(id)!, tier })).sort((a, b) => b.score - a.score || b.ts - a.ts);
}

/** Groups scored rows by session, best session first. */
function groupRows(rows: ScoredRow[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const row of rows) {
    const score = row.score;
    let group = groups.get(row.session_id);
    if (!group) {
      group = { meta: row, hits: [], score: -Infinity };
      groups.set(row.session_id, group);
    }
    group.hits.push({ seq: row.seq, ts: row.ts, role: row.role, snippet: row.snippet_text, score });
    if (score > group.score) group.score = score;
  }
  return [...groups.values()].sort((a, b) => b.score - a.score);
}

/**
 * Keyword hits for `req`, best first, as event rows: every AND row, then (when
 * AND matched fewer than `limit` sessions) the OR rows of sessions AND didn't
 * match. This is the ranking both `search` and hybrid retrieval start from.
 * Copies and earlier lookups in Hub (copies.ts) are searched only when nothing else matches, so a word that
 * stands in no real conversation still turns up.
 */
export function keywordRows(db: Database, req: RetrieveRequest, now: number): ScoredRow[] {
  requireViewer(db, req.viewer);
  const rows = matchingRows(db, req, now);
  return rows.length > 0 || req.noCopies ? rows : matchingRows(db, req, now, true);
}

function matchingRows(db: Database, req: RetrieveRequest, now: number, copies?: boolean): ScoredRow[] {
  const andQuery = buildMatchQuery(req.q ?? "");
  if (!andQuery) return [];
  const limit = req.limit ?? SEARCH_DEFAULT_SESSION_LIMIT;
  const terms = queryTerms(req.q ?? "").map((t) => t.quoted);
  const run = (query: string, tier: 0 | 1) => (req.viewer ? viewerRows(db, query, terms, req, now, tier, copies) : runScored(db, query, req, now, tier, copies));
  const rows = run(andQuery, 0);
  const sessions = new Set(rows.map((r) => r.session_id));
  if (sessions.size < limit) {
    const orQuery = buildOrQuery(req.q ?? "");
    if (orQuery && orQuery !== andQuery) {
      for (const r of run(orQuery, 1)) {
        if (!sessions.has(r.session_id)) rows.push(r);
      }
    }
  }
  return rows;
}

/**
 * First real user prompt of a session, for labeling untitled ones. Claude
 * sends injected context (<system-reminder>, <command-name>, …) as separate
 * user blocks starting with a tag, and Codex starts with AGENTS.md; the preview skips those.
 */
export function previewLookup(db: Database): (sessionId: string) => string | null {
  const previewQuery = db.query(
    `SELECT text FROM events e
     WHERE session_id = ? AND role = 'user' AND substr(ltrim(text), 1, 1) <> '<' AND NOT ${isCopySql("e")}
     ORDER BY seq LIMIT 1`,
  );
  return (sessionId) => {
    const row = previewQuery.get(sessionId) as { text: string } | null;
    const flat = row?.text.replace(/\s+/g, " ").trim();
    return flat ? flat.slice(0, SEARCH_PREVIEW_CHARS) : null;
  };
}

export function search(db: Database, req: RetrieveRequest, now: number = Date.now()): SearchResponse {
  const limit = req.limit ?? SEARCH_DEFAULT_SESSION_LIMIT;
  const rows = keywordRows(db, req, now);
  // AND sessions rank above OR-only sessions: group each tier separately.
  const ordered = [...groupRows(rows.filter((r) => r.tier === 0)), ...groupRows(rows.filter((r) => r.tier === 1))];
  const previewOf = previewLookup(db);

  const results: SearchResultEntry[] = ordered.slice(0, limit).map((g) => ({
    node: g.meta.node,
    harness: g.meta.harness,
    kind: g.meta.kind,
    title: g.meta.title,
    preview: g.meta.title ? null : previewOf(g.meta.session_id),
    cwd: g.meta.cwd,
    repo: g.meta.repo,
    last_event_at: g.meta.last_event_at,
    session_id: g.meta.session_id,
    score: g.score,
    hits: g.hits
      .sort((a, b) => b.score - a.score)
      .slice(0, req.hits ?? SEARCH_HITS_PER_SESSION)
      .map((h) => ({ seq: h.seq, ts: h.ts, role: h.role, snippet: h.snippet })),
  }));

  return { results };
}
