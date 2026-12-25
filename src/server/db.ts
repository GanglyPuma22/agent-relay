import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** One schema change, applied once (id is recorded in schema_migrations). */
export interface Migration {
  id: string;
  /**
   * The schema change. An array runs one statement per exec, so every error surfaces: Bun's
   * multi-statement exec can swallow an error from a statement that is not the last one.
   * Data-moving migrations should use the array form.
   */
  sql: string | string[];
  /**
   * Runs inside the migration's transaction before `sql`; throwing aborts it. It may return a check
   * that runs after `sql`, still inside the transaction, to verify the result.
   */
  guard?: (db: Database) => (() => void) | void;
}

/** Opens (creating if needed) the hub sqlite db with sane pragmas. */
export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

/** Applies any migrations not yet recorded in schema_migrations, each in its own transaction. */
export function migrate(db: Database, migrations: Migration[]): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const appliedRows = db.query("SELECT id FROM schema_migrations").all() as { id: string }[];
  const applied = new Set(appliedRows.map((r) => r.id));

  for (const m of migrations) {
    if (applied.has(m.id)) continue;
    const run = db.transaction(() => {
      const verify = m.guard?.(db);
      for (const statement of typeof m.sql === "string" ? [m.sql] : m.sql) db.exec(statement);
      verify?.();
      db.query("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        m.id,
        Date.now(),
      );
    });
    run();
  }
}
