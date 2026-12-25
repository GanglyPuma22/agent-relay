import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { FILE_INBOX_MAX_FILE_BYTES, FILE_INBOX_MAX_QUEUED_ROWS, FILE_INBOX_NO_EXPIRY, FILE_INBOX_SAMPLE_MAX_AGE_MS, diskAllowance, inboxDisks, FILE_INBOX_TTL_MS, validInboxFilename, type FileTransfer } from "../src/shared/file-inbox.ts";
import { revokeNode } from "../src/server/admin.ts";
import { sha256hex } from "../src/server/auth.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { FileInbox, pruneExpiredFiles } from "../src/server/file-inbox.ts";
import { MAX_REQUEST_BODY_BYTES, boundBody, createServer } from "../src/server/http.ts";
import type { IngestStorageProblem } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { MachineStatus } from "../src/server/machine-status.ts";
import { createStorageRoom } from "../src/server/ingest.ts";
import { STALE_TEMP_MS, ensurePayloadDir, exportBlobPayloads, migrateServerDb, payloadPath, removePayload, spoolBody, sweepPayloads } from "../src/server/file-inbox-store.ts";
import { openOutboxStream, saveInboxStream } from "../src/cli/file-inbox-local.ts";
import { STALE_PARTIAL_MS, createInboxReceiver, inboxAutoReceiveEnabled, sweepStalePartials, INBOX_FILES_PER_TICK, type InboxReceiverOptions } from "../src/agent/inbox.ts";
import { FileCommandError, hubRequest, receiveTransfer, type HubRequest } from "../src/cli/file-transfer.ts";

const endpoint = "/v1/files";
const config: HubConfig = {
  version: 1,
  services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: {
    sender: { os: "windows", harnesses: {} }, receiver: { os: "windows", harnesses: {} },
    outsider: { os: "linux", harnesses: {} },
  },
  file_inbox: { allow: [{ from: "sender", to: "receiver" }] },
};
const bytes = Uint8Array.of(0, 1, 2, 255, 13, 10, 127);

function uploadOptions(filename: string, body: Uint8Array<ArrayBuffer>, to = "receiver"): RequestInit {
  return { method: "POST", headers: {
    "content-type": "application/octet-stream", "x-hub-file-name": encodeURIComponent(filename),
    "x-hub-file-recipient": to,
  }, body };
}

const GIB = 1024 ** 3;
type Sample = { os: string; disks: { name: string; total: number; free: number }[] } | "missing" | "stale";
/** A linux recipient whose root disk leaves exactly `room` bytes above the 10 GiB reserve (total 100 GiB). */
const roomy = (room: number): Sample => ({ os: "linux", disks: [{ name: "/", total: 100 * GIB, free: 10 * GIB + room }] });

function fixture(settings: HubConfig = config, location = ":memory:") {
  const db = openDb(location);
  const clock = { now: 1_800_000_000_000 };
  // Model a DB that has existing tables and enrollments, then upgrade in place.
  migrate(db, MIGRATIONS.filter((m) => !/^(019|021|022|023)_/.test(m.id)));
  for (const node of Object.keys(config.nodes)) {
    db.query("INSERT OR IGNORE INTO nodes (name, os, token_hash, scopes, enrolled_at) VALUES (?, 'linux', ?, 'dispatch,claim', ?)")
      .run(node, sha256hex(`${node}-fixture-token`), clock.now);
  }
  migrate(db, MIGRATIONS);
  let storage: IngestStorageProblem | undefined;
  const scratch = location === ":memory:" ? mkdtempSync(join(import.meta.dir, ".file-inbox-store-")) : undefined;
  const payloadDir = join(scratch ?? dirname(location), "file-inbox");
  // Every recipient reports a roomy root disk and the server has plenty of room, unless a test says otherwise.
  const samples = new Map<string, Sample>();
  let serverRoom: number | undefined = 1000 * GIB;
  const options = {
    db, config: settings, now: () => clock.now, checkIngestStorage: () => storage, payloadDir,
    serverRoom: () => serverRoom,
    recipientSample: (node: string): Sample => samples.get(node) ?? { os: "linux", disks: [{ name: "/", total: 1000 * GIB, free: 500 * GIB }] },
  };
  const server = createServer({
    ...options, fileInboxDir: payloadDir, fileInboxServerRoom: options.serverRoom,
    fileInboxRecipientSample: options.recipientSample, configVersion: "test", distDir: import.meta.dir, port: 0,
  });
  const url = `http://127.0.0.1:${server.port}`;
  function request(path: string, who: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (who) headers.set("authorization", `Bearer ${who}-fixture-token`);
    return fetch(`${url}${path}`, { ...init, headers });
  }
  return {
    db, clock, url, request, options,
    set storage(problem: IngestStorageProblem) { storage = problem; },
    sample(node: string, value: Sample) { samples.set(node, value); },
    set serverRoom(value: number | undefined) { serverRoom = value; },
    /** Replace a queued file's stored bytes (simulates corruption in transit or at rest). */
    setPayload(id: string, body: Uint8Array) { writeFileSync(payloadPath(payloadDir, id), body); },
    payloadDir,
    [Symbol.dispose]() {
      server.stop(true);
      db.close();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    },
  };
}

async function queue(f: ReturnType<typeof fixture>, filename = "Snapshot é.png") {
  const response = await f.request(endpoint, "sender", uploadOptions(filename, bytes));
  expect(response.status).toBe(201);
  return await response.json() as FileTransfer;
}

describe("file inbox API", () => {
  test("a queued transfer survives restart and a revoked route cannot read the pending bytes", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".file-inbox-restart-"));
    const location = join(dir, "hub.sqlite");
    try {
      let file: FileTransfer;
      {
        using source = fixture(config, location);
        file = await queue(source);
      }
      const path = endpoint + "/" + file.id + "/content";
      {
        using disabled = fixture({ ...config, file_inbox: { allow: [] } }, location);
        expect((await disabled.request(path, "receiver")).status).toBe(403);
      }
      {
        using restored = fixture(config, location);
        expect((await restored.request(path, "outsider")).status).toBe(404);
        expect(await (await restored.request(path, "receiver")).bytes()).toEqual(bytes);
        // Undelivered files never expire.
        restored.clock.now += 30 * FILE_INBOX_TTL_MS;
        pruneExpiredFiles(restored.db, restored.clock.now);
        expect(await (await restored.request(path, "receiver")).bytes()).toEqual(bytes);
        const receipt = await restored.request(endpoint + "/" + file.id + "/receipt", "receiver", { method: "POST", headers: { "x-hub-file-sha256": file.sha256 } });
        expect((await receipt.json() as FileTransfer).expires_at).toBe(restored.clock.now + FILE_INBOX_TTL_MS);
        restored.clock.now += FILE_INBOX_TTL_MS - 1;
        pruneExpiredFiles(restored.db, restored.clock.now);
        expect((await restored.request(endpoint + "/" + file.id + "/status", "sender")).status).toBe(200);
        restored.clock.now += 1;
        expect((await restored.request(endpoint + "/" + file.id + "/status", "sender")).status).toBe(404);
        pruneExpiredFiles(restored.db, restored.clock.now);
      }
      {
        using cleaned = fixture(config, location);
        expect(cleaned.db.query("SELECT count(*) AS n FROM file_inbox").get()).toEqual({ n: 0 });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queues with the recipient offline, scopes every action and records the first receipt", async () => {
    using f = fixture();
    const file = await queue(f);
    const path = `${endpoint}/${file.id}`;
    expect(file).toMatchObject({ sender: "sender", recipient: "receiver", filename: "Snapshot é.png", size: bytes.length, sha256: sha256hex(bytes), received_at: null });
    expect(file.expires_at).toBe(FILE_INBOX_NO_EXPIRY);
    expect((await f.request(endpoint, "")).status).toBe(401);
    expect((await f.request(endpoint, "outsider")).status).toBe(403);
    expect((await f.request(endpoint, "receiver", uploadOptions(file.filename, bytes, "sender"))).status).toBe(403);
    expect((await f.request(`${path}/content`, "outsider")).status).toBe(404);
    expect((await f.request(`${path}/content`, "sender")).status).toBe(404);
    expect((await f.request(`${path}/status`, "receiver")).status).toBe(404);
    expect(await (await f.request(endpoint, "receiver")).json()).toEqual({ files: [file] });
    expect(await (await f.request(`${path}/content`, "receiver")).bytes()).toEqual(bytes);
    expect(await (await f.request(`${path}/content`, "receiver")).bytes()).toEqual(bytes);
    const receipt = (digest: string) => ({ method: "POST", headers: { "x-hub-file-sha256": digest } });
    expect((await f.request(`${path}/receipt`, "receiver", receipt("0".repeat(64)))).status).toBe(409);
    expect((await f.request(`${path}/receipt`, "outsider", receipt(file.sha256))).status).toBe(404);
    f.clock.now += 5;
    const received = { ...file, received_at: f.clock.now, expires_at: f.clock.now + FILE_INBOX_TTL_MS };
    expect(await (await f.request(`${path}/receipt`, "receiver", receipt(file.sha256))).json()).toEqual(received);
    f.clock.now += 5;
    expect(await (await f.request(`${path}/receipt`, "receiver", receipt(file.sha256))).json()).toEqual(received);
    expect(await (await f.request(`${path}/status`, "sender")).json()).toEqual(received);
    expect((await f.request(`${path}/content`, "receiver")).status).toBe(409);
    expect(existsSync(payloadPath(f.payloadDir, file.id))).toBe(false);
  });

  test("requires both authenticated scopes and an active enrolled pair", async () => {
    using f = fixture();
    const file = await queue(f);
    f.db.exec("UPDATE nodes SET scopes = 'search' WHERE name = 'receiver'");
    expect((await f.request(endpoint, "receiver")).status).toBe(403);
    expect((await f.request(endpoint, "sender", uploadOptions(file.filename, bytes))).status).toBe(403);
    f.db.exec("UPDATE nodes SET scopes = 'dispatch,claim' WHERE name = 'receiver'");
    revokeNode(f.db, "sender", f.clock.now);
    expect(await (await f.request(endpoint, "receiver")).json()).toEqual({ files: [] });
    expect((await f.request(`${endpoint}/${file.id}/content`, "receiver")).status).toBe(404);
    expect((await f.request(endpoint, "sender", uploadOptions(file.filename, bytes))).status).toBe(401);
  });

  test("defaults to disabled, rejects unknown configured peers and disallows unsafe names", async () => {
    using f = fixture({ ...config, file_inbox: undefined });
    expect(hubConfigSchema.safeParse(config).success).toBe(true);
    expect(hubConfigSchema.safeParse({ ...config, file_inbox: { allow: [{ from: "unknown", to: "receiver" }] } }).success).toBe(false);
    expect(hubConfigSchema.safeParse({ ...config, file_inbox: { allow: [{ from: "sender", to: "sender" }] } }).success).toBe(false);
    expect((await f.request(endpoint, "sender", uploadOptions("report.json", bytes))).status).toBe(403);
    using g = fixture();
    for (const filename of ["../report.json", "a\\b", "a:b", "hi\nthere", "report.", "AUX .dat", "COM¹", ".env.local", "auth.json", "id_ed25519", "server.pem", "a\u202eb.txt", "a".repeat(161)]) {
      expect(validInboxFilename(filename)).toBe(false);
      expect((await g.request(endpoint, "sender", uploadOptions(filename, bytes))).status).toBe(400);
    }
    const empty = await g.request(endpoint, "sender", uploadOptions("empty.txt", new Uint8Array(0)));
    expect(empty.status).toBe(201);
    expect(await (await g.request(`${endpoint}/${(await empty.json() as FileTransfer).id}/content`, "receiver")).bytes()).toHaveLength(0);
  });

  test("needs a declared size, has no per-file cap, and keeps the row net and the server guard", async () => {
    using f = fixture();
    const file = await queue(f);
    f.db.exec("DELETE FROM file_inbox");
    // Without Content-Length the size cannot be checked up front.
    const unframed = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
    const init = uploadOptions("unframed.txt", bytes);
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer sender-fixture-token");
    const result = await new FileInbox(f.options).handle(new Request(`${f.url}${endpoint}`, { ...init, headers, body: unframed }), "127.0.0.1");
    expect(result.response.status).toBe(411);
    expect(await result.response.json()).toEqual({ error: "file_length_required" });
    // Larger than the old 8 MiB cap is fine.
    const big = await f.request(endpoint, "sender", uploadOptions("big.bin", new Uint8Array(FILE_INBOX_MAX_FILE_BYTES + 1)));
    expect(big.status).toBe(201);
    f.db.exec("DELETE FROM file_inbox");

    const insert = f.db.query(`INSERT INTO file_inbox
      (id,sender,recipient,filename,size,sha256,queued_at,expires_at)
      VALUES (?, 'sender', 'receiver', 'quota.txt', ?, ?, ?, NULL)`);
    const put = (n: number, size: number) => insert.run(`f${n.toString(16).padStart(32, "0")}`, size, file.sha256, f.clock.now);
    f.db.transaction(() => { for (let n = 0; n < FILE_INBOX_MAX_QUEUED_ROWS; n++) put(n, 0); })();
    expect((await f.request(endpoint, "sender", uploadOptions("quota.txt", bytes))).status).toBe(429);
    f.db.query("UPDATE file_inbox SET received_at = ?, expires_at = ? WHERE id = ?")
      .run(f.clock.now, f.clock.now + FILE_INBOX_TTL_MS, `f${"0".repeat(32)}`);
    await queue(f);
    f.clock.now += FILE_INBOX_TTL_MS;
    pruneExpiredFiles(f.db, f.clock.now);
    expect(f.db.query("SELECT count(*) AS n FROM file_inbox WHERE received_at IS NOT NULL").get()).toEqual({ n: 0 });

    f.storage = { status: 507, error: "insufficient_storage", message: "private\nfixture path" };
    const blocked = await f.request(endpoint, "sender", uploadOptions("guard.txt", bytes));
    expect(blocked.status).toBe(507);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(await blocked.json()).toEqual({ error: "insufficient_storage" });
  });
});

describe("file inbox queue hygiene", () => {
  const two: HubConfig = { ...config, file_inbox: { allow: [{ from: "sender", to: "receiver" }, { from: "sender", to: "outsider" }] } };
  function filler(f: ReturnType<typeof fixture>) {
    const insert = f.db.query(`INSERT INTO file_inbox (id,sender,recipient,filename,size,sha256,queued_at,expires_at)
      VALUES (?, 'sender', ?, 'fill.txt', ?, ?, ?, NULL)`);
    let n = 0;
    return (to: string, size: number, count: number) => {
      for (let i = 0; i < count; i++) insert.run(`f${(0xa0000 + n++).toString(16).padStart(32, "0")}`, to, size, "a".repeat(64), f.clock.now);
    };
  }

  test("the sender can list and cancel its undelivered files; nobody else can", async () => {
    using f = fixture();
    const file = await queue(f);
    expect(await (await f.request(`${endpoint}/outbox`, "sender")).json()).toEqual({ files: [{ ...file, deliverable: true }] });
    expect(await (await f.request(`${endpoint}/outbox`, "receiver")).json()).toEqual({ files: [] });
    expect((await f.request(`${endpoint}/${file.id}`, "receiver", { method: "DELETE" })).status).toBe(404);
    expect((await f.request(`${endpoint}/${file.id}`, "outsider", { method: "DELETE" })).status).toBe(404);
    expect((await f.request(`${endpoint}/${file.id}`, "sender", { method: "DELETE" })).status).toBe(204);
    expect(f.db.query("SELECT count(*) AS n FROM file_inbox").get()).toEqual({ n: 0 });
    expect((await f.request(`${endpoint}/${file.id}`, "sender", { method: "DELETE" })).status).toBe(404);

    const received = await queue(f);
    await f.request(`${endpoint}/${received.id}/receipt`, "receiver", { method: "POST", headers: { "x-hub-file-sha256": received.sha256 } });
    expect((await f.request(`${endpoint}/${received.id}`, "sender", { method: "DELETE" })).status).toBe(409);
    expect(await (await f.request(`${endpoint}/outbox`, "sender")).json()).toEqual({ files: [] });
  });

  test("each recipient's room is its own", async () => {
    using f = fixture(two);
    f.sample("receiver", roomy(100));
    filler(f)("receiver", 95, 1);
    expect((await f.request(endpoint, "sender", uploadOptions("a.txt", bytes))).status).toBe(507);
    expect((await f.request(endpoint, "sender", uploadOptions("a.txt", bytes, "outsider"))).status).toBe(201);
  });

  async function upload(f: ReturnType<typeof fixture>, inbox: FileInbox, to: string) {
    const init = uploadOptions("a.txt", bytes, to);
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer sender-fixture-token");
    headers.set("content-length", String(bytes.length));
    return (await inbox.handle(new Request(`${f.url}${endpoint}`, { ...init, headers }), "127.0.0.1")).response;
  }

  test("files on a removed route or for a revoked recipient are kept but never count toward a cap", async () => {
    // Only sender->outsider is allowed now; the receiver's queue is stranded.
    const narrowed: HubConfig = { ...config, file_inbox: { allow: [{ from: "sender", to: "outsider" }] } };
    using f = fixture(narrowed);
    const fill = filler(f);
    fill("receiver", 1000, 3);
    expect((await upload(f, new FileInbox(f.options), "outsider")).status).toBe(201);
    pruneExpiredFiles(f.db, f.clock.now + 365 * FILE_INBOX_TTL_MS);
    expect(f.db.query("SELECT recipient, count(*) AS n FROM file_inbox GROUP BY recipient ORDER BY recipient").all())
      .toEqual([{ recipient: "outsider", n: 1 }, { recipient: "receiver", n: 3 }]);
    const outbox = (await (await f.request(`${endpoint}/outbox`, "sender")).json() as { files: (FileTransfer & { deliverable: boolean })[] }).files;
    expect(outbox.filter((x) => !x.deliverable).map((x) => x.recipient)).toEqual(["receiver", "receiver", "receiver"]);
    expect(outbox.filter((x) => x.deliverable).map((x) => x.recipient)).toEqual(["outsider"]);

    // A revoked recipient's queue stops counting too, and is still stored.
    using g = fixture({ ...config, file_inbox: { allow: [{ from: "sender", to: "receiver" }, { from: "sender", to: "outsider" }] } });
    // Undelivered files for a recipient count against that recipient only, and only while deliverable.
    g.sample("outsider", roomy(100));
    filler(g)("outsider", 100, 2);
    const inbox = new FileInbox(g.options);
    expect((await upload(g, inbox, "outsider")).status).toBe(507);
    expect((await upload(g, inbox, "receiver")).status).toBe(201);
    g.db.exec("UPDATE nodes SET scopes = 'dispatch' WHERE name = 'outsider'");
    expect(inbox.recipientRoom("outsider")).toEqual({ room: 100, disk: "/" });
    expect(g.db.query("SELECT count(*) AS n FROM file_inbox WHERE recipient = 'outsider'").get()).toEqual({ n: 2 });
  });

  test("cancel loses cleanly to a receipt that lands first", async () => {
    using f = fixture();
    const file = await queue(f);
    // Simulate the receipt landing between cancel's read and its delete.
    const original = f.db.query.bind(f.db);
    let armed = true;
    (f.db as { query: typeof f.db.query }).query = ((sql: string) => {
      if (armed && sql.startsWith("DELETE FROM file_inbox WHERE id = ? AND sender = ?")) {
        armed = false;
        original("UPDATE file_inbox SET received_at = ?, expires_at = ? WHERE id = ?")
          .run(f.clock.now, f.clock.now + FILE_INBOX_TTL_MS, file.id);
      }
      return original(sql);
    }) as typeof f.db.query;
    const response = await f.request(`${endpoint}/${file.id}`, "sender", { method: "DELETE" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "file_already_received" });
    expect(f.db.query("SELECT received_at IS NOT NULL AS done FROM file_inbox").get()).toEqual({ done: 1 });
  });

  test("old clients still get a numeric expiry for queued files", async () => {
    using f = fixture();
    const file = await queue(f);
    const [listed] = (await (await f.request(endpoint, "receiver")).json() as { files: FileTransfer[] }).files;
    for (const seen of [file, listed!, await (await f.request(`${endpoint}/${file.id}/status`, "sender")).json() as FileTransfer]) {
      expect(seen.expires_at).toBe(FILE_INBOX_NO_EXPIRY);
    }
    expect(f.db.query("SELECT expires_at FROM file_inbox").get()).toEqual({ expires_at: null });
  });
});

describe("file inbox migration 021", () => {
  test("keeps queued rows without expiry and gives received rows a 24 h prune time", () => {
    const db = openDb(":memory:");
    try {
      migrate(db, MIGRATIONS.filter((m) => !/^02[123]_/.test(m.id)));
      db.exec("INSERT INTO nodes (name, os, scopes) VALUES ('sender', 'linux', ''), ('receiver', 'linux', '')");
      const insert = db.query(`INSERT INTO file_inbox (id,sender,recipient,filename,size,sha256,queued_at,expires_at,received_at,payload)
        VALUES (?, 'sender', 'receiver', 'a.txt', ?, ?, 10, ?, ?, ?)`);
      const later = Date.now() + 3_600_000;
      insert.run(`f${"1".repeat(32)}`, 1, "a".repeat(64), later, null, Uint8Array.of(7));
      insert.run(`f${"2".repeat(32)}`, 1, "a".repeat(64), later, 15, null);
      // Already expired under the old rules: must not come back.
      insert.run(`f${"4".repeat(32)}`, 1, "a".repeat(64), 20, null, Uint8Array.of(7));
      insert.run(`f${"5".repeat(32)}`, 1, "a".repeat(64), 20, 15, null);
      migrate(db, MIGRATIONS.filter((m) => !/^02[23]_/.test(m.id)));
      expect(db.query("SELECT id, expires_at, received_at, length(payload) AS n FROM file_inbox ORDER BY id").all()).toEqual([
        { id: `f${"1".repeat(32)}`, expires_at: null, received_at: null, n: 1 },
        { id: `f${"2".repeat(32)}`, expires_at: 15 + FILE_INBOX_TTL_MS, received_at: 15, n: null },
      ]);
      expect(() => db.query(`INSERT INTO file_inbox (id,sender,recipient,filename,size,sha256,queued_at,expires_at,received_at,payload)
        VALUES ('f${"3".repeat(32)}', 'sender', 'receiver', 'b.txt', 0, '${"a".repeat(64)}', 1, 5, NULL, x'')`).run()).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("file inbox migration 021 safety", () => {
  test("a failing statement aborts the migration with no data loss", () => {
    const db = openDb(":memory:");
    try {
      migrate(db, MIGRATIONS.filter((m) => !/^02[123]_/.test(m.id)));
      db.exec("INSERT INTO nodes (name, os, scopes) VALUES ('sender', 'linux', ''), ('receiver', 'linux', '')");
      db.query(`INSERT INTO file_inbox (id,sender,recipient,filename,size,sha256,queued_at,expires_at,received_at,payload)
        VALUES (?, 'sender', 'receiver', 'a.txt', 1, ?, 10, ?, NULL, ?)`).run(`f${"1".repeat(32)}`, "a".repeat(64), Date.now() + 3_600_000, Uint8Array.of(7));
      // A table in the way makes the first statement fail.
      db.exec("CREATE TABLE file_inbox_v2 (x)");
      expect(() => migrate(db, MIGRATIONS)).toThrow();
      expect(db.query("SELECT id, length(payload) AS n FROM file_inbox").all()).toEqual([{ id: `f${"1".repeat(32)}`, n: 1 }]);
      expect(db.query("SELECT 1 FROM schema_migrations WHERE id = '021_file_inbox_no_expiry'").get()).toBeNull();
      // A copy that loses rows is caught by the row-count check and rolled back too.
      db.exec("DROP TABLE file_inbox_v2");
      const m = MIGRATIONS.find((x) => x.id === "021_file_inbox_no_expiry")!;
      const lossy = { ...m, sql: (m.sql as string[]).map((q) => q.startsWith("INSERT INTO file_inbox_v2") ? q + " WHERE 0" : q) };
      expect(() => migrate(db, [lossy])).toThrow("copied 0 of 1");
      expect(db.query("SELECT count(*) AS n FROM file_inbox").get()).toEqual({ n: 1 });
      migrate(db, MIGRATIONS.filter((x) => !/^02[23]_/.test(x.id)));
      expect(db.query("SELECT expires_at FROM file_inbox").get()).toEqual({ expires_at: null });
    } finally {
      db.close();
    }
  });
});

describe("file inbox payload files (migration 022, sweep, streaming)", () => {
  const blobRow = `INSERT INTO file_inbox (id,sender,recipient,filename,size,sha256,queued_at,expires_at,received_at,payload)
    VALUES (?, 'sender', 'receiver', 'a.txt', ?, ?, 10, ?, ?, ?)`;
  function scratch() {
    const dir = mkdtempSync(join(import.meta.dir, ".file-inbox-022-"));
    return { dir, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
  }
  function legacyDb() {
    const db = openDb(":memory:");
    migrate(db, MIGRATIONS.filter((m) => !/^02[23]_/.test(m.id)));
    db.exec("INSERT INTO nodes (name, os, scopes) VALUES ('sender', 'linux', ''), ('receiver', 'linux', '')");
    return db;
  }

  test("022 moves undelivered BLOBs to files before dropping the column", () => {
    using d = scratch();
    const db = legacyDb();
    try {
      const queuedId = `f${"1".repeat(32)}`;
      const receivedId = `f${"2".repeat(32)}`;
      db.query(blobRow).run(queuedId, bytes.length, sha256hex(bytes), null, null, bytes);
      db.query(blobRow).run(receivedId, 1, "a".repeat(64), 15 + FILE_INBOX_TTL_MS, 15, null);
      // Without the export the guard refuses to drop the column.
      expect(() => migrate(db, MIGRATIONS)).toThrow();
      expect(db.query("SELECT length(payload) AS n FROM file_inbox WHERE id = ?").get(queuedId)).toEqual({ n: bytes.length });
      migrateServerDb(db, d.dir);
      expect([...readFileSync(payloadPath(d.dir, queuedId))]).toEqual([...bytes]);
      expect(existsSync(payloadPath(d.dir, receivedId))).toBe(false);
      const columns = (db.query("PRAGMA table_info(file_inbox)").all() as { name: string }[]).map((c) => c.name);
      expect(columns).not.toContain("payload");
      expect(db.query("SELECT count(*) AS n FROM file_inbox").get()).toEqual({ n: 2 });
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'file_inbox_exported'").get()).toBeNull();
      // Re-running is a no-op.
      expect(exportBlobPayloads(db, d.dir)).toBe(0);
    } finally {
      db.close();
    }
  });

  test("022 survives a crash after the files were written but before the DB committed", () => {
    using d = scratch();
    const db = legacyDb();
    try {
      const id = `f${"3".repeat(32)}`;
      db.query(blobRow).run(id, bytes.length, sha256hex(bytes), null, null, bytes);
      // Half-state: the file exists (even with stale bytes) but nothing was recorded.
      mkdirSync(d.dir, { recursive: true });
      writeFileSync(payloadPath(d.dir, id), "stale");
      writeFileSync(join(d.dir, ".tmp-left-over"), "x");
      expect(sweepPayloads(db, d.dir).removed).toBe(1);
      migrateServerDb(db, d.dir);
      expect([...readFileSync(payloadPath(d.dir, id))]).toEqual([...bytes]);
    } finally {
      db.close();
    }
  });

  test("the startup sweep removes temp files and payloads without an undelivered row", async () => {
    using f = fixture();
    const kept = await queue(f);
    const received = await queue(f);
    await f.request(`${endpoint}/${received.id}/receipt`, "receiver", { method: "POST", headers: { "x-hub-file-sha256": received.sha256 } });
    writeFileSync(payloadPath(f.payloadDir, received.id), "left by a crash after the receipt");
    writeFileSync(payloadPath(f.payloadDir, `f${"9".repeat(32)}`), "no row");
    writeFileSync(join(f.payloadDir, ".tmp-interrupted"), "partial");
    writeFileSync(join(f.payloadDir, "unrelated.txt"), "not ours");
    expect(sweepPayloads(f.db, f.payloadDir).removed).toBe(3);
    expect(readdirSync(f.payloadDir).toSorted()).toEqual([kept.id, "unrelated.txt"].toSorted());
  });

  test("upload, download and receipt round-trip through a private payload file", async () => {
    using f = fixture();
    const file = await queue(f);
    const path = payloadPath(f.payloadDir, file.id);
    expect([...readFileSync(path)]).toEqual([...bytes]);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(f.db.query("PRAGMA table_info(file_inbox)").all().some((c) => (c as { name: string }).name === "payload")).toBe(false);
    expect(await (await f.request(`${endpoint}/${file.id}/content`, "receiver")).bytes()).toEqual(bytes);
    await f.request(`${endpoint}/${file.id}/receipt`, "receiver", { method: "POST", headers: { "x-hub-file-sha256": file.sha256 } });
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(f.payloadDir)).toEqual([]);
  });

  test("an interrupted or oversized upload leaves no temp file and no row", async () => {
    using f = fixture();
    // Declared longer than sent: the body ends early.
    const init = uploadOptions("short.txt", bytes);
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer sender-fixture-token");
    headers.set("content-length", String(bytes.length + 5));
    const inbox = new FileInbox(f.options);
    const short = await inbox.handle(new Request(`${f.url}${endpoint}`, { ...init, headers, body: bytes }), "127.0.0.1");
    expect(short.response.status).toBe(400);
    // A stream that errors part-way.
    let sent = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(c) { if (sent++ < 2) c.enqueue(bytes); else c.error(new Error("connection reset")); },
    });
    headers.set("content-length", String(bytes.length * 3));
    const reset = await inbox.handle(new Request(`${f.url}${endpoint}`, { ...init, headers, body: broken }), "127.0.0.1");
    expect(reset.response.status).toBe(400);
    expect(existsSync(f.payloadDir) ? readdirSync(f.payloadDir) : []).toEqual([]);
    expect(f.db.query("SELECT count(*) AS n FROM file_inbox").get()).toEqual({ n: 0 });
    // Rejected for room before any byte is stored.
    f.sample("receiver", roomy(1));
    headers.set("content-length", String(bytes.length));
    const full = await inbox.handle(new Request(`${f.url}${endpoint}`, { ...init, headers, body: bytes }), "127.0.0.1");
    expect(full.response.status).toBe(507);
    expect(readdirSync(f.payloadDir)).toEqual([]);
  });

  test("a transfer may take longer than the stall limit as long as bytes keep moving, both ways", async () => {
    const chunks = 8, gap = 60, stall = 250; // 480 ms in all, never 250 ms without a byte
    const slow = (n = chunks) => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        async pull(c) { if (sent++ >= n) return c.close(); await Bun.sleep(gap); c.enqueue(new Uint8Array(1000)); },
      });
    };
    using server = Bun.serve({ port: 0, async fetch(req) {
      if (req.method === "POST") return Response.json({ got: (await req.arrayBuffer()).byteLength });
      return new Response(slow());
    } });
    const request = hubRequest(`http://127.0.0.1:${server.port}`, "t", stall);
    expect(await (await request("/up", { method: "POST", body: slow() })).json()).toEqual({ got: chunks * 1000 });
    expect((await (await request("/down")).arrayBuffer()).byteLength).toBe(chunks * 1000);
  });

  test("a transfer that stops moving ends at the stall limit, both ways", async () => {
    const stuck = () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(1000)); } });
    using server = Bun.serve({ port: 0, async fetch(req) {
      if (req.method === "POST") { await req.arrayBuffer().catch(() => {}); return Response.json({}); }
      return new Response(stuck());
    } });
    const request = hubRequest(`http://127.0.0.1:${server.port}`, "t", 150);
    await expect(request("/up", { method: "POST", body: stuck() })).rejects.toThrow("Could not reach Hub");
    const down = await request("/down");
    await expect(down.arrayBuffer()).rejects.toThrow();
  }, 5_000);

  test("a file that would nearly fill the recipient's disk is not downloaded and stays queued", async () => {
    using f = fixture();
    const file = await queue(f);
    using d = scratch();
    const calls: string[] = [];
    const real = hubRequest(f.url, "receiver-fixture-token");
    const request: HubRequest = (path, init) => { calls.push(path); return real(path, init); };
    await expect(receiveTransfer(request, file.id, d.dir, () => GIB + file.size - 1)).rejects.toThrow("Not enough free disk space here");
    expect(calls.some((c) => c.endsWith("/content") || c.endsWith("/receipt"))).toBe(false);
    expect(f.db.query("SELECT received_at FROM file_inbox WHERE id = ?").get(file.id)).toEqual({ received_at: null });
    // Room again, or a disk that can't be read, and it arrives.
    expect((await receiveTransfer(request, file.id, d.dir, () => GIB + file.size)).file.received_at).not.toBeNull();
    const second = await queue(f);
    expect((await receiveTransfer(request, second.id, d.dir, () => undefined)).file.received_at).not.toBeNull();
  });

  test("cancel deletes the payload file", async () => {
    using f = fixture();
    const file = await queue(f);
    expect((await f.request(`${endpoint}/${file.id}`, "sender", { method: "DELETE" })).status).toBe(204);
    expect(readdirSync(f.payloadDir)).toEqual([]);
  });

  test("memory stays bounded: both sides stop pulling past the expected size", async () => {
    using d = scratch();
    let pulled = 0;
    const endless = () => new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024)); } });
    await expect(spoolBody(d.dir, endless(), 256 * 1024)).rejects.toThrow();
    expect(pulled).toBeLessThanOrEqual(6);
    expect(readdirSync(d.dir)).toEqual([]);
    pulled = 0;
    const inbox = join(d.dir, "inbox");
    mkdirSync(inbox, { mode: 0o700 });
    chmodSync(d.dir, 0o700);
    const target = join(inbox, "big.bin");
    await expect(saveInboxStream(target, { size: 256 * 1024, sha256: "0".repeat(64) }, endless())).rejects.toThrow("SHA-256 verification");
    expect(pulled).toBeLessThanOrEqual(6);
    expect(readdirSync(inbox)).toEqual([]);
    // The inbox paths no longer use the buffered reader.
    const sources = ["src/server/file-inbox.ts", "src/cli/file-transfer.ts"].map((p) => readFileSync(resolve(p), "utf8"));
    expect(sources[0]).not.toContain("readFileBody(");
    expect(sources[1]!.slice(sources[1]!.indexOf("export async function receiveTransfer"))).not.toContain("download(");
  });

  test("a hash mismatch on receive means no receipt and no saved file", async () => {
    using f = fixture();
    const file = await queue(f);
    f.setPayload(file.id, Uint8Array.from(bytes, (b) => b ^ 1));
    using d = scratch();
    const calls: string[] = [];
    const real = hubRequest(f.url, "receiver-fixture-token");
    const request: HubRequest = (path, init) => { calls.push(`${init?.method ?? "GET"} ${path}`); return real(path, init); };
    await expect(receiveTransfer(request, file.id, d.dir)).rejects.toThrow("SHA-256 verification");
    expect(calls.some((c) => c.endsWith("/receipt"))).toBe(false);
    expect(readdirSync(join(d.dir, "inbox", file.id))).toEqual([]);
  });
});

describe("file inbox review fixes", () => {
  function scratch() {
    const dir = mkdtempSync(join(import.meta.dir, ".file-inbox-fix-"));
    return { dir, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
  }

  test("the periodic sweep keeps fresh upload temps and retries undeleted payloads", async () => {
    using f = fixture();
    const file = await queue(f);
    const received = await queue(f);
    await f.request(`${endpoint}/${received.id}/receipt`, "receiver", { method: "POST", headers: { "x-hub-file-sha256": received.sha256 } });
    // As if the receipt's delete had failed (Windows, file open by a download).
    writeFileSync(payloadPath(f.payloadDir, received.id), bytes);
    const fresh = join(f.payloadDir, ".tmp-in-flight");
    const old = join(f.payloadDir, ".tmp-abandoned");
    writeFileSync(fresh, "x");
    writeFileSync(old, "x");
    const hourAgo = new Date(Date.now() - STALE_TEMP_MS - 1000);
    utimesSync(old, hourAgo, hourAgo);
    expect(sweepPayloads(f.db, f.payloadDir, STALE_TEMP_MS).removed).toBe(2);
    expect(readdirSync(f.payloadDir).toSorted()).toEqual([".tmp-in-flight", file.id].toSorted());
  });

  test("a delete that fails is tolerated and left for the sweep", () => {
    using d = scratch();
    const id = `f${"7".repeat(32)}`;
    // A directory in the payload's place cannot be unlinked: removePayload reports it without throwing.
    mkdirSync(join(d.dir, id), { recursive: true });
    expect(removePayload(d.dir, id)).toBe(false);
    expect(removePayload(d.dir, `f${"8".repeat(32)}`)).toBe(true);
  });

  test.skipIf(process.platform === "win32")("an existing payload folder is tightened to 0700", () => {
    using d = scratch();
    const dir = join(d.dir, "file-inbox");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    ensurePayloadDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("the agent removes stale .partial files and keeps fresh ones and saved files", () => {
    using d = scratch();
    const transfer = join(d.dir, "inbox", `f${"6".repeat(32)}`);
    mkdirSync(transfer, { recursive: true });
    const stale = join(transfer, ".partial-old");
    const fresh = join(transfer, ".partial-new");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "x");
    writeFileSync(join(transfer, "saved.png"), "x");
    const old = new Date(Date.now() - STALE_PARTIAL_MS - 1000);
    utimesSync(stale, old, old);
    expect(sweepStalePartials(d.dir)).toBe(1);
    expect(readdirSync(transfer).toSorted()).toEqual([".partial-new", "saved.png"]);
    expect(sweepStalePartials(join(d.dir, "missing"))).toBe(0);
  });

  test("aborting an upload stream closes the file and ends the stream", async () => {
    using d = scratch();
    const path = join(d.dir, "upload.bin");
    writeFileSync(path, new Uint8Array(1024 * 1024));
    const source = openOutboxStream(path, []);
    const reader = source.body.getReader();
    await reader.read();
    source.abort();
    await expect(reader.read()).rejects.toThrow("stopped before the file was sent");
    await expect(source.digest).rejects.toThrow();
  });
});

describe("file inbox admission by free space", () => {
  function send(f: ReturnType<typeof fixture>, body: ReadableStream<Uint8Array>, size: number, inbox = new FileInbox(f.options)) {
    const to = "receiver";
    const init = uploadOptions("room.bin", bytes, to);
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer sender-fixture-token");
    headers.set("content-length", String(size));
    return inbox.handle(new Request(`${f.url}${endpoint}`, { ...init, headers, body }), "127.0.0.1");
  }

  test("admits within the allowance and refuses past it, counting undelivered files", async () => {
    using f = fixture();
    f.sample("receiver", roomy(bytes.length * 2));
    expect((await f.request(endpoint, "sender", uploadOptions("one.bin", bytes))).status).toBe(201);
    expect((await f.request(endpoint, "sender", uploadOptions("two.bin", bytes))).status).toBe(201);
    const over = await f.request(endpoint, "sender", uploadOptions("three.bin", bytes));
    expect(over.status).toBe(507);
    expect(await over.json()).toEqual({ error: "recipient_storage_full", node: "receiver", room_gib: 0 });
    // A received file is on the recipient's disk already (its sample reflects it), so it stops counting.
    const [first] = (await (await f.request(endpoint, "receiver")).json() as { files: FileTransfer[] }).files;
    await f.request(`${endpoint}/${first!.id}/receipt`, "receiver", { method: "POST", headers: { "x-hub-file-sha256": first!.sha256 } });
    expect((await f.request(endpoint, "sender", uploadOptions("three.bin", bytes))).status).toBe(201);
  });

  test("the reserve is min(10 GiB, 10% of the disk)", () => {
    const allowance = (total: number, free: number) => diskAllowance({ name: "/", total, free });
    // Big disks keep 10 GiB, however big they are.
    expect(allowance(500 * GIB, 40 * GIB)).toBe(30 * GIB);
    expect(allowance(4000 * GIB, 40 * GIB)).toBe(30 * GIB);
    // Small disks keep a tenth.
    expect(allowance(50 * GIB, 20 * GIB)).toBe(15 * GIB);
    expect(allowance(30 * GIB, 8 * GIB)).toBe(5 * GIB);
    // Both rules agree at 100 GiB; on either side the smaller one counts.
    expect(allowance(100 * GIB, 30 * GIB)).toBe(20 * GIB);
    expect(allowance(90 * GIB, 30 * GIB)).toBe(21 * GIB);
    expect(allowance(110 * GIB, 30 * GIB)).toBe(20 * GIB);
    // Nothing fits at or below the reserve; one byte above it leaves one byte.
    expect(allowance(500 * GIB, 10 * GIB + 1)).toBe(1);
    expect(allowance(500 * GIB, 10 * GIB)).toBe(0);
    expect(allowance(500 * GIB, 2 * GIB)).toBe(0);
    expect(allowance(50 * GIB, 5 * GIB)).toBe(0);
  });

  test("a big, fairly full disk takes an ordinary file and still keeps its 10 GiB", async () => {
    using f = fixture();
    const body = () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    // A reserve of 10% (93 GiB) would refuse this one.
    f.sample("receiver", { os: "windows", disks: [{ name: "C:", total: 930 * GIB, free: 57 * GIB }] });
    const inbox = new FileInbox(f.options);
    expect(inbox.recipientRoom("receiver")).toEqual({ room: 47 * GIB, disk: "C:" });
    // Admitted: the empty body then fails the declared size, which is only checked after admission.
    expect(await (await send(f, body(), 343 * 1024 * 1024, inbox)).response.json()).toEqual({ error: "incomplete_file_body" });
    expect(await (await send(f, body(), 47 * GIB, inbox)).response.json()).toEqual({ error: "incomplete_file_body" });
    const over = await send(f, body(), 47 * GIB + 1, inbox);
    expect(over.response.status).toBe(507);
    expect(await over.response.json()).toEqual({ error: "recipient_storage_full", node: "receiver", room_gib: 47 });
  });

  test("refuses when the recipient's sample is missing or stale, naming the node", async () => {
    using f = fixture();
    for (const state of ["missing", "stale"] as const) {
      f.sample("receiver", state);
      const response = await f.request(endpoint, "sender", uploadOptions("a.bin", bytes));
      expect(response.status).toBe(503);
      const body = await response.json() as { error: string; node: string; message: string };
      expect(body.error).toBe("recipient_storage_unknown");
      expect(body.message).toContain("receiver");
    }
    expect(existsSync(f.payloadDir) ? readdirSync(f.payloadDir) : []).toEqual([]);
  });

  test("machine-status samples count as fresh for 2 minutes and only for the current enrollment", () => {
    const db = openDb(":memory:");
    try {
      migrate(db, MIGRATIONS);
      db.exec("INSERT INTO nodes (name, os, token_hash, scopes, enrolled_at) VALUES ('laptop', 'windows', 'h1', 'claim', 1)");
      const clock = { now: 1_000_000 };
      const status = new MachineStatus(db, config, () => clock.now);
      expect(status.freshSample("laptop", FILE_INBOX_SAMPLE_MAX_AGE_MS)).toBe("missing");
      const snap = { host: "L", os: "windows", cpu: 1, cores: 4, mem_total: 1, mem_used: 0, disks: [{ name: "C:", total: 2, free: 1 }], counts: {}, jobs: [] };
      status.put("laptop", snap, "h1");
      clock.now += FILE_INBOX_SAMPLE_MAX_AGE_MS;
      expect(status.freshSample("laptop", FILE_INBOX_SAMPLE_MAX_AGE_MS)).toEqual(snap);
      clock.now += 1;
      expect(status.freshSample("laptop", FILE_INBOX_SAMPLE_MAX_AGE_MS)).toBe("stale");
      status.put("laptop", snap, "old-token");
      expect(status.freshSample("laptop", FILE_INBOX_SAMPLE_MAX_AGE_MS)).toBe("missing");
    } finally {
      db.close();
    }
  });

  test("picks the disk the inbox lands on: C: on Windows, / on Linux, the smaller of / and C: on WSL, data/home first", () => {
    const d = (name: string, free = 100 * GIB) => ({ name, total: 1000 * GIB, free });
    expect(inboxDisks("windows", [d("D:"), d("C:"), d("E:")]).map((x) => x.name)).toEqual(["C:"]);
    expect(inboxDisks("linux", [d("/boot"), d("/")]).map((x) => x.name)).toEqual(["/"]);
    expect(inboxDisks("linux", [d("/ (WSL)"), d("C: (Windows)"), d("D: (Windows)")]).map((x) => x.name)).toEqual(["/ (WSL)", "C: (Windows)"]);
    expect(inboxDisks("linux", [d("/"), d("/home")]).map((x) => x.name)).toEqual(["/home"]);
    expect(inboxDisks("windows", [d("D:")])).toEqual([]);
  });

  test("WSL recipients are limited by the Windows disk behind them; no usable disk means unknown", async () => {
    using f = fixture();
    f.sample("receiver", { os: "linux", disks: [
      { name: "/ (WSL)", total: 1000 * GIB, free: 900 * GIB },
      { name: "C: (Windows)", total: 100 * GIB, free: 10 * GIB + 3 },
    ] });
    const inbox = new FileInbox(f.options);
    expect(inbox.recipientRoom("receiver")).toEqual({ room: 3, disk: "C: (Windows)" });
    f.sample("receiver", { os: "windows", disks: [{ name: "C:\\", total: 100 * GIB, free: 10 * GIB + 4 }] });
    expect(inbox.recipientRoom("receiver")).toEqual({ room: 4, disk: "C:\\" });
    // A fresh sample with no recognisable disk is its own error, not a reporter problem.
    f.sample("receiver", { os: "windows", disks: [{ name: "D:", total: 100 * GIB, free: 90 * GIB }] });
    expect(inbox.recipientRoom("receiver")).toBe("no_disk");
    const response = await f.request(endpoint, "sender", uploadOptions("a.bin", bytes));
    expect(response.status).toBe(503);
    const body = await response.json() as { error: string; message: string };
    expect(body.error).toBe("recipient_storage_disk_unknown");
    expect(body.message).toContain("no disk Hub recognises");
    await expect(hubRequest(f.url, "sender-fixture-token")(endpoint, uploadOptions("a.bin", bytes))).rejects.toThrow("did not recognise receiver's inbox disk");
  });

  test("concurrent uploads to one recipient cannot both pass", async () => {
    using f = fixture();
    f.sample("receiver", roomy(150));
    const gate = Promise.withResolvers<void>();
    const slow = () => new ReadableStream<Uint8Array>({
      async pull(c) { await gate.promise; c.enqueue(new Uint8Array(100)); c.close(); },
    });
    const inbox = new FileInbox(f.options);
    const call = (body: ReadableStream<Uint8Array>) => {
      const init = uploadOptions("race.bin", bytes);
      const headers = new Headers(init.headers);
      headers.set("authorization", "Bearer sender-fixture-token");
      headers.set("content-length", "100");
      return inbox.handle(new Request(`${f.url}${endpoint}`, { ...init, headers, body, duplex: "half" } as RequestInit), "127.0.0.1");
    };
    const a = call(slow());
    const b = call(slow());
    await Bun.sleep(20);
    gate.resolve();
    const statuses = (await Promise.all([a, b])).map((r) => r.response.status).toSorted();
    expect(statuses).toEqual([201, 507]);
    expect(inbox.recipientRoom("receiver")).toEqual({ room: 50, disk: "/" });
  });

  test("streams a 100 MiB upload with no per-file cap", async () => {
    using f = fixture();
    const size = 100 * 1024 * 1024;
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (sent >= size) c.close(); else { sent += chunk.length; c.enqueue(chunk); } },
    });
    const before = process.memoryUsage().rss;
    const { response } = await send(f, body, size);
    expect(response.status).toBe(201);
    const file = await response.json() as FileTransfer;
    expect(file.size).toBe(size);
    expect(statSync(payloadPath(f.payloadDir, file.id)).size).toBe(size);
    // Loose bound: a buffered read would add at least the file's size.
    expect(process.memoryUsage().rss - before).toBeLessThan(size);
  }, 30_000);

  test("refuses when the server lacks room above its reserve, or cannot tell", async () => {
    using f = fixture();
    f.serverRoom = bytes.length - 1;
    const tight = await f.request(endpoint, "sender", uploadOptions("a.bin", bytes));
    expect(tight.status).toBe(507);
    expect(await tight.json()).toEqual({ error: "insufficient_storage" });
    f.serverRoom = undefined;
    expect((await f.request(endpoint, "sender", uploadOptions("a.bin", bytes))).status).toBe(503);
    f.serverRoom = bytes.length;
    expect((await f.request(endpoint, "sender", uploadOptions("a.bin", bytes))).status).toBe(201);
  });

  test("hub files send explains how much room the recipient has", async () => {
    using f = fixture();
    f.sample("receiver", roomy(3 * 1024 * 1024));
    const request = hubRequest(f.url, "sender-fixture-token");
    const init = uploadOptions("a.bin", new Uint8Array(4 * 1024 * 1024));
    await expect(request(endpoint, init)).rejects.toThrow("receiver has room for under 1 GiB more inbox files (free space minus a reserve of 10 GiB or 10% of the disk, whichever is smaller,");
    // Coarse and without the disk name: 2.9 GiB of room reads as "about 2 GiB".
    f.sample("receiver", roomy(2.9 * GIB));
    const tooBig = await f.request(endpoint, "sender", uploadOptions("a.bin", new Uint8Array(0)).headers ? (() => {
      const headers = new Headers(uploadOptions("a.bin", bytes).headers);
      headers.set("authorization", "Bearer sender-fixture-token");
      headers.set("content-length", String(3 * GIB));
      return { method: "POST", headers, body: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }), duplex: "half" } as RequestInit;
    })() : undefined);
    expect(tooBig.status).toBe(507);
    expect(await tooBig.json()).toEqual({ error: "recipient_storage_full", node: "receiver", room_gib: 2 });
  });

  test("server room counts only the unwritten part of uploads in progress", async () => {
    using f = fixture();
    f.serverRoom = 150;
    const gate = Promise.withResolvers<void>();
    let step = 0;
    // 60 bytes arrive at once (now on disk, so live free space already reflects them), then it waits.
    const slow = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (step++ === 0) { c.enqueue(new Uint8Array(60)); return; }
        await gate.promise; c.enqueue(new Uint8Array(40)); c.close();
      },
    });
    const inbox = new FileInbox(f.options);
    const first = send(f, slow, 100, inbox);
    await Bun.sleep(30);
    // Live room dropped by the 60 written bytes; 40 remain unwritten. Room for 100 more needs 140 > 90.
    f.serverRoom = 90;
    expect((await send(f, new ReadableStream({ start(c) { c.enqueue(new Uint8Array(50)); c.close(); } }), 50, inbox)).response.status).toBe(201);
    expect((await send(f, new ReadableStream({ start(c) { c.enqueue(new Uint8Array(51)); c.close(); } }), 51, inbox)).response.status).toBe(507);
    gate.resolve();
    expect((await first).response.status).toBe(201);
  });

  test("a long upload stops with 507 when the server drops below its reserve mid-stream", async () => {
    using f = fixture();
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const size = 200 * 1024 * 1024;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += chunk.length;
        // After ~70 MiB the disk fills up.
        if (sent > 70 * 1024 * 1024) f.serverRoom = 0;
        c.enqueue(chunk);
        if (sent >= size) c.close();
      },
    });
    const { response } = await send(f, body, size);
    expect(response.status).toBe(507);
    expect(await response.json()).toEqual({ error: "insufficient_storage" });
    expect(sent).toBeLessThan(size);
    expect(readdirSync(f.payloadDir)).toEqual([]);
    expect(f.db.query("SELECT count(*) AS n FROM file_inbox").get()).toEqual({ n: 0 });
    // The ingest guard is re-checked the same way.
    f.serverRoom = 1000 * GIB;
    let more = 0;
    const second = new ReadableStream<Uint8Array>({
      pull(c) {
        more += chunk.length;
        if (more > 70 * 1024 * 1024) f.storage = { status: 507, error: "insufficient_storage", message: "x" };
        c.enqueue(chunk);
        if (more >= size) c.close();
      },
    });
    expect((await send(f, second, size)).response.status).toBe(507);
    expect(readdirSync(f.payloadDir)).toEqual([]);
  }, 30_000);

  test("createStorageRoom subtracts the reserve and reports unknown", () => {
    const room = createStorageRoom("/data", { url: "http://x", listen: "x", ingest_min_free_gib: 10, ingest_host_volume: "" } as never, () => 25 * GIB);
    expect(room()).toBe(15 * GIB);
    const broken = createStorageRoom("/data", { url: "http://x", listen: "x", ingest_host_volume: "" } as never, () => { throw new Error("no"); });
    expect(broken()).toBeUndefined();
  });
});

describe("file inbox CLI", () => {
  test("rejects protected paths, verifies pickup and preserves existing files", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".file-inbox-test-"));
    using f = fixture({ ...config, nodes: { ...config.nodes, sender: { ...config.nodes.sender!, protected_paths: [join(dir, "private")] } } });
    const work = join(dir, "work");
    const data = join(dir, "data");
    mkdirSync(work);
    mkdirSync(join(dir, "private"));
    const filename = "Snapshot é.png";
    const source = join(work, filename);
    const protectedSource = join(dir, "private", "should-never-appear.txt");
    writeFileSync(source, bytes);
    writeFileSync(protectedSource, bytes);
    for (const node of ["sender", "receiver"]) {
      mkdirSync(join(dir, node));
      writeFileSync(join(dir, node, "node.json"), JSON.stringify({ server_url: f.url, node, token: `${node}-fixture-token` }));
    }
    async function cli(node: string, ...args: string[]) {
      const p = Bun.spawn([process.execPath, resolve("src/bin.ts"), "files", ...args], {
        env: { ...process.env, HUB_URL: f.url, HUB_CONFIG_DIR: join(dir, node), HUB_DATA_DIR: data, HUB_RUN_PROFILE: "edit" },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([p.exited, p.stdout.text(), p.stderr.text()]);
      return { code, out, err };
    }
    const send = (path: string) => cli("sender", "send", "--to", "receiver", "--", path);
    try {
      const rejected = await send(protectedSource);
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain("protected paths");
      expect(rejected.err).not.toContain("should-never-appear.txt");
      if (process.platform !== "win32") {
        const toLink = join(dir, "link");
        symlinkSync(work, toLink, "dir");
        expect((await send(join(toLink, filename))).code).toBe(1);
        const hardlink = join(work, "copy.png");
        linkSync(source, hardlink);
        expect((await send(hardlink)).code).toBe(1);
      }
      const other = join(work, "independent");
      mkdirSync(other);
      const independent = join(other, filename);
      writeFileSync(independent, bytes);

      const queued = await send(independent);
      expect(queued.code).toBe(0);
      expect(queued.out).toContain("queued for receiver");
      expect(queued.out).not.toContain(independent);
      const id = queued.out.split(" ")[0]!;
      const destination = join(data, "inbox", id, filename);
      expect(existsSync(destination)).toBe(false);
      expect((await cli("receiver", "inbox")).out).toContain(filename);
      f.setPayload(id, Uint8Array.from(bytes, (b) => b ^ 1));
      expect((await cli("receiver", "receive", id)).err).toContain("SHA-256 verification");
      expect(existsSync(destination)).toBe(false);
      expect((await cli("sender", "status", id)).out).toContain("queued");
      f.setPayload(id, bytes);
      const received = await cli("receiver", "receive", id);
      expect(received.code).toBe(0);
      expect(received.out).toContain("received by receiver");
      expect([...readFileSync(destination)]).toEqual([...bytes]);
      expect((await cli("receiver", "receive", id)).code).toBe(0);
      expect((await cli("sender", "status", id)).out).toContain("received by receiver");

      const duplicate = await queue(f, filename);
      expect((await cli("receiver", "receive", duplicate.id)).code).toBe(0);
      expect([...readFileSync(join(data, "inbox", duplicate.id, filename))]).toEqual([...bytes]);

      const another = await queue(f, filename);
      const anotherPath = join(data, "inbox", another.id, filename);
      mkdirSync(join(data, "inbox", another.id), { mode: 0o700 });
      writeFileSync(anotherPath, "untouched");
      expect((await cli("receiver", "receive", another.id)).code).toBe(1);
      expect(readFileSync(anotherPath, "utf8")).toBe("untouched");
      expect([...readFileSync(destination)]).toEqual([...bytes]);
      expect((await cli("sender", "status", another.id)).out).toContain("queued");
      expect((await cli("sender", "outbox")).out).toContain(`${another.id}  queued  receiver`);
      expect((await cli("receiver", "cancel", another.id)).code).toBe(1);
      const cancelled = await cli("sender", "cancel", another.id);
      expect(cancelled.code).toBe(0);
      expect(cancelled.out).toContain("cancelled");
      expect((await cli("sender", "outbox")).out).toContain("No sent files are waiting");
      expect((await cli("sender", "cancel", id)).code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("agent inbox auto-receive", () => {
  function receiver(f: ReturnType<typeof fixture>, data: string, extra: Partial<InboxReceiverOptions> = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const real = hubRequest(f.url, "receiver-fixture-token");
    const request: HubRequest = (path, init) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      return real(path, init);
    };
    const r = createInboxReceiver({
      serverUrl: f.url, token: "receiver-fixture-token", dataDir: data, now: () => f.clock.now,
      log: (level, msg) => logs.push(`${level} ${msg}`), request, intervalMs: 30_000, disabledBackoffMs: 600_000, ...extra,
    });
    return { r, calls, logs };
  }
  function tempData() {
    const dir = mkdtempSync(join(import.meta.dir, ".file-inbox-agent-"));
    return { dir, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
  }

  test("receives queued files, posting the receipt only after the SHA-256 verifies", async () => {
    using f = fixture();
    using d = tempData();
    const one = await queue(f, "one.png");
    const two = await queue(f, "two.png");
    const { r, calls, logs } = receiver(f, d.dir);
    expect(await r.tick()).toBe(30_000);
    for (const file of [one, two]) {
      expect([...readFileSync(join(d.dir, "inbox", file.id, file.filename))]).toEqual([...bytes]);
      expect(calls.indexOf(`POST /v1/files/${file.id}/receipt`)).toBeGreaterThan(calls.indexOf(`GET /v1/files/${file.id}/content`));
    }
    expect(logs.toSorted()).toEqual([one, two].map((file) =>
      `info inbox: received ${file.filename} from sender -> ${join(d.dir, "inbox", file.id, file.filename)}`).toSorted());
    expect(f.db.query("SELECT count(*) AS n FROM file_inbox WHERE received_at IS NULL").get()).toEqual({ n: 0 });
    calls.length = 0;
    expect(await r.tick()).toBe(30_000);
    expect(calls).toEqual(["GET /v1/files"]);
  });

  test("skips the download for a file already verified locally and bounds each pass", async () => {
    using f = fixture();
    using d = tempData();
    const files = [];
    for (let n = 0; n < INBOX_FILES_PER_TICK + 1; n++) files.push(await queue(f, `n${n}.png`));
    mkdirSync(join(d.dir, "inbox", files[0]!.id), { recursive: true, mode: 0o700 });
    chmodSync(join(d.dir, "inbox"), 0o700);
    writeFileSync(join(d.dir, "inbox", files[0]!.id, files[0]!.filename), bytes, { mode: 0o600 });
    const { r, calls } = receiver(f, d.dir);
    expect(await r.tick()).toBe(1_000);
    expect(calls.filter((c) => c.endsWith("/receipt"))).toHaveLength(INBOX_FILES_PER_TICK);
    expect(await r.tick()).toBe(30_000);
    // Files share queued_at, so which pass handles the pre-saved one depends on the random IDs.
    expect(calls).not.toContain(`GET /v1/files/${files[0]!.id}/content`);
    expect(calls).toContain(`POST /v1/files/${files[0]!.id}/receipt`);
    expect(f.db.query("SELECT count(*) AS n FROM file_inbox WHERE received_at IS NULL").get()).toEqual({ n: 0 });
  });

  test("a file that fails verification gets no receipt and is retried later, not every pass", async () => {
    using f = fixture();
    using d = tempData();
    const file = await queue(f, "bad.png");
    f.setPayload(file.id, Uint8Array.from(bytes, (b) => b ^ 1));
    const { r, calls, logs } = receiver(f, d.dir);
    await r.tick();
    expect(calls.some((c) => c.endsWith("/receipt"))).toBe(false);
    expect(existsSync(join(d.dir, "inbox", file.id, file.filename))).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("SHA-256 verification");
    calls.length = 0;
    await r.tick();
    expect(calls).toEqual(["GET /v1/files"]);
    f.setPayload(file.id, bytes);
    f.clock.now += 60_000;
    await r.tick();
    expect(calls).toContain(`POST /v1/files/${file.id}/receipt`);
    expect([...readFileSync(join(d.dir, "inbox", file.id, file.filename))]).toEqual([...bytes]);
  });

  test("backs off to the disabled interval on 403 and logs once", async () => {
    using f = fixture({ ...config, file_inbox: undefined });
    using d = tempData();
    const { r, logs } = receiver(f, d.dir);
    expect(await r.tick()).toBe(600_000);
    expect(await r.tick()).toBe(600_000);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Hub file handoffs are disabled.");
    using g = fixture({ ...config, file_inbox: { allow: [{ from: "receiver", to: "sender" }] } });
    const denied = receiver(g, d.dir);
    expect(await denied.r.tick()).toBe(600_000);
  });

  test("a 403 on a per-file call pauses the whole pass", async () => {
    using f = fixture();
    using d = tempData();
    await queue(f, "a.png");
    await queue(f, "b.png");
    const calls: string[] = [];
    const logs: string[] = [];
    const real = hubRequest(f.url, "receiver-fixture-token");
    const r = createInboxReceiver({
      serverUrl: f.url, token: "t", dataDir: d.dir, log: (_l, m) => logs.push(m), intervalMs: 30_000, disabledBackoffMs: 600_000,
      request: async (path, init) => {
        calls.push(path);
        if (path !== endpoint) throw new FileCommandError("Hub file handoffs are disabled.", 403, "file_inbox_disabled");
        return real(path, init);
      },
    });
    expect(await r.tick()).toBe(600_000);
    expect(calls).toHaveLength(2);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("paused");
  });

  test("survives network and unexpected errors with growing backoff", async () => {
    using d = tempData();
    const logs: string[] = [];
    let failure: Error = new FileCommandError("Could not reach Hub for the file handoff.", 0);
    const r = createInboxReceiver({
      serverUrl: "http://127.0.0.1:1", token: "t", dataDir: d.dir, log: (_l, m) => logs.push(m), intervalMs: 30_000,
      request: async () => { throw failure; },
    });
    expect(await r.tick()).toBe(30_000);
    expect(await r.tick()).toBe(60_000);
    failure = new TypeError("boom");
    expect(await r.tick()).toBe(120_000);
    expect(logs.at(-1)).toContain("unexpected error: boom");
  });

  test("runs one pass at a time", async () => {
    using f = fixture();
    using d = tempData();
    await queue(f);
    const { r, calls } = receiver(f, d.dir);
    const [a, b] = [r.tick(), r.tick()];
    expect(a).toBe(b);
    await a;
    expect(calls.filter((c) => c === "GET /v1/files")).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith("/receipt"))).toHaveLength(1);
  });

  test("HUB_INBOX_AUTO_RECEIVE=0 turns it off; on by default", () => {
    expect(inboxAutoReceiveEnabled(undefined)).toBe(true);
    expect(inboxAutoReceiveEnabled("1")).toBe(true);
    expect(inboxAutoReceiveEnabled("0")).toBe(false);
    expect(inboxAutoReceiveEnabled("false")).toBe(false);
  });
});

describe("request body bound outside inbox uploads", () => {
  test("other routes keep the 128 MiB limit, declared or chunked", async () => {
    const big = new Request("http://x/v1/heartbeat", { method: "POST", headers: { "content-length": String(MAX_REQUEST_BODY_BYTES + 1) }, body: "x" });
    expect(boundBody(big)).toBeUndefined();
    for (const bad of ["abc", "1e9", "-1", "0x10", "99999999999999999999"]) {
      const headers = new Headers();
      headers.set("content-length", bad);
      const req = new Request("http://x/v1/heartbeat", { method: "POST", body: "x" });
      Object.defineProperty(req, "headers", { value: headers });
      expect(boundBody(req)).toBeUndefined();
    }
    const ok = new Request("http://x/v1/heartbeat", { method: "POST", body: "{}" });
    expect(await boundBody(ok)!.text()).toBe("{}");
    let sent = 0;
    const chunk = new Uint8Array(16 * 1024 * 1024);
    const endless = new ReadableStream<Uint8Array>({ pull(c) { sent += chunk.length; c.enqueue(chunk); } });
    const chunked = boundBody(new Request("http://x/v1/heartbeat", { method: "POST", body: endless, duplex: "half" } as RequestInit))!;
    await expect(chunked.arrayBuffer()).rejects.toThrow();
    expect(sent).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES + 2 * chunk.length);
  });
});
