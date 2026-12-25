import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "../src/server/db.ts";
import { quantize } from "../src/server/embed/quantize.ts";
import { EmbedQueue } from "../src/server/embed/queue.ts";
import { VectorIndex } from "../src/server/embed/vector.ts";
import { ingestBatch } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { search } from "../src/server/search.ts";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const HISTORY = "The following is the Codex agent history whose request action you are assessing: which port does the exporter use? It uses 7443.";
const AGENTS = "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>The exporter port rules, zanzibar edition.</INSTRUCTIONS>";

function seeded() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), "hub-copies-test-")), "hub.sqlite"));
  migrate(db, MIGRATIONS);
  const e = (s: string, seq: number, role: "user" | "assistant", text: string) => ({ session_native_id: s, seq, ts: NOW, role, text, orig_len: text.length, raw_pos: seq });
  const session = (native_id: string, kind: "main" | "subagent" | "guardian") => ({ native_id, kind, started_at: NOW, last_event_at: NOW });
  ingestBatch(
    db,
    "laptop",
    {
      harness: "codex",
      sessions: [session("real", "main"), session("review", "guardian"), session("odd", "subagent"), session("asked", "main")],
      events: [
        e("real", 1, "user", AGENTS),
        e("real", 2, "user", "which port does the exporter use?"),
        e("real", 3, "assistant", "The exporter uses port 7443 since the outage."),
        e("review", 1, "user", HISTORY),
        e("review", 2, "assistant", "risk low: the exporter port check is harmless, quixotic even"),
        e("odd", 1, "user", HISTORY), // a reviewer thread that wasn't recognised as one
        e("asked", 1, "user", `${AGENTS}\n\nPlease rename the marmalade branch.`),
        e("asked", 2, "user", "The following is the Codex agent history I meant, look at the persimmon part"),
      ],
      source_health: { state: "ok" },
    },
    NOW,
  );
  return db;
}

const found = (db: ReturnType<typeof seeded>, q: string, kind?: "guardian") =>
  search(db, { q, kind }, NOW).results.flatMap((r) => r.hits.map((h) => `${r.session_id.split(":").at(-1)}@${h.seq}`)).sort();

describe("copies Codex makes", () => {
  test("search finds the conversation, not the copies of it", () => {
    const hits = found(seeded(), "exporter port");
    expect(hits).toContain("real@2");
    expect(hits).toContain("real@3");
    for (const copy of ["real@1", "review@1", "odd@1"]) expect(hits).not.toContain(copy);
  });

  test("what isn't a copy stays: the reviewer's own words, a request after AGENTS.md, the owner quoting a history", () => {
    const db = seeded();
    expect(found(db, "quixotic")).toEqual(["review@2"]);
    expect(found(db, "marmalade")).toEqual(["asked@1"]);
    expect(found(db, "persimmon")).toEqual(["asked@2"]);
  });

  test("an AGENTS.md so long that its end was cut off on the way in is still one", () => {
    const db = seeded();
    db.query("UPDATE events SET text = '# AGENTS.md instructions for /big tamarind, cut', orig_len = 40000 WHERE session_id LIKE '%:real' AND seq = 1").run();
    expect(found(db, "exporter tamarind")).not.toContain("real@1");
  });

  test("they still turn up when nothing else matches, or when asked for", () => {
    const db = seeded();
    expect(found(db, "assessing")).toEqual(["odd@1", "review@1"]);
    expect(found(db, "exporter port", "guardian")).toEqual(["review@1", "review@2"]);
  });

  test("an earlier lookup in Hub, and what it printed, is left out unless nothing else matches", () => {
    const db = seeded();
    const texts: [string, string][] = [
      ["tool_call", `{"command":"hub search \\"exporter kumquat\\""}`],
      ["tool_result", "atticpc · codex · \"x\" · 2026-12-01\n  2026-12-01 12:00  user  the exporter kumquat\n  -> hub show atticpc:codex:real@1"],
      ["tool_result", `{"results":[{"node":"a","session_id":"atticpc:codex:real","score":1,"hits":[{"seq":1,"snippet":"the exporter kumquat"}]}]}`],
      ["tool_result", "kumquat notes for the exporter: open it with hub show atticpc:codex:real@1"],
      ["tool_call", `{"command":"git commit -m \\"hub search - exporter kumquat\\""}`],
    ];
    ingestBatch(db, "atticpc", {
      harness: "claude",
      sessions: [{ native_id: "look", kind: "main", started_at: NOW, last_event_at: NOW }],
      events: texts.map(([role, text], i) => ({ session_native_id: "look", seq: i + 1, ts: NOW, role: role as "tool_call", text, orig_len: text.length, raw_pos: i })),
      source_health: { state: "ok" },
    }, NOW);
    expect(found(db, "exporter kumquat").filter((h) => h.startsWith("look")).sort()).toEqual(["look@4", "look@5"]);
    db.query("DELETE FROM events WHERE seq > 3 AND session_id LIKE '%:look'").run();
    expect(found(db, "kumquat").filter((h) => h.startsWith("look")).length).toBeGreaterThan(0);
  });

  test("they are not embedded, and vectors stored for them stay in the database but out of the index", async () => {
    const db = seeded();
    const vec = () => new Float32Array([1, 0, 0]);
    const texts: string[] = [];
    const embedder = { embed: async (t: string[]) => (texts.push(...t), t.map(vec)) };
    const index = new VectorIndex(3);
    await new EmbedQueue(db, embedder, index, { model: "m", dims: 3 }).tick();
    expect(texts.length).toBe(5);
    expect(texts.filter((t) => t === HISTORY || t === AGENTS)).toEqual([]);

    const { q, scale } = quantize(vec());
    db.query("INSERT INTO chunks (event_id, session_id, start_pos, end_pos, status, model, vec, scale) SELECT id, session_id, 0, 50, 'done', 'm', ?, ? FROM events WHERE text = ? OR text = ?").run(new Uint8Array(q.buffer), scale, HISTORY, AGENTS);
    expect(VectorIndex.load(db, "m", 3).size).toBe(5);
    expect(db.query("SELECT COUNT(*) AS n FROM chunks").get()).toEqual({ n: 8 });
  });
});
