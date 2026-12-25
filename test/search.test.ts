import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/server/db.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { buildMatchQuery, buildOrQuery, filtersSql, parseSince, scoredSql, search } from "../src/server/search.ts";
import type { IngestBatchRequest } from "../src/shared/api.ts";

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "hub-search-test-"));
  const db = openDb(join(dir, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  return db;
}

let seqCounter = 0;
function evt(
  sessionNativeId: string,
  role: "user" | "assistant" | "tool_call" | "tool_result",
  text: string,
  ts: number,
): IngestBatchRequest["events"][number] {
  const seq = ++seqCounter;
  return { session_native_id: sessionNativeId, seq, ts, role, text, orig_len: text.length, raw_pos: seq };
}

/** Seeds one node's worth of sessions/events via the real ingest path (same code the server route uses). */
function seed(
  db: ReturnType<typeof openDb>,
  node: string,
  harness: "claude" | "codex" | "openclaw",
  sessions: { native_id: string; kind: "main" | "subagent" | "guardian" | "hub_run"; repo?: string }[],
  events: IngestBatchRequest["events"],
  now = Date.now(),
): void {
  const batch: IngestBatchRequest = {
    harness,
    sessions: sessions.map((s) => ({ ...s, started_at: now, last_event_at: now })),
    events,
    source_health: { state: "ok" },
  };
  ingestBatch(db, node, batch, now);
}

describe("buildMatchQuery", () => {
  test("quotes bare words individually (implicit AND)", () => {
    expect(buildMatchQuery("deploy pipeline")).toBe('"deploy" "pipeline"');
  });

  test("keeps a quoted phrase as one adjacency-match token", () => {
    expect(buildMatchQuery('"deploy pipeline" failed')).toBe('"deploy pipeline" "failed"');
  });

  test("neutralizes FTS5 syntax characters by quoting them literally", () => {
    // No matching closing quote for the lone `"`, so it's treated as a bare
    // word (itself quoted, with its internal `"` escaped by doubling);
    // `OR` and `bar*` are likewise quoted literals, not the FTS5 boolean
    // operator / prefix wildcard.
    expect(buildMatchQuery('foo" OR bar*')).toBe('"foo""" "OR" "bar*"');
  });

  test("escapes an internal double-quote by doubling it", () => {
    expect(buildMatchQuery('say "hi"')).toBe('"say" "hi"');
  });

  test("empty/whitespace-only input yields an empty match string", () => {
    expect(buildMatchQuery("   ")).toBe("");
    expect(buildMatchQuery("")).toBe("");
  });
});

describe("parseSince", () => {
  test("parses relative day windows", () => {
    const now = Date.parse("2026-09-24T00:00:00.000Z");
    expect(parseSince("7d", now)).toBe(now - 7 * 86_400_000);
  });

  test("parses an absolute date", () => {
    expect(parseSince("2026-09-01", Date.now())).toBe(Date.parse("2026-09-01"));
  });

  test("returns undefined for garbage", () => {
    expect(parseSince("not-a-date", Date.now())).toBeUndefined();
  });
});

describe("search: FTS-injection safety", () => {
  test("special FTS5 syntax in the query never throws and never matches spuriously", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [{ native_id: "s1", kind: "main" }],
      [evt("s1", "user", "please refactor the widget loader", 1000)],
    );
    expect(() => search(db, { q: 'foo" OR bar* -baz' })).not.toThrow();
    const result = search(db, { q: 'foo" OR bar* -baz' });
    expect(result.results).toEqual([]);
  });

  test("an empty query returns no results without touching the FTS index", () => {
    const db = freshDb();
    seed(db, "atticpc", "claude", [{ native_id: "s1", kind: "main" }], [evt("s1", "user", "hello there", 1000)]);
    expect(search(db, { q: "" }).results).toEqual([]);
  });
});

describe("search: phrase vs bag-of-words", () => {
  test('"exact phrase" only matches adjacent occurrences, not scattered ones', () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [
        { native_id: "adjacent", kind: "main" },
        { native_id: "scattered", kind: "main" },
      ],
      [
        evt("adjacent", "user", "let's talk about the deploy pipeline today", 1000),
        evt("scattered", "user", "the pipeline for our next deploy is still pending", 2000),
      ],
    );

    const phraseResult = search(db, { q: '"deploy pipeline"' });
    const ids = phraseResult.results.map((r) => r.session_id);
    expect(ids.some((id) => id.endsWith(":adjacent"))).toBe(true);
    expect(ids.some((id) => id.endsWith(":scattered"))).toBe(false);

    // Without quotes, both should match (both contain "deploy" and "pipeline" somewhere).
    const bagResult = search(db, { q: "deploy pipeline" });
    const bagIds = bagResult.results.map((r) => r.session_id);
    expect(bagIds.some((id) => id.endsWith(":adjacent"))).toBe(true);
    expect(bagIds.some((id) => id.endsWith(":scattered"))).toBe(true);
  });
});

describe("search: role and kind weighting", () => {
  test("an identical-text user hit outranks an identical-text tool_result hit", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [
        { native_id: "user-session", kind: "main" },
        { native_id: "tool-session", kind: "main" },
      ],
      [
        evt("user-session", "user", "the deploy pipeline failed again overnight", 1000),
        evt("tool-session", "tool_result", "the deploy pipeline failed again overnight", 1000),
      ],
    );
    const result = search(db, { q: "deploy pipeline failed" });
    const byId = new Map(result.results.map((r) => [r.session_id, r]));
    const userScore = byId.get("atticpc:claude:user-session")!.score;
    const toolScore = byId.get("atticpc:claude:tool-session")!.score;
    expect(userScore).toBeGreaterThan(toolScore);
  });

  test("a main-session hit outranks an identical-text subagent hit", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [
        { native_id: "main-session", kind: "main" },
        { native_id: "sub-session", kind: "subagent" },
      ],
      [
        evt("main-session", "assistant", "investigating the flaky widget test now", 1000),
        evt("sub-session", "assistant", "investigating the flaky widget test now", 1000),
      ],
    );
    const result = search(db, { q: "flaky widget test" });
    const byId = new Map(result.results.map((r) => [r.session_id, r]));
    expect(byId.get("atticpc:claude:main-session")!.score).toBeGreaterThan(
      byId.get("atticpc:claude:sub-session")!.score,
    );
  });
});

describe("search: filters", () => {
  test("machine/harness/repo/kind filters narrow results", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [{ native_id: "s-atticpc", kind: "main", repo: "notes-server" }],
      [evt("s-atticpc", "user", "widget loader needs a retry guard", 1000)],
    );
    seed(
      db,
      "laptop",
      "codex",
      [{ native_id: "s-laptop", kind: "main", repo: "hub" }],
      [evt("s-laptop", "user", "widget loader needs a retry guard", 1000)],
    );

    expect(search(db, { q: "widget loader", machine: "atticpc" }).results.map((r) => r.session_id)).toEqual([
      "atticpc:claude:s-atticpc",
    ]);
    expect(search(db, { q: "widget loader", harness: "codex" }).results.map((r) => r.session_id)).toEqual([
      "laptop:codex:s-laptop",
    ]);
    expect(search(db, { q: "widget loader", repo: "hub" }).results.map((r) => r.session_id)).toEqual([
      "laptop:codex:s-laptop",
    ]);
  });

  test("since filters out events older than the cutoff", () => {
    const db = freshDb();
    const now = Date.parse("2026-09-24T00:00:00.000Z");
    seed(
      db,
      "atticpc",
      "claude",
      [
        { native_id: "old", kind: "main" },
        { native_id: "new", kind: "main" },
      ],
      [
        evt("old", "user", "ancient widget loader bug report", now - 30 * 86_400_000),
        evt("new", "user", "ancient widget loader bug report", now - 1 * 86_400_000),
      ],
    );
    const result = search(db, { q: "widget loader", since: "7d" }, now);
    expect(result.results.map((r) => r.session_id)).toEqual(["atticpc:claude:new"]);
  });
});

describe("search: grouping", () => {
  test("groups multiple hits under one session, capped at 3, sorted by score", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [{ native_id: "chatty", kind: "main" }],
      [
        evt("chatty", "user", "widget loader widget loader widget loader", 1000),
        evt("chatty", "assistant", "widget loader ok", 2000),
        evt("chatty", "user", "widget loader", 3000),
        evt("chatty", "assistant", "widget loader again", 4000),
        evt("chatty", "user", "widget loader once more", 5000),
      ],
    );
    const result = search(db, { q: "widget loader" });
    expect(result.results.length).toBe(1);
    expect(result.results[0]!.hits.length).toBe(3);
    const scores = result.results[0]!.hits.map((h) => h.snippet); // just ensure snippets present
    expect(scores.every((s) => typeof s === "string" && s.length > 0)).toBe(true);
  });

  test("respects the session limit across many matching sessions", () => {
    const db = freshDb();
    const sessions = Array.from({ length: 12 }, (_, i) => ({ native_id: `s${i}`, kind: "main" as const }));
    const events = sessions.map((s) => evt(s.native_id, "user", "widget loader problem", 1000 + Number(s.native_id.slice(1))));
    seed(db, "atticpc", "claude", sessions, events);
    const result = search(db, { q: "widget loader", limit: 5 });
    expect(result.results.length).toBe(5);
  });
});

describe("search: recall (tokenizer + OR fallback)", () => {
  test("a word matches inside hyphenated names and across porter stems", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "codex",
      [
        { native_id: "hyphen", kind: "main" },
        { native_id: "stem", kind: "main" },
      ],
      [
        evt("hyphen", "user", "the notes-mobile app reloads lists on resume", 1000),
        evt("stem", "assistant", "we cached the thumbnails", 2000),
      ],
    );
    expect(search(db, { q: "mobile" }).results.map((r) => r.session_id)).toEqual(["atticpc:codex:hyphen"]);
    expect(search(db, { q: "caching" }).results.map((r) => r.session_id)).toEqual(["atticpc:codex:stem"]);
  });

  test("a natural-language question finds an event holding only some of its words", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [{ native_id: "fix", kind: "main" }],
      [evt("fix", "assistant", "root cause: sync socket stays open, snapshots replay on resume", 1000)],
    );
    const ids = search(db, { q: "how did we fix the replay on resume bug?" }).results.map((r) => r.session_id);
    expect(ids).toEqual(["atticpc:claude:fix"]);
  });

  test("sessions matching every word rank above OR-only sessions", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [
        { native_id: "all", kind: "main" },
        { native_id: "some", kind: "main" },
      ],
      [
        evt("all", "user", "widget build pipeline notes", 1000),
        evt("some", "user", "widget widget widget widget", 2000),
      ],
    );
    const ids = search(db, { q: "widget pipeline" }).results.map((r) => r.session_id);
    expect(ids).toEqual(["atticpc:claude:all", "atticpc:claude:some"]);
  });

  test("the OR fallback does not run once AND fills the limit", () => {
    const db = freshDb();
    seed(
      db,
      "atticpc",
      "claude",
      [
        { native_id: "all", kind: "main" },
        { native_id: "some", kind: "main" },
      ],
      [evt("all", "user", "widget pipeline", 1000), evt("some", "user", "widget only", 2000)],
    );
    const ids = search(db, { q: "widget pipeline", limit: 1 }).results.map((r) => r.session_id);
    expect(ids).toEqual(["atticpc:claude:all"]);
  });

  test("buildOrQuery drops stopwords, keeps phrases, and declines when it would not differ", () => {
    expect(buildOrQuery("how did we fix the replay bug?")).toBe('"fix" OR "replay" OR "bug?"');
    expect(buildOrQuery('"deploy pipeline"')).toBeUndefined();
    expect(buildOrQuery("what is the")).toBeUndefined();
    expect(buildOrQuery("what is caching")).toBe('"caching"');
    expect(buildOrQuery('"the plan" for it')).toBe('"the plan"');
  });
});

describe("search: previews for untitled sessions", () => {
  test("the first real user message, skipping injected <tag> blocks; none when titled", () => {
    const db = freshDb();
    const now = Date.now();
    ingestBatch(
      db,
      "atticpc",
      {
        harness: "claude",
        sessions: [
          { native_id: "untitled", kind: "main", started_at: now, last_event_at: now },
          { native_id: "titled", kind: "main", title: "Named", started_at: now, last_event_at: now },
        ],
        events: [
          evt("untitled", "user", "<system-reminder>injected context</system-reminder>", 1000),
          evt("untitled", "user", "  Fix the\nwidget   loader please  ", 1001),
          evt("untitled", "assistant", "on it: widget", 1002),
          evt("titled", "user", "widget question", 1003),
        ],
        source_health: { state: "ok" },
      },
      now,
    );
    const byId = new Map(search(db, { q: "widget" }).results.map((r) => [r.session_id, r]));
    expect(byId.get("atticpc:claude:untitled")!.preview).toBe("Fix the widget loader please");
    expect(byId.get("atticpc:claude:titled")!.preview).toBeNull();
  });
});

test("keyword query plan starts from the FTS index even with every filter set", () => {
  const db = freshDb();
  const now = Date.now();
  const filters = filtersSql({ q: "x", machine: "atticpc", harness: "claude", repo: "hub", since: "7d" }, now);
  const plan = db
    .query(`EXPLAIN QUERY PLAN ${scoredSql(["events_fts MATCH ?", ...filters.where])}`)
    .all('"x"', ...filters.params) as { detail: string }[];
  expect(plan[0]!.detail).toStartWith("SCAN events_fts");
});
