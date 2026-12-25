import { describe, expect, test } from "bun:test";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

describe("db", () => {
  test("openDb sets pragmas and migrate creates tables once", () => {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS);

    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("nodes");
    expect(names).toContain("enroll_codes");
    expect(names).toContain("schema_migrations");
    expect(names).toContain("sources");
    expect(names).toContain("sessions");
    expect(names).toContain("events");
    expect(names).toContain("events_fts");

    // running again is a no-op, not a re-apply error
    migrate(db, MIGRATIONS);
    const applied = db.query("SELECT COUNT(*) AS n FROM schema_migrations").get() as {
      n: number;
    };
    expect(applied.n).toBe(MIGRATIONS.length);
  });

  test("foreign_keys pragma is on", () => {
    const db = openDb(":memory:");
    const row = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(row.foreign_keys).toBe(1);
  });
});

describe("events_fts (migration 002)", () => {
  function seeded() {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS);
    db.query("INSERT INTO sessions (id, node, harness, native_id, kind) VALUES (?, ?, ?, ?, ?)").run(
      "atticpc:claude:s1",
      "atticpc",
      "claude",
      "s1",
      "main",
    );
    return db;
  }

  test("inserting an event makes it findable via MATCH", () => {
    const db = seeded();
    db.query(
      "INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("atticpc:claude:s1", 0, 1000, "user", "please refactor the widget loader", 33, 0);
    const rows = db
      .query(
        "SELECT e.text FROM events_fts JOIN events e ON e.id = events_fts.rowid WHERE events_fts MATCH ?",
      )
      .all("widget");
    expect(rows.length).toBe(1);
  });

  test("deleting an event removes it from the FTS index", () => {
    const db = seeded();
    db.query(
      "INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("atticpc:claude:s1", 0, 1000, "user", "please refactor the widget loader", 33, 0);
    db.query("DELETE FROM events WHERE session_id = ? AND seq = ?").run("atticpc:claude:s1", 0);
    const rows = db.query("SELECT rowid FROM events_fts WHERE events_fts MATCH ?").all("widget");
    expect(rows.length).toBe(0);
  });

  test("updating an event's text updates the FTS index", () => {
    const db = seeded();
    db.query(
      "INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("atticpc:claude:s1", 0, 1000, "user", "please refactor the widget loader", 33, 0);
    db.query("UPDATE events SET text = ? WHERE session_id = ? AND seq = ?").run(
      "totally different content now",
      "atticpc:claude:s1",
      0,
    );
    expect(db.query("SELECT rowid FROM events_fts WHERE events_fts MATCH ?").all("widget").length).toBe(0);
    expect(db.query("SELECT rowid FROM events_fts WHERE events_fts MATCH ?").all("different").length).toBe(
      1,
    );
  });

  test("UNIQUE(session_id, seq) rejects a duplicate insert (ON CONFLICT DO NOTHING is the ingest path)", () => {
    const db = seeded();
    db.query(
      "INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("atticpc:claude:s1", 0, 1000, "user", "first", 5, 0);
    db.query(
      "INSERT INTO events (session_id, seq, ts, role, text, orig_len, raw_pos) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    ).run("atticpc:claude:s1", 0, 1000, "user", "first-again", 11, 0);
    const count = db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number };
    expect(count.n).toBe(1);
  });
});
