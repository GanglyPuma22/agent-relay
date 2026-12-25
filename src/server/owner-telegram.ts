/**
 * The owner's channel: questions only the owner may answer (what `rules.approvals.never` matches, and
 * ordinary ones nobody is waiting on) go to them on Telegram, and their taps are the answer.
 *
 * The hub reads the bot itself (getUpdates), so no agent sits between the owner and the answer. Only
 * taps from the configured chat count. Messages are plain text (no parse_mode), so nothing in a
 * command can act as markup. The bot token never reaches a log: errors are logged by method name and
 * Telegram's own description only.
 *
 * Delivery state (message id, the question's nonce) lives in `runs.approval_owner_json`, never in an
 * API view. The question itself is a RunApproval with `for: "owner"` in `approval_json`.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { HubConfig } from "../config/schema.ts";
import { TERMINAL_RUN_STATES, type RunApproval } from "../shared/api.ts";
import { ownerDeadline, ownerSettings, scrub, type OwnerSettings } from "./runs.ts";

// --- who is waiting on a run's question -------------------------------------------------------

interface WaiterSeen {
  /** The last time a client held or made a `?until=approval` request for the run. */
  last: number;
  /** Requests being held right now. */
  open: number;
}

const waiters = new Map<string, WaiterSeen>();
const WAITER_KEEP_MS = 24 * 60 * 60_000;

/** A client started waiting on `runId` with `until=approval`. */
export function waiterArrived(runId: string, now: number): void {
  const w = waiters.get(runId) ?? { last: 0, open: 0 };
  w.open++;
  w.last = now;
  waiters.set(runId, w);
}

/** That client's request ended. */
export function waiterLeft(runId: string, now: number): void {
  const w = waiters.get(runId);
  if (!w) return;
  w.open = Math.max(0, w.open - 1);
  w.last = now;
}

/** When a waiter was last seen on the run (now, if one is held), or 0. */
export function lastWaiterAt(runId: string, now: number): number {
  const w = waiters.get(runId);
  return !w ? 0 : w.open > 0 ? now : w.last;
}

/** For tests. */
export function forgetWaiters(): void {
  waiters.clear();
}

// --- Telegram -----------------------------------------------------------------------------------

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface OwnerChannelOptions {
  db: Database;
  /** Read on every pass, so the settings are the server's current ones. */
  config: () => HubConfig;
  token: string;
  /** The only chat whose taps count (a private chat's id). */
  chatId: string;
  fetch?: FetchFn;
  now?: () => number;
  log?: (message: string) => void;
  /** Called after the channel changes a run, so waiting clients look again. */
  onChange?: (runId: string) => void;
}

/** A message still to be closed: which question it was for, and the chat it went to when that isn't the current one. */
interface StaleMessage {
  message_id: number;
  approval_id: string;
  chat?: string;
}

/** What is kept of a question's message, per run (`runs.approval_owner_json`). */
interface Delivery {
  approval_id: string;
  nonce: string;
  /** Where it went: the chat and the bot's id (the public number a token starts with). A message sent anywhere else isn't this channel's. */
  chat?: string;
  bot?: string;
  /**
   * Messages of earlier questions on this run whose buttons couldn't be taken off yet (Telegram was
   * away when their question ended and the next one had to go out). Tried again until it works.
   */
  stale?: StaleMessage[];
  /** This delivery's own message is closed; the record stays only for `stale`. */
  closed?: boolean;
  /** Null until Telegram accepted the message. */
  message_id: number | null;
  sent_at: number | null;
}

interface Row {
  id: string;
  state: string;
  title: string;
  requester: string;
  target_node: string;
  harness: string;
  approval_json: string | null;
  approvals_json: string | null;
  approval_owner_json: string | null;
  access_json: string | null;
  started_at: number | null;
  timeout_seconds: number;
}

interface CallbackQuery {
  id: string;
  from?: { id?: number | string };
  message?: { message_id?: number; chat?: { id?: number | string } };
  data?: string;
}

const TICK_MS = 3000;
const RETRY_MS = 30_000;
/** A message that couldn't be closed is tried again, less and less often, for about a day. */
const GIVE_UP_EDITS = 60;
const MAX_EDIT_RETRY_MS = 30 * 60_000;
/** A tap that keeps failing is given up on after the longest an owner's question can stay open (owner.timeout_minutes' limit). */
const GIVE_UP_TAP_MS = 240 * 60_000;
const POLL_SECONDS = 25;
/** Far more than one run asks; a bound all the same. */
const MAX_STALE = 500;
const STALE_PER_PASS = 5;

class TelegramError extends Error {
  /** Telegram answered and said no (a message that is gone, a bad request): trying again won't help. */
  permanent = false;
}

function parse<T>(json: string | null): T | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

function terminal(state: string): boolean {
  return (TERMINAL_RUN_STATES as readonly string[]).includes(state);
}

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export class OwnerChannel {
  private readonly db: Database;
  private readonly config: () => HubConfig;
  private readonly token: string;
  private readonly chatId: string;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly logOut: (message: string) => void;
  private readonly onChange: (runId: string) => void;
  private offset: number | undefined;
  private readonly botId: string;
  private running = false;
  /** When this channel came up. */
  private readonly since: number;
  private stopper = new AbortController();
  private loops: Promise<void>[] = [];
  /** Runs being sent or edited right now, so a tick and a tap can't both do it. */
  private readonly busy = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  private readonly editFailures = new Map<string, number>();
  /** When handling first failed, per update_id, for taps whose handling threw. */
  private readonly tapFailures = new Map<number, number>();

  constructor(o: OwnerChannelOptions) {
    this.db = o.db;
    this.config = o.config;
    this.token = o.token;
    this.chatId = o.chatId;
    this.botId = o.token.split(":")[0] ?? "";
    this.fetchFn = o.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = o.now ?? Date.now;
    this.since = this.now();
    this.logOut = o.log ?? ((m) => console.error(m));
    this.onChange = o.onChange ?? (() => {});
  }

  /** Logs without the token, whatever the message came from. */
  private log(message: string): void {
    this.logOut(this.clean(message));
  }

  private clean(text: string): string {
    return text.split(this.token).join("[token]").replace(/bot[0-9]{3,}:[A-Za-z0-9_-]{10,}/g, "bot[token]");
  }

  private async api<T = unknown>(method: string, body: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([this.stopper.signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (err) {
      // A fetch error can quote the URL, which holds the token: say only what failed.
      throw new TelegramError(`${method}: ${err instanceof Error && err.name === "TimeoutError" ? "timed out" : "request failed"}`);
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null;
    if (!res.ok || !json?.ok) {
      const err = new TelegramError(`${method}: ${this.clean(json?.description ?? `HTTP ${res.status}`)}`);
      err.permanent = res.status === 400 || res.status === 403;
      throw err;
    }
    return json.result as T;
  }

  // --- one pass --------------------------------------------------------------------------------

  /** Escalates unattended questions, sends new ones to the owner, and closes the messages of ones that are over. */
  async tick(): Promise<void> {
    const owner = ownerSettings(this.config());
    if (!owner) return;
    const now = this.now();
    this.escalate(owner, now);
    for (const [id, w] of waiters) if (w.open === 0 && now - w.last > WAITER_KEEP_MS) waiters.delete(id);

    const sent = this.db.query("SELECT * FROM runs WHERE approval_owner_json IS NOT NULL").all() as Row[];
    for (const r of sent) {
      await this.settle(r);
      const again = this.db.query("SELECT * FROM runs WHERE id = ?").get(r.id) as Row | null;
      const d = again ? parse<Delivery>(again.approval_owner_json) : null;
      if (again && d && !d.closed && d.stale?.length && d.message_id !== null) await this.closeStale(again, d);
    }

    const unsent = this.db
      .query("SELECT * FROM runs WHERE approval_json IS NOT NULL AND approval_json LIKE '%\"for\":\"owner\"%' AND (approval_owner_json IS NULL OR approval_owner_json LIKE '%\"message_id\":null%')")
      .all() as Row[];
    for (const r of unsent) await this.send(r, this.now());
    // Open questions whose message went to another chat or bot, or whose run still holds the message of an earlier question.
    for (const { id } of sent) {
      const r = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as Row | null;
      const d = r ? parse<Delivery>(r.approval_owner_json) : null;
      if (r && d && (d.closed || (d.message_id !== null && (!this.here(d) || d.approval_id !== parse<RunApproval>(r.approval_json)?.id)))) await this.send(r, this.now());
    }
  }

  /**
   * An ordinary question goes to the owner once nobody has been there for it for `unattended_after_seconds`:
   * counted from when it was asked, from the last time a client waited on its run, or from when this
   * server started (it doesn't remember who was waiting before), whichever is latest.
   */
  private escalate(owner: OwnerSettings, now: number): void {
    const rows = this.db.query("SELECT * FROM runs WHERE approval_json IS NOT NULL AND approval_json LIKE '%\"decision\":null%'").all() as Row[];
    for (const r of rows) {
      const a = parse<RunApproval>(r.approval_json);
      if (!a || terminal(r.state) || a.for || a.decision !== null || a.expires_at <= now) continue;
      if (now - Math.max(a.asked_at, lastWaiterAt(r.id, now), this.since) < owner.unattendedMs) continue;
      // Not past what the run's node was told at claim; with too little time left, the question stays as it is.
      const until = ownerDeadline(this.config(), r, a.asked_at, now);
      if (until === undefined) continue;
      const turned: RunApproval = { ...a, for: "owner", expires_at: until, reason: `nobody was waiting on this run; ${a.reason ?? ""}`.replace(/; $/, "") };
      this.db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(turned), r.id);
      this.onChange(r.id);
    }
  }

  /** Whether a delivery went out through this channel's bot to its chat (one from before these were recorded counts). */
  private here(d: Delivery): boolean {
    return (d.chat ?? this.chatId) === this.chatId && (d.bot ?? this.botId) === this.botId;
  }

  private sameBot(d: Delivery): boolean {
    return (d.bot ?? this.botId) === this.botId;
  }

  /** The last line of a closed message: how its question ended. */
  private ending(a: RunApproval | null, now: number): string {
    if (a?.decided_by === "owner") return `${a.decision === "allow" ? "Allowed" : "Refused"} by you at ${clock(a.decided_at ?? now)}.`;
    // (A question archived unanswered after its time was up timed out too, though it was never marked so.)
    const timedOut = a?.message === "nobody answered in time" || (a?.message === "not answered" && a.expires_at <= (a.decided_at ?? now));
    if (a?.decided_by === "hub" && timedOut) return "Nobody answered in time: refused.";
    // Any other refusal by the hub (the channel was off for a while, the answer didn't reach the run in time).
    if (a?.decided_by === "hub" && a.decision === "deny" && a.message && a.message !== "not answered") return `Refused by hub${a.message ? `: ${oneLine(a.message, 200)}` : ""}.`;
    return "The run ended first.";
  }

  private text(r: Row, a: RunApproval, last: string): string {
    const head = `hub: run ${r.id} on ${r.target_node}:${r.harness} asks (${a.id})\nfrom: ${r.requester} · "${oneLine(scrub(this.config(), r.title) ?? "", 80)}"\n\n${a.tool}:\n${a.input}\n\n`;
    const why = a.reason ? `${a.reason}\n` : "";
    return (head + why + last).slice(0, 4000);
  }

  private async send(r: Row, now: number): Promise<void> {
    const a = parse<RunApproval>(r.approval_json);
    if (!a || a.for !== "owner" || a.decision !== null || a.expires_at <= now || terminal(r.state)) return;
    let known = parse<Delivery>(r.approval_owner_json);
    // A message for an earlier question that couldn't be closed yet doesn't hold this one back: its
    // id is kept aside (`stale`) so its buttons still come off once Telegram can be reached.
    const stale = [...(known?.stale ?? [])];
    if (known && (known.closed || known.approval_id !== a.id)) {
      if (!known.closed && known.message_id !== null && this.sameBot(known)) stale.push({ message_id: known.message_id, approval_id: known.approval_id, chat: known.chat });
      known = null;
      // The new message starts with a clean record: the old one's failed edits aren't held against it.
      this.editFailures.delete(r.id);
      this.retryAt.delete(r.id);
    }
    // Sent to another chat or by another bot (hub.yaml changed): that message can't be answered here, so the question goes out again.
    if (known && !this.here(known)) {
      // The same bot can still close the message it left in the other chat.
      if (known.message_id !== null && this.sameBot(known)) stale.push({ message_id: known.message_id, approval_id: known.approval_id, chat: known.chat });
      known = null;
    }
    // Read again by the rules as they are now (hub.yaml may have got stricter since it was stored):
    // what would no longer be shown whole doesn't leave, and isn't the owner's to answer blind.
    const config = this.config();
    if (scrub(config, a.tool) !== a.tool || scrub(config, a.input) !== a.input || (a.reason !== null && scrub(config, a.reason) !== a.reason)) {
      const refused: RunApproval = { ...a, decision: "deny", decided_by: "hub", decided_at: now, message: "part of it reads as a secret, so it can't be shown whole" };
      this.db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(refused), r.id);
      this.onChange(r.id);
      return;
    }
    // Sending has its own retry clock: a message that is waiting to be closed mustn't delay a new question.
    const key = `send:${r.id}`;
    if (this.busy.has(r.id) || (this.retryAt.get(key) ?? 0) > now) return;
    this.busy.add(r.id);
    try {
      // A new nonce for every attempt: if an earlier attempt reached Telegram without this server
      // learning of it, that copy's buttons no longer answer anything.
      const nonce = randomBytes(4).toString("hex");
      // Written before the message goes, so a tap can't arrive at a question that has no nonce yet.
      const pending: Delivery = { approval_id: a.id, nonce, chat: this.chatId, bot: this.botId, message_id: null, sent_at: null, ...(stale.length ? { stale: stale.slice(-MAX_STALE) } : {}) };
      this.db.query("UPDATE runs SET approval_owner_json = ? WHERE id = ?").run(JSON.stringify(pending), r.id);
      const button = (text: string, d: "a" | "d") => ({ text, callback_data: `${r.id}:${a.id}:${nonce}:${d}` });
      try {
        const msg = await this.api<{ message_id: number }>("sendMessage", {
          chat_id: this.chatId,
          text: this.text(r, a, `Refused by itself at ${clock(a.expires_at)}.`),
          reply_markup: { inline_keyboard: [[button("Allow", "a"), button("Refuse", "d")]] },
        });
        const done: Delivery = { ...pending, message_id: msg.message_id, sent_at: this.now() };
        this.db.query("UPDATE runs SET approval_owner_json = ? WHERE id = ?").run(JSON.stringify(done), r.id);
        this.retryAt.delete(key);
      } catch (err) {
        this.log(`owner: couldn't send ${r.id} ${a.id} to Telegram (${(err as Error).message}); trying again soon`);
        this.retryAt.set(key, this.now() + RETRY_MS);
      }
    } finally {
      this.busy.delete(r.id);
    }
  }

  /**
   * When the question a message was sent for is over (answered, expired, archived, the run ended),
   * edits the message once to say how, takes the buttons off, and forgets the delivery.
   */
  private async settle(r: Row): Promise<void> {
    const sent = parse<Delivery>(r.approval_owner_json);
    if (!sent) return;
    if (sent.closed) return void (await this.closeStale(r, sent));
    const now = this.now();
    const current = parse<RunApproval>(r.approval_json);
    const history = parse<RunApproval[]>(r.approvals_json) ?? [];
    let a = current?.id === sent.approval_id ? current : (history.find((h) => h.id === sent.approval_id) ?? null);
    if (a && a.decision === null && a.expires_at <= now) a = { ...a, decision: "deny", decided_by: "hub", decided_at: a.expires_at, message: "nobody answered in time" };
    const open = a && a.decision === null && !terminal(r.state);
    if (open) return;
    if (this.busy.has(r.id)) return;
    this.busy.add(r.id);
    try {
      // In whatever chat it went to, as long as this bot sent it.
      if (sent.message_id !== null && this.sameBot(sent)) {
        if ((this.retryAt.get(r.id) ?? 0) > now) return;
        const last = this.ending(a, now);
        try {
          const row = a ?? ({ id: sent.approval_id, tool: "?", input: "?", reason: null } as RunApproval);
          // The text it had when it went out: the question as stored, so only its last line changes.
          await this.api("editMessageText", {
            chat_id: sent.chat ?? this.chatId,
            message_id: sent.message_id,
            text: a ? this.text(r, row, last) : last,
            reply_markup: { inline_keyboard: [] },
          });
        } catch (err) {
          const n = (this.editFailures.get(r.id) ?? 0) + 1;
          this.editFailures.set(r.id, n);
          this.log(`owner: couldn't update the message for ${r.id} ${sent.approval_id} (${(err as Error).message})`);
          // Telegram being unreachable passes: the delivery is kept so the message is closed when it is back.
          if (!(err instanceof TelegramError && err.permanent) && n < GIVE_UP_EDITS) {
            this.retryAt.set(r.id, this.now() + Math.min(RETRY_MS * 2 ** Math.min(n - 1, 10), MAX_EDIT_RETRY_MS));
            return;
          }
        }
      }
      this.editFailures.delete(r.id);
      this.retryAt.delete(r.id);
      this.retryAt.delete(`send:${r.id}`);
      // Its own message is done with; the record stays only while older messages still show buttons.
      const left = sent.stale?.length ? JSON.stringify({ ...sent, closed: true } satisfies Delivery) : null;
      this.db.query("UPDATE runs SET approval_owner_json = ? WHERE id = ? AND approval_owner_json = ?").run(left, r.id, r.approval_owner_json);
    } finally {
      this.busy.delete(r.id);
    }
  }

  /** Takes the buttons off the messages of earlier questions that couldn't be closed when their question ended. */
  private async closeStale(r: Row, d: Delivery): Promise<void> {
    if (!d.stale?.length) {
      if (d.closed) this.db.query("UPDATE runs SET approval_owner_json = NULL WHERE id = ? AND approval_owner_json = ?").run(r.id, r.approval_owner_json);
      return;
    }
    const key = `stale:${r.id}`;
    const now = this.now();
    if (this.busy.has(r.id) || (this.retryAt.get(key) ?? 0) > now) return;
    this.busy.add(r.id);
    try {
      const left: StaleMessage[] = [];
      const known = [parse<RunApproval>(r.approval_json), ...(parse<RunApproval[]>(r.approvals_json) ?? [])];
      // A few per pass, each with a short wait: closing old messages mustn't hold up new questions.
      for (const [i, m] of d.stale.entries()) {
        if (i >= STALE_PER_PASS) {
          left.push(m);
          continue;
        }
        const chat_id = m.chat ?? this.chatId;
        // With the question still on record its message says how it ended; otherwise the buttons just come off.
        const a = known.find((k) => k?.id === m.approval_id && k.decision !== null) ?? null;
        try {
          if (a) await this.api("editMessageText", { chat_id, message_id: m.message_id, text: this.text(r, a, this.ending(a, now)), reply_markup: { inline_keyboard: [] } }, 5_000);
          else await this.api("editMessageReplyMarkup", { chat_id, message_id: m.message_id, reply_markup: { inline_keyboard: [] } }, 5_000);
        } catch (err) {
          // Telegram said no (the message is gone, or already has no buttons): nothing more to do for it.
          if (!(err instanceof TelegramError && err.permanent)) left.push(m);
        }
      }
      // More to do and nothing failed: the next pass goes on. After a failure, later.
      if (left.length > Math.max(0, d.stale.length - STALE_PER_PASS)) this.retryAt.set(key, this.now() + RETRY_MS * 4);
      else this.retryAt.delete(key);
      // Only if nothing else touched the record meanwhile; otherwise the next pass does it.
      const next = left.length ? JSON.stringify({ ...d, stale: left } satisfies Delivery) : d.closed ? null : JSON.stringify({ ...d, stale: undefined });
      this.db.query("UPDATE runs SET approval_owner_json = ? WHERE id = ? AND approval_owner_json = ?").run(next, r.id, r.approval_owner_json);
    } finally {
      this.busy.delete(r.id);
    }
  }

  // --- taps ------------------------------------------------------------------------------------

  /** One getUpdates call (a long poll), and the handling of what it returned. False: a tap could not be handled and will come again. */
  async poll(): Promise<boolean> {
    const updates = await this.api<{ update_id: number; callback_query?: CallbackQuery }[]>(
      "getUpdates",
      { timeout: POLL_SECONDS, allowed_updates: ["callback_query"], ...(this.offset !== undefined ? { offset: this.offset } : {}) },
      (POLL_SECONDS + 10) * 1000,
    );
    // In order, and an update counts as seen only once it was handled: a tap whose handling failed
    // comes again with the next getUpdates, after a pause (false: the loop backs off). One that has
    // kept failing for as long as the owner has to answer is skipped (its question is over).
    for (const u of updates) {
      if (u.callback_query) {
        try {
          await this.callback(u.callback_query);
        } catch (err) {
          const first = this.tapFailures.get(u.update_id) ?? this.now();
          this.log(`owner: couldn't handle a tap (${(err as Error).message})`);
          // Kept for as long as any question it could answer may still be open, whatever hub.yaml says now.
          if (this.now() - first < GIVE_UP_TAP_MS) {
            this.tapFailures.set(u.update_id, first);
            return false;
          }
          this.log("owner: skipping a tap that kept failing until its question was over");
        }
      }
      this.tapFailures.delete(u.update_id);
      this.offset = Math.max(this.offset ?? 0, u.update_id + 1);
    }
    return true;
  }

  private async answer(id: string, text: string): Promise<void> {
    try {
      await this.api("answerCallbackQuery", { callback_query_id: id, text });
    } catch (err) {
      this.log(`owner: ${(err as Error).message}`);
    }
  }

  private async callback(cq: CallbackQuery): Promise<void> {
    // Only the configured chat counts: the tapper and the message's chat must both be it.
    if (String(cq.from?.id) !== this.chatId || String(cq.message?.chat?.id) !== this.chatId) {
      await this.answer(cq.id, "Not yours to answer.");
      return;
    }
    const m = /^([A-Za-z0-9_-]{1,20}):(a[0-9]{1,6}):([0-9a-f]{8}):([ad])$/.exec(cq.data ?? "");
    const owner = ownerSettings(this.config());
    const now = this.now();
    const r = m && owner ? (this.db.query("SELECT * FROM runs WHERE id = ?").get(m[1]!) as Row | null) : null;
    const a = r ? parse<RunApproval>(r.approval_json) : null;
    const sent = r ? parse<Delivery>(r.approval_owner_json) : null;
    const open =
      m && r && a && sent && !terminal(r.state) && a.id === m[2] && a.for === "owner" && a.decision === null && a.expires_at > now && !sent.closed && sent.approval_id === a.id && sent.nonce === m[3] && this.here(sent) && sent.message_id !== null && sent.message_id === cq.message?.message_id;
    if (!open) {
      await this.answer(cq.id, "This question is no longer open.");
      // The buttons come off that message, unless it is the one for a question that is still open.
      // (Also one whose send hasn't come back yet: Telegram can show the message before this server has its id.)
      const sameMessage = sent?.message_id === cq.message?.message_id || (sent?.message_id === null && !!m && sent.nonce === m[3]);
      const stillOpen = sameMessage && a?.id === sent?.approval_id && a?.decision === null && a.expires_at > now && r && !terminal(r.state);
      if (cq.message?.message_id !== undefined && !stillOpen) {
        try {
          await this.api("editMessageReplyMarkup", { chat_id: this.chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
        } catch (err) {
          this.log(`owner: ${(err as Error).message}`);
        }
      }
      if (r) await this.settle(r);
      return;
    }
    const allow = m[4] === "a";
    const answered: RunApproval = { ...a, decision: allow ? "allow" : "deny", decided_by: "owner", decided_at: now, message: null };
    this.db.query("UPDATE runs SET approval_json = ? WHERE id = ?").run(JSON.stringify(answered), r.id);
    this.onChange(r.id);
    await this.answer(cq.id, allow ? "Allowed." : "Refused.");
    await this.settle(this.db.query("SELECT * FROM runs WHERE id = ?").get(r.id) as Row);
  }

  // --- loops -----------------------------------------------------------------------------------

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const signal = this.stopper.signal;
      const done = () => {
        clearTimeout(t);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** A plain one-way note to the owner (health changes); no buttons, nothing to answer. Throws when it wasn't sent. */
  async sendNote(text: string): Promise<void> {
    await this.api("sendMessage", { chat_id: this.chatId, text: text.slice(0, 4000) });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopper = new AbortController();
    this.loops = [this.tickLoop(), this.pollLoop()];
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopper.abort();
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async tickLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.tick();
      } catch (err) {
        this.log(`owner: pass failed (${(err as Error).message})`);
      }
      await this.sleep(TICK_MS);
    }
  }

  private async pollLoop(): Promise<void> {
    let backoff = 5000;
    while (this.running) {
      try {
        if (await this.poll()) {
          backoff = 5000;
          await this.sleep(100);
        } else {
          await this.sleep(backoff);
          backoff = Math.min(backoff * 2, 60_000);
        }
      } catch (err) {
        if (!this.running) return;
        this.log(`owner: ${(err as Error).message}; trying again in ${backoff / 1000}s`);
        await this.sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }
}
