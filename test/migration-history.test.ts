import { describe, expect, test } from "bun:test";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

describe("migration history", () => {
  test("upgrades a database whose skill operations were already created by main", () => {
    using db = openDb(":memory:");
    const skillOperations = MIGRATIONS.find((migration) => migration.id.endsWith("_skill_operations"))!;
    migrate(db, [
      ...MIGRATIONS.slice(0, 15),
      { id: "016_skill_operations", sql: (skillOperations.sql as string).replaceAll(" IF NOT EXISTS", "") },
    ]);
    db.exec(`INSERT INTO skill_operations (id, node, requester, input_json, state, created_at)
             VALUES ('operation', 'worker', 'requester', '{}', 'queued', 1)`);
    const operation = db.query("SELECT * FROM skill_operations").get();

    migrate(db, MIGRATIONS);

    expect(db.query("SELECT * FROM skill_operations").get()).toEqual(operation);
    expect(db.query("SELECT count(*) AS n FROM service_requests").get()).toEqual({ n: 0 });
  });

  test("adds inventory to a database with service requests, skill operations and existing sessions", () => {
    using db = openDb(":memory:");
    migrate(db, MIGRATIONS.slice(0, 17));
    db.exec(`
      INSERT INTO nodes (name, os) VALUES ('worker', 'linux');
      INSERT INTO service_requests (id,service,requester_node,environment,prompt,state,created_at,updated_at,expires_at)
        VALUES ('request','library','worker','test','request fixture','queued',1,1,100);
      INSERT INTO skill_operations (id,node,requester,input_json,state,created_at)
        VALUES ('operation','worker','worker','{}','queued',1);
      INSERT INTO sessions (id,node,harness,native_id,title,last_event_at)
        VALUES ('worker:codex:legacy','worker','codex','legacy','Indexed session',40);
      INSERT INTO events (session_id,seq,ts,role,text,orig_len,raw_pos)
        VALUES ('worker:codex:legacy',1,40,'user','fixture',7,0);
    `);
    const request = db.query("SELECT * FROM service_requests").get();
    const operation = db.query("SELECT * FROM skill_operations").get();
    const session = db.query("SELECT * FROM sessions").get();
    const event = db.query("SELECT * FROM events").get();

    migrate(db, MIGRATIONS);
    migrate(db, MIGRATIONS);

    expect(db.query("SELECT * FROM service_requests").get()).toEqual(request);
    expect(db.query("SELECT * FROM skill_operations").get()).toEqual(operation);
    expect(db.query("SELECT * FROM sessions").get()).toEqual({ ...(session as object), owner: null });
    expect(db.query("SELECT * FROM events").get()).toEqual(event);
    expect(db.query("SELECT * FROM session_inventory").all()).toEqual([
      { seq: 1, session_id: "worker:codex:legacy", last_discovered_at: null, last_ingested_at: null },
    ]);
    db.exec("DELETE FROM sessions WHERE id='worker:codex:legacy'");
    expect(db.query("SELECT * FROM session_inventory").all()).toEqual([]);
  });
});
