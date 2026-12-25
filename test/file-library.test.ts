import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { FILE_INBOX_MAX_FILE_BYTES, FILE_INBOX_MAX_ROWS, FILE_INBOX_MAX_TOTAL_BYTES, FILE_LIBRARY_ID, type LibraryFile } from "../src/shared/file-inbox.ts";
import { revokeNode } from "../src/server/admin.ts";
import { sha256hex } from "../src/server/auth.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import type { IngestStorageProblem } from "../src/server/ingest.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";

const endpoint = "/v1/files/library";
const members = ["owner", "reader", "second"];
const config: HubConfig = {
  version: 1,
  services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
  auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
  nodes: Object.fromEntries([...members, "outsider"].map((node) => [node, { os: "linux", harnesses: {} }])),
  file_library: { members },
};
const bytes = Uint8Array.of(4, 0, 128, 10, 255, 8);

function upload(filename: string, body = bytes): RequestInit {
  return { method: "POST", headers: {
    "content-type": "application/octet-stream", "x-hub-file-name": encodeURIComponent(filename),
  }, body };
}

function fixture(settings: HubConfig = config, location = ":memory:") {
  const db = openDb(location);
  migrate(db, MIGRATIONS.filter((m) => m.id !== "020_file_library"));
  for (const node of Object.keys(config.nodes)) {
    db.query("INSERT OR IGNORE INTO nodes (name, os, token_hash, scopes, enrolled_at) VALUES (?, 'linux', ?, 'ingest', ?)")
      .run(node, sha256hex(node + "-fixture-token"), 1);
  }
  migrate(db, MIGRATIONS);
  let storage: IngestStorageProblem | undefined;
  const server = createServer({
    db, config: settings, configVersion: "test", distDir: import.meta.dir, port: 0, checkIngestStorage: () => storage,
  });
  const url = "http://127.0.0.1:" + server.port;
  function request(path: string, who: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (who) headers.set("authorization", "Bearer " + who + "-fixture-token");
    return fetch(url + path, { ...init, headers });
  }
  return {
    db, url, request,
    set storage(problem: IngestStorageProblem) { storage = problem; },
    [Symbol.dispose]() { server.stop(true); db.close(); },
  };
}

async function publish(f: ReturnType<typeof fixture>, filename = "Report é.txt"): Promise<LibraryFile> {
  const res = await f.request(endpoint, "owner", upload(filename));
  expect(res.status).toBe(201);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return await res.json() as LibraryFile;
}

describe("shared file library API", () => {
  test("requires a valid opt-in allowlist and authenticates each member", async () => {
    expect(hubConfigSchema.safeParse(config).success).toBe(true);
    for (const invalid of [["ghost"], ["owner", "owner"]]) {
      expect(hubConfigSchema.safeParse({ ...config, file_library: { members: invalid } }).success).toBe(false);
    }
    using disabled = fixture({ ...config, file_library: undefined });
    expect((await disabled.request(endpoint, "owner", upload("report.txt"))).status).toBe(403);
    using active = fixture();
    expect((await active.request(endpoint, "")).status).toBe(401);
    expect((await active.request(endpoint, "outsider")).status).toBe(403);
    expect((await active.request(endpoint, "outsider", upload("report.txt"))).status).toBe(403);
    active.db.query("UPDATE nodes SET scopes = 'claim,dispatch' WHERE name = 'reader'").run();
    expect((await active.request(endpoint, "reader")).status).toBe(403);
  });

  test("two members can read the same file and only its owner can remove it", async () => {
    using f = fixture();
    const file = await publish(f);
    expect(FILE_LIBRARY_ID.test(file.id)).toBe(true);
    expect(file).toMatchObject({ owner: "owner", filename: "Report é.txt", size: bytes.length, sha256: sha256hex(bytes) });
    expect(Object.keys(file).sort()).toEqual(["created_at", "filename", "id", "owner", "sha256", "size"]);
    const path = endpoint + "/" + file.id;
    for (const member of ["reader", "second", "reader"]) {
      const listing = await f.request(endpoint, member);
      expect(await listing.json()).toEqual({ files: [file] });
      expect(await (await f.request(path, member)).json()).toEqual(file);
      const res = await f.request(path + "/content", member);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe("attachment");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    }
    expect((await f.request(path + "/content", "outsider")).status).toBe(403);
    expect((await f.request(path, "reader", { method: "DELETE" })).status).toBe(403);
    expect((await f.request(path, "owner", { method: "DELETE" })).status).toBe(204);
    expect((await f.request(path, "reader")).status).toBe(404);
  });

  test("keeps authorized data across restart and hides an unenrolled or replaced owner", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".library-restart-"));
    const path = join(dir, "hub.sqlite");
    try {
      let file: LibraryFile;
      {
        using f = fixture(config, path);
        file = await publish(f);
      }
      {
        using filtered = fixture({ ...config, file_library: { members: ["reader"] } }, path);
        expect(await (await filtered.request(endpoint, "reader")).json()).toEqual({ files: [] });
        expect((await filtered.request(endpoint + "/" + file.id + "/content", "reader")).status).toBe(404);
      }
      {
        using restored = fixture(config, path);
        expect(await (await restored.request(endpoint, "reader")).json()).toEqual({ files: [file] });
        const filePath = endpoint + "/" + file.id;
        expect(revokeNode(restored.db, "owner")).toBe(true);
        expect(await (await restored.request(endpoint, "reader")).json()).toEqual({ files: [] });
        expect((await restored.request(filePath + "/content", "reader")).status).toBe(404);
        restored.db.query("UPDATE nodes SET revoked_at = NULL, token_hash = ? WHERE name = 'owner'").run(sha256hex("rotated-fixture-token"));
        expect((await restored.request(filePath, "reader")).status).toBe(404);
        expect((await restored.request(filePath, "rotated", { method: "DELETE" })).status).toBe(404);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid filenames and oversize uploads and enforces shared quotas", async () => {
    using f = fixture();
    expect((await f.request(endpoint, "owner", upload("../outside"))).status).toBe(400);
    expect((await f.request(endpoint, "owner", upload("large.bin", new Uint8Array(FILE_INBOX_MAX_FILE_BYTES + 1)))).status).toBe(413);
    const insert = f.db.query("INSERT INTO file_library VALUES (?, 'owner', ?, 'quota.bin', ?, ?, 0, zeroblob(?))");
    const seed = (n: number, size: number) => insert.run("l" + n.toString(16).padStart(32, "0"), sha256hex("owner-fixture-token"), size, "digest", size);
    for (let n = 0; n < FILE_INBOX_MAX_TOTAL_BYTES / FILE_INBOX_MAX_FILE_BYTES; n++) seed(n, FILE_INBOX_MAX_FILE_BYTES);
    expect((await f.request(endpoint, "owner", upload("report.txt"))).status).toBe(429);
    f.db.exec("DELETE FROM file_library");
    for (let n = 0; n < FILE_INBOX_MAX_ROWS; n++) seed(n, 0);
    expect((await f.request(endpoint, "owner", upload("report.txt"))).status).toBe(429);
    f.storage = { status: 507, error: "insufficient_storage", message: "private fixture" };
    const res = await f.request(endpoint, "owner", upload("report.txt"));
    expect(res.status).toBe(507);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "insufficient_storage" });
  });
});

test("library CLI gets verified bytes and rejects a protected source or local overwrite", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".library-cli-"));
  const work = join(dir, "work");
  const data = join(dir, "data");
  const privatePath = join(dir, "private");
  const filename = "Example.txt";
  using f = fixture({ ...config, nodes: { ...config.nodes, owner: { ...config.nodes.owner!, protected_paths: [privatePath] } } });
  try {
    for (const folder of [work, privatePath, join(dir, "owner"), join(dir, "reader")]) mkdirSync(folder);
    for (const node of ["owner", "reader"]) {
      writeFileSync(join(dir, node, "node.json"), JSON.stringify({ server_url: f.url, node, token: node + "-fixture-token" }));
    }
    writeFileSync(join(work, filename), bytes);
    writeFileSync(join(privatePath, filename), bytes);
    async function cli(node: string, ...args: string[]) {
      const processOutput = Bun.spawn([process.execPath, resolve("src/bin.ts"), "files", ...args], {
        env: { ...process.env, HUB_URL: f.url, HUB_CONFIG_DIR: join(dir, node), HUB_DATA_DIR: data, HUB_RUN_PROFILE: "edit" },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([processOutput.exited, processOutput.stdout.text(), processOutput.stderr.text()]);
      return { code, out, err };
    }
    const rejected = await cli("owner", "put", "--", join(privatePath, filename));
    expect(rejected.code).toBe(1);
    expect(rejected.err).toContain("protected paths");
    const put = await cli("owner", "put", "--", join(work, filename));
    expect(put.code).toBe(0);
    const id = put.out.split(" ")[0]!;
    expect(FILE_LIBRARY_ID.test(id)).toBe(true);
    expect((await cli("reader", "list")).out).toContain(id);
    const dest = join(data, "library", id, filename);
    f.db.query("UPDATE file_library SET payload = ? WHERE id = ?").run(bytes.map((b) => b ^ 1), id);
    expect((await cli("reader", "get", id)).err).toContain("SHA-256 verification");
    expect(existsSync(dest)).toBe(false);
    f.db.query("UPDATE file_library SET payload = ? WHERE id = ?").run(bytes, id);
    expect((await cli("reader", "get", id)).code).toBe(0);
    expect(new Uint8Array(readFileSync(dest))).toEqual(bytes);
    expect((await cli("reader", "get", id)).code).toBe(0);
    writeFileSync(dest, "unchanged");
    expect((await cli("reader", "get", id)).code).toBe(1);
    expect(readFileSync(dest, "utf8")).toBe("unchanged");
    expect((await cli("reader", "remove", id)).code).toBe(1);
    expect((await cli("owner", "remove", id)).code).toBe(0);
    expect((await cli("reader", "list")).out).toContain("empty");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
