import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubConfigSchema, type HubConfig } from "../src/config/schema.ts";
import { migrate, openDb } from "../src/server/db.ts";
import { MIGRATIONS } from "../src/server/migrations.ts";
import { forgetWaiters, OwnerChannel, waiterArrived, waiterLeft } from "../src/server/owner-telegram.ts";
import { approveRun, claimRun, createRun, finishRun, getRun, progressRun, refuseOwnerQuestions, RunError, startRun } from "../src/server/runs.ts";

const T0 = Date.parse("2026-10-09T10:00:00Z");
const MIN = 60_000;
const CHAT = "123456789";
const TOKEN = "123456789:AAFakeTokenValueForTestsOnly_abcdefghij";

function config(owner: unknown = { telegram: { chat_id: CHAT } }): HubConfig {
  return hubConfigSchema.parse({
    version: 1,
    services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: {
      atticpc: { os: "linux", harnesses: { claude: {} } },
      laptop: { os: "windows", harnesses: { claude: {} } },
    },
    targets: { "atticpc:claude": { default_model: "sonnet", models: ["sonnet"] } },
    rules: {
      dispatch_matrix: { atticpc: ["*"], laptop: ["atticpc:*"] },
      max_runs_per_hour: 100,
      ...(owner ? { approvals: { owner } } : {}),
    },
  });
}

function db() {
  const d = openDb(join(mkdtempSync(join(tmpdir(), "hub-owner-test-")), "hub.sqlite"));
  migrate(d, MIGRATIONS);
  return d;
}

interface Call {
  method: string;
  body: Record<string, any>;
  url: string;
}

/** A Telegram that records what it is asked and answers from canned data. */
function fakeTelegram() {
  const calls: Call[] = [];
  const updates: unknown[] = [];
  let nextMessage = 500;
  let failWith: Error | null = null;
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (failWith) throw failWith;
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ method, body, url });
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (method === "sendMessage") return ok({ message_id: nextMessage++ });
    if (method === "getUpdates") return ok(updates.splice(0));
    return ok(true);
  };
  return {
    fetch,
    calls,
    updates,
    of: (method: string) => calls.filter((c) => c.method === method),
    fail: (e: Error | null) => (failWith = e),
  };
}

function setup(owner: unknown = { telegram: { chat_id: CHAT } }) {
  const d = db();
  const c = config(owner);
  const tg = fakeTelegram();
  const logs: string[] = [];
  let t = T0;
  const clock = { now: () => t, set: (v: number) => (t = v), advance: (ms: number) => (t += ms) };
  const channel = new OwnerChannel({ db: d, config: () => c, token: TOKEN, chatId: CHAT, fetch: tg.fetch, now: clock.now, log: (m) => logs.push(m) });
  const run = () => {
    const r = createRun(d, c, "laptop", { to: "atticpc:claude", prompt: "x", title: "build the docs", mode: "ask" }, clock.now());
    claimRun(d, c, "atticpc", clock.now());
    startRun(d, c, "atticpc", r.id, {}, clock.now());
    return r;
  };
  const ask = (id: string, runId: string, input: string, qid = "a1") =>
    progressRun(d, c, "atticpc", runId, { approval: { id: qid, tool: "Bash", input, reason: "runs outside the sandbox" } }, clock.now());
  const tap = (runId: string, qid: string, nonce: string, which: "a" | "d", extra: { from?: unknown; chat?: unknown; message_id?: number } = {}) => {
    tg.updates.push({
      update_id: tg.updates.length + 1000 + Math.floor(Math.random() * 1e6),
      callback_query: {
        id: `cq${Math.random()}`,
        from: { id: "from" in extra ? extra.from : Number(CHAT) },
        message: { message_id: extra.message_id ?? 500, chat: { id: "chat" in extra ? extra.chat : Number(CHAT) } },
        data: `${runId}:${qid}:${nonce}:${which}`,
      },
    });
  };
  const nonceOf = (call: Call) => (call.body.reply_markup.inline_keyboard[0][0].callback_data as string).split(":")[2]!;
  return { d, c, tg, logs, clock, channel, run, ask, tap, nonceOf };
}

beforeEach(() => forgetWaiters());

describe("owner channel: who a question goes to", () => {
  test("channel off: a never-list question is refused at once, as before", () => {
    const s = setup(null);
    const r = s.run();
    const q = s.ask("a1", r.id, "sudo make install");
    expect(q.approval).toMatchObject({ decision: "deny", decided_by: "hub", message: "not for an agent to allow (running as root); ask the owner" });
    expect(q.approval!.for).toBeUndefined();
    expect(claimRunTimeout(s, null)).toBe(600);
  });

  test("channel on: a sudo question is the owner's, sent once as plain text with two buttons", async () => {
    const s = setup();
    const r = s.run();
    const q = s.ask("a1", r.id, "sudo make install\n  && echo done");
    expect(q.approval).toMatchObject({ for: "owner", decision: null, decided_by: null, expires_at: T0 + 30 * MIN });
    expect(q.approval!.reason).toBe("needs the owner (running as root); runs outside the sandbox");
    expect(q.awaiting_approval).toBe(true);
    // The delivery state is not part of what the API shows.
    expect(JSON.stringify(q)).not.toContain("nonce");

    await s.channel.tick();
    await s.channel.tick();
    const sent = s.tg.of("sendMessage");
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body;
    expect("parse_mode" in body).toBe(false);
    expect(body.chat_id).toBe(CHAT);
    expect(body.text).toContain(`hub: run ${r.id} on atticpc:claude asks (a1)`);
    expect(body.text).toContain('from: laptop · "build the docs"');
    expect(body.text).toContain("Bash:\nsudo make install\n  && echo done\n");
    expect(body.text).toContain("needs the owner (running as root); runs outside the sandbox");
    expect(body.text).toMatch(/Refused by itself at \d\d:\d\d\.$/);
    const buttons = body.reply_markup.inline_keyboard;
    expect(buttons).toHaveLength(1);
    expect(buttons[0].map((b: any) => b.text)).toEqual(["Allow", "Refuse"]);
    for (const b of buttons[0]) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    expect(buttons[0][0].callback_data).toMatch(new RegExp(`^${r.id}:a1:[0-9a-f]{8}:a$`));
    expect(buttons[0][1].callback_data).toMatch(/:d$/);
  });

  test("an input that reads as a secret is still refused, not sent", async () => {
    const s = setup();
    const r = s.run();
    const q = s.ask("a1", r.id, "sudo curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCDEF' x");
    expect(q.approval!.decision).toBe("deny");
    await s.channel.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(0);
  });

  test("a requester can't answer the owner's question, allow or refuse; nothing changes", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    for (const decision of ["allow", "deny"]) {
      let err: RunError | undefined;
      try {
        approveRun(s.d, s.c, "laptop", r.id, { approval_id: "a1", decision }, s.clock.now());
      } catch (e) {
        err = e as RunError;
      }
      expect([err?.status, err?.code]).toEqual([403, "not_for_an_agent"]);
      expect(err?.message).toContain("a1 is waiting for the owner's own answer (sent to Telegram); no agent can answer it");
    }
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval).toMatchObject({ for: "owner", decision: null });
  });

  test("the claimed job tells the node to wait for the requester's time and then the owner's", () => {
    const on = setup();
    expect(claimRunTimeout(on, "claim")).toBe(10 * 60 + 30 * 60);
    const custom = setup({ telegram: { chat_id: CHAT }, timeout_minutes: 5, unattended_after_seconds: 30 });
    expect(claimRunTimeout(custom, "claim")).toBe(10 * 60 + 5 * 60);
  });
});

function claimRunTimeout(s: ReturnType<typeof setup>, mode: "claim" | null): number | undefined {
  const r = createRun(s.d, s.c, "laptop", { to: "atticpc:claude", prompt: "y", mode: "ask" }, s.clock.now() + 5);
  const job = claimRun(s.d, s.c, "atticpc", s.clock.now() + 6);
  expect(job!.id).toBe(r.id);
  return job!.access!.approval_timeout_seconds;
}

describe("owner channel: taps", () => {
  async function sent() {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo make install");
    await s.channel.tick();
    const call = s.tg.of("sendMessage")[0]!;
    return { s, r, nonce: s.nonceOf(call) };
  }

  test("a tap from the right chat with the right nonce allows it; the node hears it; the message is closed", async () => {
    const { s, r, nonce } = await sent();
    s.clock.advance(5000);
    s.tap(r.id, "a1", nonce, "a");
    await s.channel.poll();
    const run = getRun(s.d, s.c, r.id, s.clock.now())!;
    expect(run.approval).toMatchObject({ id: "a1", for: "owner", decision: "allow", decided_by: "owner", decided_at: s.clock.now(), message: null });
    expect(run.awaiting_approval).toBe(false);
    expect(s.tg.of("answerCallbackQuery")[0]!.body.text).toBe("Allowed.");
    const edits = s.tg.of("editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body).toMatchObject({ chat_id: CHAT, message_id: 500, reply_markup: { inline_keyboard: [] } });
    expect(edits[0]!.body.text).toContain("sudo make install");
    expect(edits[0]!.body.text).toMatch(/Allowed by you at \d\d:\d\d\.$/);
    expect("parse_mode" in edits[0]!.body).toBe(false);
    // The node's next report repeats the question and gets the allow back.
    const again = progressRun(s.d, s.c, "atticpc", r.id, { approval: { id: "a1", tool: "Bash", input: "sudo make install" } }, s.clock.now());
    expect(again.approval).toMatchObject({ decision: "allow", decided_by: "owner" });
    // The delivery is forgotten, and nothing is edited twice.
    await s.channel.tick();
    await s.channel.tick();
    expect(s.tg.of("editMessageText")).toHaveLength(1);
    expect(s.d.query("SELECT approval_owner_json AS j FROM runs WHERE id = ?").get(r.id)).toEqual({ j: null });
    // A second tap on the same buttons is too late.
    s.tap(r.id, "a1", nonce, "d");
    await s.channel.poll();
    expect(s.tg.of("answerCallbackQuery")[1]!.body.text).toBe("This question is no longer open.");
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.decision).toBe("allow");
  });

  test("Refuse refuses", async () => {
    const { s, r, nonce } = await sent();
    s.tap(r.id, "a1", nonce, "d");
    await s.channel.poll();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval).toMatchObject({ decision: "deny", decided_by: "owner" });
    expect(s.tg.of("answerCallbackQuery")[0]!.body.text).toBe("Refused.");
    expect(s.tg.of("editMessageText")[0]!.body.text).toMatch(/Refused by you at \d\d:\d\d\.$/);
  });

  test("another user or chat, a wrong nonce, a stale question, an expired one, a finished run: nothing is decided", async () => {
    const { s, r, nonce } = await sent();
    const still = () => getRun(s.d, s.c, r.id, s.clock.now())!.approval!;

    // Someone else, or the right person in another chat.
    s.tap(r.id, "a1", nonce, "a", { from: 42 });
    s.tap(r.id, "a1", nonce, "a", { chat: -100 });
    s.tap(r.id, "a1", nonce, "a", { from: undefined });
    await s.channel.poll();
    expect(s.tg.of("answerCallbackQuery").map((c) => c.body.text)).toEqual(["Not yours to answer.", "Not yours to answer.", "Not yours to answer."]);
    expect(still().decision).toBeNull();
    expect(s.tg.of("editMessageText")).toHaveLength(0);

    // Wrong nonce, unknown run, garbage data, another question's id.
    s.tap(r.id, "a1", "00000000", "a");
    s.tap("rzzzzzz", "a1", nonce, "a");
    s.tap(r.id, "a9", nonce, "a");
    s.tg.updates.push({ update_id: 1, callback_query: { id: "x", from: { id: Number(CHAT) }, message: { message_id: 500, chat: { id: Number(CHAT) } }, data: "nonsense" } });
    await s.channel.poll();
    const answers = s.tg.of("answerCallbackQuery").map((c) => c.body.text);
    expect(answers.slice(3)).toEqual(Array(4).fill("This question is no longer open."));
    expect(still().decision).toBeNull();

    // Expired: nobody answered in 30 minutes.
    s.clock.advance(31 * MIN);
    s.tap(r.id, "a1", nonce, "a");
    await s.channel.poll();
    expect(s.tg.of("answerCallbackQuery").at(-1)!.body.text).toBe("This question is no longer open.");
    expect(still()).toMatchObject({ decision: "deny", decided_by: "hub", message: "nobody answered in time" });
  });

  test("a question the run has moved past, and a finished run, can't be answered", async () => {
    const { s, r, nonce } = await sent();
    // The node moves on to a later question: the old buttons are stale.
    s.clock.advance(1000);
    progressRun(s.d, s.c, "atticpc", r.id, { approval: null }, s.clock.now());
    s.ask("a2", r.id, "make deploy-docs", "a2");
    s.tap(r.id, "a1", nonce, "a");
    await s.channel.poll();
    expect(s.tg.of("answerCallbackQuery")[0]!.body.text).toBe("This question is no longer open.");
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval).toMatchObject({ id: "a2", decision: null });

    const t = await sent();
    finishRun(t.s.d, t.s.c, "atticpc", t.r.id, { state: "succeeded", final_text: "ok" }, t.s.clock.now());
    t.s.tap(t.r.id, "a1", t.nonce, "a");
    await t.s.channel.poll();
    expect(t.s.tg.of("answerCallbackQuery")[0]!.body.text).toBe("This question is no longer open.");
    expect(getRun(t.s.d, t.s.c, t.r.id, t.s.clock.now())!.approvals!.map((a) => [a.id, a.decision, a.decided_by])).toEqual([["a1", "deny", "hub"]]);
    // The message says the run ended first.
    expect(t.s.tg.of("editMessageText").at(-1)!.body.text).toMatch(/The run ended first\.$/);
  });

  test("nobody taps: after 30 minutes it reads refused, and the message is edited once", async () => {
    const { s, r } = await sent();
    s.clock.advance(29 * MIN);
    await s.channel.tick();
    expect(s.tg.of("editMessageText")).toHaveLength(0);
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.awaiting_approval).toBe(true);
    s.clock.advance(2 * MIN);
    const shown = getRun(s.d, s.c, r.id, s.clock.now())!;
    expect(shown.approval).toMatchObject({ decision: "deny", decided_by: "hub", message: "nobody answered in time" });
    await s.channel.tick();
    await s.channel.tick();
    const edits = s.tg.of("editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body.text).toMatch(/Nobody answered in time: refused\.$/);
    expect(edits[0]!.body.reply_markup).toEqual({ inline_keyboard: [] });
    // The node's next report writes the refusal down; nothing more is sent.
    progressRun(s.d, s.c, "atticpc", r.id, { approval: { id: "a1", tool: "Bash", input: "sudo make install" } }, s.clock.now());
    await s.channel.tick();
    expect(s.tg.of("editMessageText")).toHaveLength(1);
    expect(s.tg.of("sendMessage")).toHaveLength(1);
  });

  test("getUpdates asks for callback queries only and moves its offset on", async () => {
    const { s } = await sent();
    s.tg.updates.push({ update_id: 77, message: { text: "hi" } });
    await s.channel.poll();
    await s.channel.poll();
    const polls = s.tg.of("getUpdates");
    expect(polls[0]!.body).toEqual({ timeout: 25, allowed_updates: ["callback_query"] });
    expect(polls[1]!.body.offset).toBe(78);
  });
});

describe("owner channel: a question nobody is waiting on", () => {
  test("goes to the owner after 90 s; a waiter seen in that time keeps it with the requester", async () => {
    const s = setup();
    const quiet = s.run();
    const watched = s.run();
    s.ask("a1", quiet.id, "make docs");
    s.ask("a1", watched.id, "make docs");
    waiterArrived(watched.id, s.clock.now() + 10_000);
    waiterLeft(watched.id, s.clock.now() + 20_000);

    s.clock.advance(60_000);
    await s.channel.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(0);
    s.clock.advance(31_000);
    await s.channel.tick();

    const q = getRun(s.d, s.c, quiet.id, s.clock.now())!;
    expect(q.approval).toMatchObject({ for: "owner", decision: null, expires_at: s.clock.now() + 30 * MIN });
    expect(q.approval!.reason).toBe("nobody was waiting on this run; runs outside the sandbox");
    expect(getRun(s.d, s.c, watched.id, s.clock.now())!.approval!.for).toBeUndefined();
    const out = s.tg.of("sendMessage");
    expect(out).toHaveLength(1);
    expect(out[0]!.body.text).toContain(`run ${quiet.id}`);
    // From then on only the owner can answer it.
    expect(() => approveRun(s.d, s.c, "laptop", quiet.id, { approval_id: "a1", decision: "allow" }, s.clock.now())).toThrow(/the owner's own answer/);
    // The requester's question is still theirs to answer.
    expect(approveRun(s.d, s.c, "laptop", watched.id, { approval_id: "a1", decision: "allow" }, s.clock.now()).approval!.decision).toBe("allow");
  });

  test("a waiter held right now counts, however long; without the channel nothing escalates", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "make docs");
    waiterArrived(r.id, s.clock.now() - 10 * MIN);
    s.clock.advance(5 * MIN);
    await s.channel.tick();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.for).toBeUndefined();
    waiterLeft(r.id, s.clock.now());
    s.clock.advance(60_000);
    await s.channel.tick();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.for).toBeUndefined();
    s.clock.advance(31_000);
    await s.channel.tick();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.for).toBe("owner");

    const off = setup(null);
    const r2 = off.run();
    off.ask("a1", r2.id, "make docs");
    off.clock.advance(5 * MIN);
    await off.channel.tick();
    expect(getRun(off.d, off.c, r2.id, off.clock.now())!.approval!.for).toBeUndefined();
    expect(off.tg.calls).toHaveLength(0);
  });
});

describe("owner channel: the token", () => {
  test("never reaches a log, even when a failure quotes the URL", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    s.tg.fail(new Error(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage ECONNRESET`));
    await s.channel.tick();
    await expect(s.channel.poll()).rejects.toThrow();
    // A Telegram error with a description that quotes it, and one that is just a bad answer.
    s.tg.fail(null);
    const bad = new OwnerChannel({
      db: s.d,
      config: () => s.c,
      token: TOKEN,
      chatId: CHAT,
      now: s.clock.now,
      log: (m) => s.logs.push(m),
      fetch: async () => new Response(JSON.stringify({ ok: false, description: `Unauthorized for bot${TOKEN}` }), { status: 401 }),
    });
    const err = await bad.poll().catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).toContain("Unauthorized");
    s.clock.advance(60_000);
    await bad.tick();
    expect(s.logs.length).toBeGreaterThan(0);
    for (const line of s.logs) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain("AAFakeToken");
    }
    // The failed send is tried again later, not lost.
    s.clock.advance(60_000);
    await s.channel.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(1);
  });

  test("start and stop run the loops and end cleanly", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    s.channel.start();
    for (let i = 0; i < 50 && s.tg.of("sendMessage").length === 0; i++) await Bun.sleep(20);
    await s.channel.stop();
    expect(s.tg.of("sendMessage")).toHaveLength(1);
    expect(s.tg.of("getUpdates").length).toBeGreaterThan(0);
  });
});

describe("owner channel: config", () => {
  const base = {
    version: 1,
    services: { hub: { url: "http://x", listen: "127.0.0.1:1" } },
    auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
    nodes: { a1: { os: "linux", harnesses: { claude: {} } } },
  };
  const parse = (owner: unknown) => hubConfigSchema.safeParse({ ...base, rules: { dispatch_matrix: { a1: ["*"] }, approvals: { owner } } });

  test("accepts the block with defaults, and rejects what is out of range", () => {
    const ok = parse({ telegram: { chat_id: "123456789" } });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data.rules!.approvals!.owner).toEqual({
      telegram: { chat_id: "123456789", token_secret: "HUB_TELEGRAM_BOT_TOKEN" },
      timeout_minutes: 30,
      unattended_after_seconds: 90,
    });
    expect(parse({ telegram: { chat_id: "100123", token_secret: "MY_BOT" }, timeout_minutes: 240, unattended_after_seconds: 15 }).success).toBe(true);
    expect(parse({ telegram: { chat_id: "-100123" } }).success).toBe(false);
    expect(parse({ telegram: { chat_id: 123456789 } }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "@someone" } }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1", token_secret: "has space" } }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1" }, timeout_minutes: 0 }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1" }, timeout_minutes: 241 }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1" }, unattended_after_seconds: 14 }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1" }, unattended_after_seconds: 3601 }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1", bot: "x" } }).success).toBe(false);
    expect(parse({ telegram: { chat_id: "1" }, extra: 1 }).success).toBe(false);
  });
});

describe("owner channel, part 1", () => {
  test("a key in the run's title doesn't go to Telegram", async () => {
    const s = setup();
    const r = createRun(s.d, s.c, "laptop", { to: "atticpc:claude", prompt: "x", title: "deploy with sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", mode: "ask" }, s.clock.now());
    claimRun(s.d, s.c, "atticpc", s.clock.now());
    startRun(s.d, s.c, "atticpc", r.id, {}, s.clock.now());
    s.ask("a1", r.id, "sudo make install");
    await s.channel.tick();
    const text = s.tg.of("sendMessage")[0]!.body.text as string;
    expect(text).toContain("deploy with");
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  test("a question sent by another bot or to another chat goes out again, and the old buttons don't answer it", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo make install");
    await s.channel.tick();
    const oldNonce = s.nonceOf(s.tg.of("sendMessage")[0]!);
    const other = new OwnerChannel({ db: s.d, config: () => s.c, token: "987654321:AAOtherBotTokenForTestsOnly_abcdefghij", chatId: CHAT, fetch: s.tg.fetch, now: s.clock.now, log: (m) => s.logs.push(m) });
    await other.tick();
    const out = s.tg.of("sendMessage");
    expect(out).toHaveLength(2);
    expect(out[1]!.url).toContain("bot987654321:");
    expect(s.nonceOf(out[1]!)).not.toBe(oldNonce);
    await other.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(2);
    s.tap(r.id, "a1", oldNonce, "a");
    await other.poll();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.decision).toBeNull();
    s.tap(r.id, "a1", s.nonceOf(out[1]!), "a", { message_id: 501 });
    await other.poll();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval).toMatchObject({ decision: "allow", decided_by: "owner" });
  });

  test("an unattended delay that outlasts the requester's timeout is refused by the config check", () => {
    const parse = (approvals: unknown) =>
      hubConfigSchema.safeParse({
        version: 1,
        services: { hub: { url: "http://127.0.0.1:7440", listen: "127.0.0.1:7440" } },
        auth: { enroll_code_ttl_minutes: 10, online_after_seconds: 60 },
        nodes: { atticpc: { os: "linux", harnesses: { claude: {} } } },
        rules: { approvals },
      });
    expect(parse({ timeout_minutes: 1, owner: { telegram: { chat_id: "1" } } }).success).toBe(false);
    expect(parse({ timeout_minutes: 2, owner: { telegram: { chat_id: "1" } } }).success).toBe(false);
    expect(parse({ timeout_minutes: 3, owner: { telegram: { chat_id: "1" } } }).success).toBe(true);
    expect(parse({ timeout_minutes: 1, owner: { telegram: { chat_id: "1" }, unattended_after_seconds: 15 } }).success).toBe(false);
    expect(parse({ owner: { telegram: { chat_id: "1" }, unattended_after_seconds: 600 } }).success).toBe(false);
    expect(parse({ timeout_minutes: 1 }).success).toBe(true);
  });
});

describe("owner channel, part 2", () => {
  test("a tool name that reads as a secret is refused, not sent to the owner", async () => {
    const s = setup();
    const r = s.run();
    const q = progressRun(s.d, s.c, "atticpc", r.id, { approval: { id: "a1", tool: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", input: "sudo ls" } }, s.clock.now());
    expect(q.approval).toMatchObject({ decision: "deny", decided_by: "hub" });
    expect(q.approval!.message).toContain("reads as a secret");
    expect(q.approval!.for).not.toBe("owner");
    expect(JSON.stringify(q.approval)).not.toContain("sk-ant-api03-abcdefghij");
    await s.channel.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(0);
  });

  describe("a tap whose handling failed", () => {
    /** An open owner question, its tap queued, and a db that fails the write of the answer `failures` times. */
    async function failing(failures: number) {
      const s = setup();
      const r = s.run();
      s.ask("a1", r.id, "sudo ls");
      await s.channel.tick();
      const nonce = s.nonceOf(s.tg.of("sendMessage")[0]!);
      const update = {
        update_id: 4242,
        callback_query: { id: "cq1", from: { id: Number(CHAT) }, message: { message_id: 500, chat: { id: Number(CHAT) } }, data: `${r.id}:a1:${nonce}:a` },
      };
      const real = s.d.query.bind(s.d);
      let left = failures;
      (s.d as any).query = (sql: string) => {
        if (left > 0 && sql.startsWith("UPDATE runs SET approval_json")) {
          left--;
          throw new Error("disk is busy");
        }
        return real(sql);
      };
      const decision = () => (getRun(s.d, s.c, r.id, s.clock.now())!.approval?.decision ?? null) as string | null;
      const poll = async () => {
        s.tg.updates.push(update);
        await s.channel.poll();
      };
      const offsetOfLastPoll = () => s.tg.of("getUpdates").at(-1)!.body.offset as number | undefined;
      return { s, poll, decision, offsetOfLastPoll };
    }

    test("is asked for again, and counts once it goes through", async () => {
      const f = await failing(1);
      await f.poll();
      expect(f.decision()).toBeNull();
      expect(f.s.logs.some((l) => l.includes("couldn't handle a tap"))).toBe(true);
      await f.poll();
      // The second getUpdates did not move past the failed update.
      expect(f.offsetOfLastPoll() === undefined || f.offsetOfLastPoll()! <= 4242).toBe(true);
      expect(f.decision()).toBe("allow");
      await f.poll();
      expect(f.offsetOfLastPoll()).toBe(4243);
    });

    test("is kept through repeated failures, until its question is over", async () => {
      const f = await failing(100);
      for (let i = 0; i < 5; i++) await f.poll();
      expect(f.s.logs.some((l) => l.includes("skipping a tap"))).toBe(false);
      expect(await f.s.channel.poll()).toBe(true);
      expect(f.offsetOfLastPoll() === undefined || f.offsetOfLastPoll()! <= 4242).toBe(true);
      f.s.clock.advance(30 * MIN);
      await f.poll();
      // By then its question is over: the tap is answered "no longer open" and the queue moves on.
      expect(f.decision()).not.toBe("allow");
      f.s.tg.updates.length = 0;
      await f.s.channel.poll();
      expect(f.offsetOfLastPoll()).toBe(4243);
    });
  });

  test("questions left open for the owner are refused when the channel is off at start", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    await s.channel.tick();
    expect(s.d.query("SELECT approval_owner_json FROM runs WHERE id = ?").get(r.id)).not.toEqual({ approval_owner_json: null });
    expect(refuseOwnerQuestions(s.d, s.clock.now())).toBe(1);
    expect(refuseOwnerQuestions(s.d, s.clock.now())).toBe(0);
    const after = getRun(s.d, s.c, r.id, s.clock.now())!;
    expect(after.approval).toMatchObject({ decision: "deny", decided_by: "hub", message: "the owner's channel is off, so nobody could answer; ask the owner" });
    expect(() => approveRun(s.d, s.c, "laptop", r.id, { approval_id: "a1", decision: "allow" }, s.clock.now())).toThrow("isn't waiting on an approval");
    // The message is closed once the channel runs again.
    await s.channel.tick();
    expect(s.tg.of("editMessageText")).toHaveLength(1);
    expect(s.tg.of("editMessageText")[0]!.body.text).toContain("Refused by hub: the owner's channel is off");
    expect(s.d.query("SELECT approval_owner_json FROM runs WHERE id = ?").get(r.id)).toEqual({ approval_owner_json: null });
  });

  describe("the owner's deadline and what the node was told at claim", () => {
    {
      test("claimed with the channel on: the full time for a never-list question", () => {
        const s = setup();
        const r = s.run();
        expect(s.ask("a1", r.id, "sudo ls").approval!.expires_at).toBe(T0 + 30 * MIN);
        expect(JSON.stringify(getRun(s.d, s.c, r.id, T0)!.access)).not.toContain("approval_timeout_seconds");
      });

      /** A run claimed by a hub without the owner block, then asked about under one with it. */
      function claimedWithoutChannel() {
        const s = setup(null);
        const r = s.run();
        return { s, r, withChannel: config() };
      }

      test("claimed without the channel: the owner gets the time the node was told, not 30 minutes", () => {
        const { s, r, withChannel } = claimedWithoutChannel();
        const q = progressRun(s.d, withChannel, "atticpc", r.id, { approval: { id: "a1", tool: "Bash", input: "sudo ls" } }, T0);
        expect(q.approval).toMatchObject({ for: "owner", decision: null, expires_at: T0 + 10 * MIN });
      });

      test("the owner's time ends with the run's own time limit", () => {
        const s = setup();
        const r = s.run();
        s.d.query("UPDATE runs SET timeout_seconds = 600 WHERE id = ?").run(r.id);
        expect(s.ask("a1", r.id, "sudo ls").approval).toMatchObject({ for: "owner", expires_at: T0 + 10 * MIN });
        const late = setup();
        const r2 = late.run();
        late.d.query("UPDATE runs SET timeout_seconds = 20 WHERE id = ?").run(r2.id);
        // Too little of the run is left to be worth asking them: refused as without a channel.
        expect(late.ask("a1", r2.id, "sudo ls").approval).toMatchObject({ decision: "deny", decided_by: "hub" });
      });

      test("a run claimed before the timeout was noted: the owner isn't asked, since what its node was told is unknown", () => {
        const s = setup();
        const r = s.run();
        const row = s.d.query("SELECT access_json AS j FROM runs WHERE id = ?").get(r.id) as { j: string };
        const { approval_timeout_seconds: _gone, ...old } = JSON.parse(row.j);
        s.d.query("UPDATE runs SET access_json = ? WHERE id = ?").run(JSON.stringify(old), r.id);
        const q = s.ask("a1", r.id, "sudo ls");
        expect(q.approval).toMatchObject({ decision: "deny", decided_by: "hub" });
        expect(q.approval!.for).toBeUndefined();
      });

      test("an ordinary question escalated for such a run is capped the same way", async () => {
        const { s, r, withChannel } = claimedWithoutChannel();
        progressRun(s.d, withChannel, "atticpc", r.id, { approval: { id: "a1", tool: "Bash", input: "make lint" } }, T0);
        const channel = new OwnerChannel({ db: s.d, config: () => withChannel, token: TOKEN, chatId: CHAT, fetch: s.tg.fetch, now: s.clock.now, log: () => {} });
        s.clock.set(T0 + 5 * MIN);
        await channel.tick();
        const a = JSON.parse((s.d.query("SELECT approval_json FROM runs WHERE id = ?").get(r.id) as { approval_json: string }).approval_json);
        expect(a).toMatchObject({ for: "owner", expires_at: T0 + 10 * MIN });
      });
    }
  });
});

describe("owner channel, part 4", () => {
  test("a message that couldn't be closed while Telegram was away is closed when it is back", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    await s.channel.tick();
    s.clock.advance(31 * MIN);
    s.tg.fail(new Error("ECONNRESET"));
    for (let i = 0; i < 6; i++) {
      await s.channel.tick();
      s.clock.advance(40 * MIN);
    }
    expect(s.d.query("SELECT approval_owner_json FROM runs WHERE id = ?").get(r.id)).not.toEqual({ approval_owner_json: null });
    s.tg.fail(null);
    await s.channel.tick();
    const edits = s.tg.of("editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.body.text).toContain("Nobody answered in time");
    expect(s.d.query("SELECT approval_owner_json FROM runs WHERE id = ?").get(r.id)).toEqual({ approval_owner_json: null });
  });

  test("a question stored under looser redaction rules isn't sent once they are stricter", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo deploy-to zanzibar");
    const stricter = hubConfigSchema.parse({ ...JSON.parse(JSON.stringify(s.c)), redact: { extra_patterns: ["zanzibar"] } });
    const later = new OwnerChannel({ db: s.d, config: () => stricter, token: TOKEN, chatId: CHAT, fetch: s.tg.fetch, now: s.clock.now, log: (m) => s.logs.push(m) });
    await later.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(0);
    expect(getRun(s.d, stricter, r.id, s.clock.now())!.approval).toMatchObject({ decision: "deny", decided_by: "hub" });
  });
});

describe("owner channel, part 6", () => {
  test("a new question goes out while the last one's message still can't be closed", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    await s.channel.tick();
    const first = s.nonceOf(s.tg.of("sendMessage")[0]!);
    s.tap(r.id, "a1", first, "d");
    // Telegram takes nothing but new messages for a while: the old one can't be edited.
    const real = s.tg.fetch;
    let down = true;
    const flaky = async (url: string, init?: RequestInit) => {
      if (down && url.endsWith("/editMessageText")) throw new Error("ECONNRESET");
      return real(url, init);
    };
    const ch = new OwnerChannel({ db: s.d, config: () => s.c, token: TOKEN, chatId: CHAT, fetch: flaky, now: s.clock.now, log: (m) => s.logs.push(m) });
    await ch.poll();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.decision).toBe("deny");
    progressRun(s.d, s.c, "atticpc", r.id, { approval: null }, s.clock.now());
    s.ask("a2", r.id, "sudo make install", "a2");
    await ch.tick();
    await ch.tick();
    const out = s.tg.of("sendMessage");
    expect(out).toHaveLength(2);
    expect(out[1]!.body.text).toContain("asks (a2)");
    // The first message isn't forgotten: its buttons come off as soon as Telegram takes that.
    down = false;
    s.clock.advance(3 * MIN);
    await ch.tick();
    const closed = s.tg.of("editMessageText");
    expect(closed.map((c) => c.body.message_id)).toEqual([500]);
    expect(closed[0]!.body.text).toContain("asks (a1)");
    expect(closed[0]!.body.text).toContain("Refused by you");
    const kept = JSON.parse((s.d.query("SELECT approval_owner_json AS j FROM runs WHERE id = ?").get(r.id) as { j: string }).j);
    expect(kept.stale).toBeUndefined();
    expect(kept.message_id).toBe(501);
    await ch.tick();
    expect(s.tg.of("editMessageText")).toHaveLength(1);
  });

  test("each attempt to send has its own nonce, so a copy the server never heard of can't answer", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "sudo ls");
    // Telegram takes the message, but the server doesn't get the reply.
    const real = s.tg.fetch;
    let lose = true;
    const lossy = async (url: string, init?: RequestInit) => {
      const res = await real(url, init);
      if (lose && url.endsWith("/sendMessage")) {
        lose = false;
        throw new Error("ECONNRESET");
      }
      return res;
    };
    const ch = new OwnerChannel({ db: s.d, config: () => s.c, token: TOKEN, chatId: CHAT, fetch: lossy, now: s.clock.now, log: (m) => s.logs.push(m) });
    await ch.tick();
    s.clock.advance(31_000);
    await ch.tick();
    const out = s.tg.of("sendMessage");
    expect(out).toHaveLength(2);
    expect(s.nonceOf(out[0]!)).not.toBe(s.nonceOf(out[1]!));
    s.tap(r.id, "a1", s.nonceOf(out[0]!), "a");
    await ch.poll();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.decision).toBeNull();
    s.tap(r.id, "a1", s.nonceOf(out[1]!), "a", { message_id: 501 });
    await ch.poll();
    expect(getRun(s.d, s.c, r.id, s.clock.now())!.approval!.decision).toBe("allow");
  });
});

describe("owner channel, part 15", () => {
  test("an allow for what the rules now keep for the owner sends the question to them", async () => {
    const s = setup();
    const r = s.run();
    s.ask("a1", r.id, "make deploy-docs");
    const stricter = hubConfigSchema.parse({
      ...JSON.parse(JSON.stringify(s.c)),
      rules: { ...JSON.parse(JSON.stringify(s.c.rules)), approvals: { owner: { telegram: { chat_id: CHAT } }, never: [{ pattern: "deploy-docs", reason: "a deploy" }] } },
    });
    expect(() => approveRun(s.d, stricter, "laptop", r.id, { approval_id: "a1", decision: "allow" }, s.clock.now())).toThrow(/sent to the owner/);
    expect(getRun(s.d, stricter, r.id, s.clock.now())!.approval).toMatchObject({ for: "owner", decision: null, reason: "needs the owner (a deploy); runs outside the sandbox" });
    const later = new OwnerChannel({ db: s.d, config: () => stricter, token: TOKEN, chatId: CHAT, fetch: s.tg.fetch, now: s.clock.now, log: () => {} });
    await later.tick();
    expect(s.tg.of("sendMessage")).toHaveLength(1);
  });
});
