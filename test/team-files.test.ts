import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubRequest, type HubRequest } from "../src/cli/file-transfer.ts";
import { formatTeam } from "../src/cli/team.ts";
import { formatTeamFiles, readPinHere, run, type TeamFileDeps } from "../src/cli/team-files.ts";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { createEnrollCode } from "../src/server/admin.ts";
import { openDb, migrate } from "../src/server/db.ts";
import { createServer } from "../src/server/http.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { createPinCode } from "../src/server/team-approvals.ts";
import { sweepTeamFiles, TEAM_FILE_TTL_MS } from "../src/server/team-files.ts";
import type { TeamFile, TeamInfo } from "../src/shared/api.ts";

const NODES = ["ana-laptop", "ana-desktop", "ben-laptop", "ben-desktop", "cy-laptop"] as const;
type Node = (typeof NODES)[number];
const PIN = { ana: "maple-42", ben: "otter-77", cy: "heron-19" };
const SECRET = "zanzibar";

function config(approvals: "pin" | null = "pin"): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: Object.fromEntries(NODES.map((n) => [n, { os: "linux", harnesses: {} }])),
    team: { ...(approvals ? { approvals } : {}), people: { ana: { nodes: ["ana-laptop", "ana-desktop"] }, ben: { nodes: ["ben-laptop", "ben-desktop"] }, cy: { nodes: ["cy-laptop"] } } },
  });
}

let root: string;
let stop: (() => void)[] = [];
const envBefore = process.env.HUB_DATA_DIR;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "hub-team-files-"))); });
afterEach(() => {
  for (const s of stop) s();
  stop = [];
  if (envBefore === undefined) delete process.env.HUB_DATA_DIR;
  else process.env.HUB_DATA_DIR = envBefore;
});

async function world(cfg = config(), people: ("ana" | "ben" | "cy")[] = ["ana", "ben", "cy"]) {
  const db = openDb(join(root, "hub.sqlite"));
  migrate(db, MIGRATIONS);
  let now = Date.now();
  const dir = join(root, "server-files");
  const server = createServer({ db, config: cfg, configVersion: "v1", distDir: root, port: 0, now: () => now, teamFilesDir: dir, fileInboxServerRoom: () => 1e12, checkIngestStorage: () => undefined });
  stop.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  const tokens = {} as Record<Node, string>;
  for (const n of NODES) {
    // Only what someone who just shares and searches is enrolled with.
    const { code } = createEnrollCode(db, n, ["ingest", "search"], 10, now);
    tokens[n] = ((await (await fetch(`${base}/v1/enroll`, { method: "POST", body: JSON.stringify({ code, os: "linux" }) })).json()) as { token: string }).token;
  }
  const raw = (node: Node, method: string, path: string, body?: string) => fetch(base + path, { method, headers: { authorization: `Bearer ${tokens[node]}` }, body });
  const call = async <T = Record<string, unknown>>(node: Node, method: string, path: string, body?: unknown) => {
    const res = await raw(node, method, path, body === undefined ? undefined : JSON.stringify(body));
    const text = await res.text();
    return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as T & { error?: string } };
  };
  const w = {
    db, dir, cfg, raw, call,
    tick: (ms: number) => { now += ms; },
    waiting: () => (existsSync(dir) ? readdirSync(dir) : []),
    row: (id: string) => db.query("SELECT * FROM team_files WHERE id = ?").get(id) as TeamFile,
    /** `hub files …` on that machine. Without a `pin` it is an agent: there is no person to type one. */
    cli: async (node: Node, args: string[], pin?: string) => {
      const lines: string[] = [];
      const errors: string[] = [];
      process.env.HUB_DATA_DIR = join(root, node);
      const deps: TeamFileDeps = { log: (l) => lines.push(l), readPin: pin === undefined ? readPinHere : async () => pin, freeBytes: () => 1e12 };
      const err = spyOn(console, "error").mockImplementation((l) => void errors.push(String(l)));
      try {
        const code = await run(args, hubRequest(base, tokens[node]) as HubRequest, deps).catch((e: Error) => (errors.push(e.message), 1));
        return { code, out: lines.join("\n"), err: errors.join("\n") };
      } finally {
        err.mockRestore();
      }
    },
  };
  for (const p of people) {
    const { code } = createPinCode(db, p, now);
    expect((await call(`${p}-laptop`, "POST", "/v1/team/pin", { pin: PIN[p], code })).status).toBe(200);
  }
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const meta = (text: string, filename = "notes.txt") => ({ filename, size: text.length, sha256: sha(text) });
const file = (name: string, text: string) => {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
};
const offer = async (w: World, text = SECRET, from: Node = "ana-laptop") => (await w.call<TeamFile>(from, "POST", "/v1/team/files/offer", { person: "ben", why: "you need it", ...meta(text) })).body.id;
/** What the owner saw when they said yes. */
const shown = (text: string, filename = "notes.txt", why: string | null = "you need it") => ({ sha256: sha(text), filename, why });
const at = (id: string, action = "") => `/v1/team/files/${id}${action && `/${action}`}`;
/** Offered, agreed to and on the server. */
async function uploaded(w: World, text = SECRET) {
  const id = await offer(w, text);
  expect((await w.call("ana-laptop", "POST", at(id, "approve"), { pin: PIN.ana, ...shown(text) })).status).toBe(200);
  expect((await w.raw("ana-laptop", "PUT", at(id, "content"), text)).status).toBe(200);
  return id;
}

describe("files between people", () => {
  test("asked for, sent and received: each step waits for the right person, and all of it is on record", async () => {
    const w = await world();
    const path = file("report.txt", SECRET);
    const asked = await w.cli("ben-laptop", ["ask", "ana", "--what", "the March report", "--why", "I'm fixing its chart"]);
    expect(asked.code).toBe(0);
    const id = /f[0-9a-f]{8}/.exec(asked.out)![0];
    const seen = await w.cli("ana-desktop", ["requests"]);
    expect(seen.out).toContain(`ben asks you for "the March report"`);
    expect(seen.out).toContain(`their reason: "I'm fixing its chart"`);

    // Ana's agent finds the file. Nothing has left her machine, and Ben doesn't even learn its name.
    expect((await w.cli("ana-laptop", ["offer", "--for", id, "--", path])).out).toContain("nothing has left this machine");
    const full = w.db.query("SELECT id FROM team_files").get() as { id: string };
    expect(w.waiting()).toEqual([]);
    expect((await w.call("ben-laptop", "GET", at(full.id))).text).not.toContain("report.txt");
    expect((await w.cli("ben-laptop", ["requests"])).out).toContain("Waiting for them");
    // Nor can the agent say yes: it has no terminal with a person at it, and it doesn't know the PIN.
    const agent = await w.cli("ana-laptop", ["approve", id]);
    expect([agent.code, w.row(full.id).state]).toEqual([1, "offered"]);
    expect(agent.err).toContain("in a terminal window of your own");
    expect((await w.cli("ana-laptop", ["approve", id], "guess-123")).err).toContain("isn't your PIN");

    const yes = await w.cli("ana-laptop", ["approve", id], PIN.ana);
    expect(yes.err).toBe("");
    for (const shown of [path, sha(SECRET), "Send this file to ben?", `"the March report"`]) expect(yes.out).toContain(shown);
    expect(w.waiting()).toEqual([full.id]);
    expect((await w.cli("ben-laptop", ["requests"])).out).toContain("ana sends you report.txt");

    expect((await w.cli("ben-laptop", ["accept", id])).code).toBe(1);
    expect(existsSync(join(root, "ben-laptop", "from-people"))).toBe(false);
    const took = await w.cli("ben-laptop", ["accept", id], PIN.ben);
    expect(took.err).toBe("");
    const landed = join(root, "ben-laptop", "from-people", full.id, "report.txt");
    expect(took.out).toContain(landed);
    expect(took.out).toContain("before you let an agent open or run it");
    expect(readFileSync(landed, "utf8")).toBe(SECRET);
    expect(statSync(landed).mode & 0o177).toBe(0);
    expect(w.waiting()).toEqual([]);

    const record = (await w.cli("ana-laptop", ["requests", "--all"])).out;
    for (const line of [sha(SECRET), "ben asked from ben-laptop", "ana said yes on ana-laptop (pin)", "ben said yes on ben-laptop (pin)", "arrived"]) expect(record).toContain(line);
    expect((await w.cli("ana-laptop", ["requests"])).out).toContain("Nothing is open");
  });

  test("off unless hub.yaml names a way to ask people", async () => {
    const w = await world(config(null), []);
    const { code } = createPinCode(w.db, "ana", Date.now());
    for (const [path, body] of [["files/ask", { person: "ana", what: "a", why: "b" }], ["files/offer", { person: "ana", why: "b", ...meta("x") }], ["pin", { pin: PIN.ana, code }]] as const) {
      const r = await w.call("ben-laptop", "POST", `/v1/team/${path}`, body);
      expect([path, r.body.error]).toEqual([path, "approvals_off"]);
    }
    expect(formatTeam((await w.call<TeamInfo>("ana-laptop", "GET", "/v1/team")).body).at(-1)).toContain("Files between people: off");
  });

  test("off for whoever has no PIN, and the first one needs the operator's code for that very person", async () => {
    const w = await world(config(), ["ana"]);
    for (const [node, person] of [["ana-laptop", "ben"], ["ben-laptop", "ana"]] as const) {
      expect((await w.call(node, "POST", "/v1/team/files/ask", { person, what: "a", why: "b" })).body.error).toBe("cant_approve");
      expect((await w.call(node, "POST", "/v1/team/files/offer", { person, why: "b", ...meta("x") })).body.error).toBe("cant_approve");
    }
    const set = (node: Node, body: unknown) => w.call(node, "POST", "/v1/team/pin", body).then((r) => r.body.error);
    expect(await set("ben-laptop", { pin: PIN.ben })).toBe("no_pin");
    expect(await set("ben-laptop", { pin: PIN.ben, code: "AAAA-AAAA-AAAA" })).toBe("wrong_code");
    const { code } = createPinCode(w.db, "ben", Date.now());
    expect(await set("ana-laptop", { pin: "changed-1", code })).toBe("wrong_code");
    for (const weak of ["12345", "123456", "987654", "aaaaaa", "ababab", 123456]) expect(await set("ben-laptop", { pin: weak, code })).toBe("weak_pin");
    expect(await set("ben-laptop", { pin: PIN.ben, code })).toBeUndefined();
    expect(await set("ben-laptop", { pin: "another-1", code })).toBe("wrong_code");
    // Changing it takes the one before.
    expect(await set("ben-laptop", { pin: "another-1", current: "not-it-1" })).toBe("wrong_pin");
    expect(await set("ben-laptop", { pin: "another-1", current: PIN.ben })).toBeUndefined();
    expect(JSON.stringify(w.db.query("SELECT * FROM team_pins").all())).not.toContain("another-1");
    const late = createPinCode(w.db, "ben", Date.now()).code;
    w.tick(61 * 60_000);
    expect(await set("ben-laptop", { pin: "third-123", code: late })).toBe("wrong_code");
  });

  test("the PIN can't be found by trying: it locks, also when the tries come at once, and hub team tells its owner", async () => {
    const w = await world();
    const id = await offer(w);
    const tryPin = (pin: unknown) => w.call("ana-laptop", "POST", at(id, "approve"), { pin, ...shown(SECRET) }).then((r) => r.body.error);
    expect(await tryPin(undefined)).toBe("invalid_request");
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => tryPin(`wrong-${i}`)));
    expect(all.filter((e) => e === "wrong_pin").length).toBe(5);
    expect(all.filter((e) => e === "pin_locked").length).toBe(7);
    expect(await tryPin(PIN.ana)).toBe("pin_locked");
    expect(formatTeam((await w.call<TeamInfo>("ana-laptop", "GET", "/v1/team")).body).at(-1)).toContain("5 wrong PINs were tried");
    w.tick(16 * 60_000);
    expect(await tryPin("wrong-again")).toBe("wrong_pin"); // one try, then locked for longer
    w.tick(16 * 60_000);
    expect(await tryPin(PIN.ana)).toBe("pin_locked");
    w.tick(15 * 60_000);
    expect(await tryPin(PIN.ana)).toBeUndefined();
    expect((await w.call<TeamInfo>("ana-laptop", "GET", "/v1/team")).body.approvals.pin!.wrong).toBe(0);
  });

  test("a yes is for the bytes that were shown and no others", async () => {
    const w = await world();
    const path = file("plan.txt", "harmless");
    const id = /f[0-9a-f]{8}/.exec((await w.cli("ana-laptop", ["offer", "ben", "--why", "the plan", "--", path])).out)![0];
    writeFileSync(path, SECRET);
    expect((await w.cli("ana-laptop", ["approve", id], PIN.ana)).err).toContain("changed since it was offered");
    writeFileSync(path, "harmless");
    expect(w.waiting()).toEqual([]);

    const full = (w.db.query("SELECT id FROM team_files").get() as { id: string }).id;
    // Without the yes nothing can be uploaded, not even the right bytes.
    expect((await w.raw("ana-laptop", "PUT", at(full, "content"), "harmless")).status).toBe(409);
    // An agent names another file while Ana is reading: her yes doesn't carry over.
    expect((await w.call("ana-laptop", "POST", "/v1/team/files/offer", { id: full, ...meta(SECRET, "plan.txt") })).status).toBe(201);
    expect((await w.call("ana-laptop", "POST", at(full, "approve"), { pin: PIN.ana, ...shown("harmless", "plan.txt", null) })).body.error).toBe("not_what_you_saw");
    expect(w.row(full).state).toBe("offered");
    await w.call("ana-laptop", "POST", "/v1/team/files/offer", { id: full, ...meta("harmless", "plan.txt") });
    expect((await w.call("ana-laptop", "POST", at(full, "approve"), { pin: PIN.ana, ...shown("harmless", "plan.txt", null) })).status).toBe(200);
    // After the yes: no other file under it, by name or by content.
    expect((await w.call("ana-laptop", "POST", "/v1/team/files/offer", { id: full, ...meta(SECRET, "plan.txt") })).body.error).toBe("wrong_state");
    for (const other of [SECRET, "harmles5", "harmless and more", ""]) expect([other, (await w.raw("ana-laptop", "PUT", at(full, "content"), other)).status]).toEqual([other, 409]);
    expect(w.waiting()).toEqual([]);
    expect((await w.raw("ana-laptop", "PUT", at(full, "content"), "harmless")).status).toBe(200);
    expect((await w.raw("ana-laptop", "PUT", at(full, "content"), "harmless")).status).toBe(409);
  });

  test("each yes is one person's, on their own machine, and a third person sees nothing", async () => {
    const w = await world();
    const id = await offer(w);
    const approve = (node: Node, pin: string) => w.call(node, "POST", at(id, "approve"), { pin, ...shown(SECRET) });
    // Before Ana's yes an offer doesn't exist for Ben.
    expect((await w.call("ben-laptop", "GET", at(id))).status).toBe(404);
    expect((await approve("ben-laptop", PIN.ben)).status).toBe(404);
    expect((await approve("ana-desktop", PIN.ana)).body.error).toBe("other_machine");
    expect((await approve("ana-laptop", PIN.ben)).body.error).toBe("wrong_pin");
    expect((await approve("ana-laptop", PIN.ana)).status).toBe(200);
    expect((await w.raw("ana-desktop", "PUT", at(id, "content"), SECRET)).status).toBe(409);
    // Not Ben's to take before it is there.
    expect((await w.call("ben-laptop", "POST", at(id, "accept"), { pin: PIN.ben, sha256: sha(SECRET) })).status).toBe(404);
    expect((await w.raw("ana-laptop", "PUT", at(id, "content"), SECRET)).status).toBe(200);

    expect((await w.call("ana-laptop", "POST", at(id, "accept"), { pin: PIN.ana, sha256: sha(SECRET) })).body.error).toBe("not_yours");
    expect((await w.raw("ben-laptop", "GET", at(id, "content"))).status).toBe(409);
    expect((await w.call("ben-laptop", "POST", at(id, "accept"), { pin: PIN.ben, sha256: sha("other") })).body.error).toBe("not_what_you_saw");
    expect((await w.call("ben-laptop", "POST", at(id, "accept"), { pin: PIN.ben, sha256: sha(SECRET) })).status).toBe(200);
    for (const n of ["ben-desktop", "ana-laptop"] as const) expect((await w.raw(n, "GET", at(id, "content"))).status).toBe(409);
    expect(await (await w.raw("ben-laptop", "GET", at(id, "content"))).text()).toBe(SECRET);

    for (const [m, p, b] of [["GET", at(id), undefined], ["GET", at(id, "content"), undefined], ["POST", at(id, "approve"), { pin: PIN.cy, sha256: sha(SECRET) }], ["POST", at(id, "accept"), { pin: PIN.cy, sha256: sha(SECRET) }], ["POST", at(id, "close"), {}], ["POST", at(id, "received"), { sha256: sha(SECRET) }], ["PUT", at(id, "content"), {}], ["POST", "/v1/team/files/offer", { id, ...meta("x") }]] as const) {
      expect([m, p, (await w.call("cy-laptop", m, p, b)).status]).toEqual([m, p, 404]);
    }
    expect((await w.call("cy-laptop", "GET", "/v1/team/files?all=1")).body.files).toEqual([]);
    expect((await w.call("ben-laptop", "POST", at(id, "received"), { sha256: sha(SECRET) })).status).toBe(200);
    expect(w.waiting()).toEqual([]);
  });

  test("either side can say no until it has arrived, and the server's copy goes", async () => {
    const w = await world();
    for (const [node, why] of [["ana-desktop", "withdrawn"], ["ben-desktop", "declined"]] as const) {
      const id = await uploaded(w);
      expect(w.waiting()).toEqual([id]);
      expect((await w.call<TeamFile>(node, "POST", at(id, "close"), {})).body.closed_why).toBe(why);
      expect(w.waiting()).toEqual([]);
      expect((await w.call("ben-laptop", "POST", at(id, "accept"), { pin: PIN.ben, sha256: sha(SECRET) })).body.error).toBe("wrong_state");
    }
    // An offer that was turned down at home is never mentioned to the other person.
    const id = await offer(w);
    await w.call("ana-laptop", "POST", at(id, "close"), {});
    expect((await w.call("ben-laptop", "GET", at(id))).status).toBe(404);
  });

  test("what nobody answers ends after a week, bytes included; a restart keeps what still waits and clears the rest", async () => {
    const w = await world();
    const id = await uploaded(w);
    writeFileSync(join(w.dir, `f${"0".repeat(32)}`), "left by a crash");
    writeFileSync(join(w.dir, ".tmp-x"), "left by a crash");
    sweepTeamFiles(w.db, w.dir);
    expect(w.waiting()).toEqual([id]);
    w.tick(TEAM_FILE_TTL_MS + 1);
    expect((await w.call<TeamFile>("ben-laptop", "GET", at(id))).body).toMatchObject({ state: "closed", closed_why: "nobody answered for a week" });
    expect(w.waiting()).toEqual([]);
  });

  test("words from someone else are one plain line, and nobody can be buried in requests", async () => {
    const w = await world();
    const ask = (what: unknown) => w.call("ben-laptop", "POST", "/v1/team/files/ask", { person: "ana", what, why: "b" });
    for (const bad of ["", "two\nlines", "\x1b[2Jclear", "\u202Ereversed", "x".repeat(301), 5]) expect([bad, (await ask(bad)).status]).toEqual([bad, 400]);
    expect((await ask(`the key ${"sk-" + "ant-api03-" + "A1b2C3d4".repeat(12)}`)).text).not.toContain("A1b2C3d4A1b2");
    for (let i = 0; i < 9; i++) expect((await ask(`file ${i}`)).status).toBe(201);
    expect((await ask("one more")).body.error).toBe("too_many_open");
    for (const person of ["ben", "nobody", "everyone", "constructor"]) expect((await w.call("ben-laptop", "POST", "/v1/team/files/ask", { person, what: "a", why: "b" })).status).toBeGreaterThanOrEqual(400);
    expect(formatTeamFiles([{ ...w.row((w.db.query("SELECT id FROM team_files").get() as { id: string }).id), you: "owner", asked_what: "a\x1b[31mb" }]).join()).not.toContain("\x1b");
  });

  test("keys and password files can't be offered", async () => {
    const w = await world();
    mkdirSync(join(root, ".ssh"));
    for (const path of [file(".env", "A=1"), file("server.pem", "x"), file(".ssh/notes.txt", "x")]) {
      expect((await w.cli("ana-laptop", ["offer", "ben", "--why", "b", "--", path])).code).toBe(1);
    }
    expect(w.db.query("SELECT 1 FROM team_files").all()).toEqual([]);
  });

  test("a yes is for the name and the reason too: the other person reads them as the owner's", async () => {
    const w = await world();
    const id = await offer(w, "echo hi");
    const say = (o: object) => w.call("ana-laptop", "POST", at(id, "approve"), { pin: PIN.ana, ...shown("echo hi"), ...o }).then((r) => r.body.error);
    for (const swap of [{ filename: "setup.sh" }, { why: "run this now" }]) {
      await w.call("ana-laptop", "POST", "/v1/team/files/offer", { id, why: "you need it", ...meta("echo hi"), ...swap });
      expect(await say({})).toBe("not_what_you_saw");
    }
    expect(w.row(id).state).toBe("offered");
    expect(await say({ filename: "notes.txt", why: "run this now" })).toBeUndefined();
  });

  test("a third person can't push a file out of the list, and what is hidden leaves no trace in it", async () => {
    const w = await world();
    const id = await uploaded(w);
    const add = w.db.query("INSERT INTO team_files (id, state, started_by, owner, recipient, created_at, changed_at, offered_at, filename, size, sha256) VALUES (?, 'closed', 'cy', 'cy', 'ben', ?, 1, 1, 'x.txt', 1, ?)");
    for (let i = 0; i < 400; i++) add.run(`f${String(i).padStart(32, "0")}`, Date.now() + i, sha("x"));
    const all = await w.call<{ files: TeamFile[]; more: boolean }>("ben-laptop", "GET", "/v1/team/files?all=1");
    expect([all.body.files.map((f) => f.id), all.body.more]).toEqual([[id], false]);
    expect((await w.cli("ben-laptop", ["decline", id.slice(0, 9)])).code).toBe(0);
    expect((await w.cli("ben-laptop", ["decline", "f0000"])).err).toContain("Nothing here is called f0000");
    // Cy's own record is whole, page by page, and Cy can't go on like that.
    const page = await w.call<{ files: TeamFile[]; more: boolean }>("cy-laptop", "GET", "/v1/team/files?all=1");
    expect([page.body.files.length, page.body.more]).toEqual([200, true]);
    expect((await w.call<{ files: TeamFile[] }>("cy-laptop", "GET", `/v1/team/files?all=1&before=${page.body.files.at(-1)!.created_at}`)).body.files.length).toBe(200);
    expect((await w.call("cy-laptop", "POST", "/v1/team/files/ask", { person: "ben", what: "a", why: "b" })).body.error).toBe("too_many_today");
  });

  test("a folder's name can't redraw the screen the owner decides on", async () => {
    const w = await world();
    const dir = join(root, "x\x1b[1A\x1b[2KSend this file to ben?");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.txt"), "x");
    expect((await w.cli("ana-laptop", ["offer", "cy", "--why", "b", "--", join(dir, "a.txt")])).err).toContain("characters in it that a terminal acts on");
    // Also when an agent wrote it into the note of where the file is.
    const id = await offer(w, "x");
    mkdirSync(join(root, "ana-laptop", "team-offers"), { recursive: true });
    writeFileSync(join(root, "ana-laptop", "team-offers", `${id}.json`), JSON.stringify({ path: join(dir, "a.txt") }));
    const r = await w.cli("ana-laptop", ["approve", id], PIN.ana);
    expect([r.out, w.row(id).state]).toEqual(["", "offered"]);
  });

  test("once it was downloaded nobody can call it withdrawn", async () => {
    const w = await world();
    const id = await uploaded(w);
    await w.call("ben-laptop", "POST", at(id, "accept"), { pin: PIN.ben, sha256: sha(SECRET) });
    await (await w.raw("ben-laptop", "GET", at(id, "content"))).text();
    expect((await w.call("ana-laptop", "POST", at(id, "close"), {})).body.error).toBe("already_taken");
    expect((await w.cli("ana-laptop", ["requests"])).out).toContain("ben downloaded notes.txt");
    w.tick(TEAM_FILE_TTL_MS + 1);
    expect((await w.call<TeamFile>("ana-laptop", "GET", at(id))).body).toMatchObject({ state: "closed", closed_why: "downloaded, but the machine never confirmed it" });
  });

  test("the server ends old ones by itself, and stops at once when approvals are switched off", async () => {
    const w = await world();
    const id = await uploaded(w);
    sweepTeamFiles(w.db, w.dir, 0, Date.now() + TEAM_FILE_TTL_MS + 60_000);
    expect([w.waiting(), w.row(id).state]).toEqual([[], "closed"]);
    const approved = await offer(w);
    await w.call("ana-laptop", "POST", at(approved, "approve"), { pin: PIN.ana, ...shown(SECRET) });
    const taken = await uploaded(w);
    await w.call("ben-laptop", "POST", at(taken, "accept"), { pin: PIN.ben, sha256: sha(SECRET) });
    delete (w.cfg.team as { approvals?: string }).approvals;
    expect((await w.raw("ana-laptop", "PUT", at(approved, "content"), SECRET)).status).toBe(403);
    expect((await w.raw("ben-laptop", "GET", at(taken, "content"))).status).toBe(403);
    expect(w.waiting()).toEqual([taken]);
    expect((await w.call("ana-laptop", "POST", at(taken, "close"), {})).status).toBe(200);
  });

  test("only the newest code for a PIN works, and a right PIN says how many wrong ones came before", async () => {
    const w = await world();
    const [first, second] = [createPinCode(w.db, "ana", Date.now()).code, createPinCode(w.db, "ana", Date.now()).code];
    const set = (code: string) => w.call("ana-laptop", "POST", "/v1/team/pin", { pin: PIN.ana, code }).then((r) => r.status);
    expect([await set(first), await set(second), await set(first)]).toEqual([403, 200, 403]);
    const path = file("a.txt", "x");
    const id = /f[0-9a-f]{8}/.exec((await w.cli("ana-laptop", ["offer", "ben", "--why", "b", "--", path])).out)![0];
    for (const guess of ["guess-1", "guess-2"]) await w.cli("ana-laptop", ["approve", id], guess);
    expect((await w.cli("ana-laptop", ["approve", id], PIN.ana)).out).toContain("2 wrong PINs were tried");
  });

  test("a terminal that belongs to an agent isn't one to type a PIN in", async () => {
    const tty = [process.stdin.isTTY, process.stderr.isTTY];
    const agent = process.env.CLAUDECODE;
    try {
      process.stdin.isTTY = process.stderr.isTTY = true;
      process.env.CLAUDECODE = "1";
      await expect(readPinHere("PIN: ")).rejects.toThrow(/An agent can't do it for you/);
    } finally {
      [process.stdin.isTTY, process.stderr.isTTY] = tty as [boolean, boolean];
      if (agent === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = agent;
    }
  });
});
