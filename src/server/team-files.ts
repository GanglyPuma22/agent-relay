/**
 * Files between people in team mode. Anyone's agent may ask for a file or offer one, and nothing moves until
 * two people have said yes:
 *
 *   asked      someone asked for a file, in words (optional: an offer can come first)
 *   offered    its owner's side named one file: name, size and SHA-256. The bytes are still on that machine,
 *              and the other person can't see the offer
 *   approved   the owner said yes to exactly those bytes for exactly that person; only they can be uploaded
 *   uploaded   the server has them; the other person sees the offer
 *   accepted   that person said yes, on the machine it should land on; only that machine can fetch it
 *   received   it is there, and the server's copy is gone
 *   closed     declined, withdrawn or left for a week
 *
 * How a yes is given is team-approvals.ts's business: `approve` and `accept` are only called with one in hand.
 * Rows are never deleted: they are the record of who asked, who agreed and what was sent. A file between one
 * person's own machines has nothing to do with this (file-inbox.ts).
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { redactText } from "../agent/redact.ts";
import type { HubConfig } from "../config/schema.ts";
import type { TeamFile } from "../shared/api.ts";
import { FILE_INBOX_ID, FILE_INBOX_SHA256, validInboxFilename } from "../shared/file-inbox.ts";
import { TEAM_FILE_MAX_BYTES, TEAM_FILE_TEXT_MAX } from "../shared/limits.ts";
import { discardTemp, payloadPath, publishPayload, removePayload, spoolBody, sweepFiles } from "./file-inbox-store.ts";
import type { IngestStorageProblem } from "./ingest.ts";
import { RunError } from "./runs.ts";
import { canApprove } from "./team-approvals.ts";
import type { Viewer } from "./team.ts";

/** Left alone this long, it closes by itself. */
export const TEAM_FILE_TTL_MS = 7 * 24 * 60 * 60_000;
/** Open ones from one person to another, and all of them in a day. Keeps an agent from burying someone in questions, or the record in withdrawn ones. */
const MAX_OPEN = 10;
const MAX_A_DAY = 50;
const MAX_UPLOADS = 4;
const MAX_UPLOADS_EACH = 2;
const MAX_LISTED = 200;
const OPEN = "state NOT IN ('received', 'closed')";
/** What a person may know of: an offer its owner hasn't agreed to is none of the other's business yet, not even that it exists. ?1: the person, ?2: `Viewer.people`. */
const VISIBLE = `((owner = ?1 OR (recipient = ?1 AND (asked_at IS NOT NULL OR uploaded_at IS NOT NULL)))
  AND owner IN (SELECT value FROM json_each(?2)) AND recipient IN (SELECT value FROM json_each(?2)))`;

interface Options {
  db: Database;
  config: HubConfig;
  now: () => number;
  /** Where files wait between the two yeses (<data dir>/team-files). Uploads are refused without it. */
  dir?: string;
  checkIngestStorage?: () => IngestStorageProblem | undefined;
  serverRoom?: () => number | undefined;
}

type Row = Omit<TeamFile, "you">;

const notFound = () => new RunError(404, "file_not_found", "no such file or request");

export class TeamFiles {
  /** Uploads under way. */
  private uploading = new Map<string, { person: string; size: number }>();

  constructor(private readonly o: Options) {}

  private row(v: Viewer, id: string): TeamFile {
    this.expire();
    const r = this.o.db.query(`SELECT * FROM team_files WHERE ${VISIBLE} AND id = ?3`).get(v.person, v.people, id) as Row | null;
    if (!r) throw notFound();
    return this.view(v, r);
  }

  /** What this person may see of a row that is VISIBLE to them: whoever asked for a file learns nothing of the answer before its owner agrees. */
  private view(v: Viewer, r: Row): TeamFile {
    if (r.owner === v.person) return { ...r, you: "owner" };
    if (r.uploaded_at !== null) return { ...r, you: "recipient" };
    return { ...r, state: r.state === "closed" ? "closed" : "asked", changed_at: r.closed_at ?? r.asked_at!, owner_node: null, filename: null, size: null, sha256: null, offered_at: null, offer_why: null, approved_at: null, approved_node: null, approved_via: null, you: "recipient" };
  }

  private text(value: unknown, what: string): string {
    // One line and nothing a terminal would act on: the other person reads it before they decide.
    const s = typeof value === "string" ? value.trim() : "";
    if (!s || s.length > TEAM_FILE_TEXT_MAX || /[\p{C}\p{Zl}\p{Zp}]/u.test(s)) throw new RunError(400, "invalid_request", `${what} is one line of up to ${TEAM_FILE_TEXT_MAX} characters`);
    return redactText(s, this.o.config.redact?.extra_patterns ?? []);
  }

  private other(v: Viewer, person: unknown): string {
    if (typeof person !== "string" || !Object.hasOwn(this.o.config.team!.people, person)) throw new RunError(404, "unknown_person", `nobody called "${String(person)}" in hub.yaml team.people`);
    if (person === v.person) throw new RunError(400, "invalid_request", "that's you: between your own machines, use hub files send --to <machine>");
    return person;
  }

  /** Both have to be people who can say yes, so that a request never waits for an answer that can't come. */
  private reachable(...people: string[]): void {
    for (const p of people) {
      if (!canApprove(this.o.db, this.o.config, p)) throw new RunError(409, "cant_approve", `${p} can't be asked yet: they have no PIN (hub team pin)`);
    }
  }

  private room(v: Viewer, other: string): void {
    const n = this.o.db.query(`SELECT COUNT(*) AS n FROM team_files WHERE started_by = ? AND ? IN (owner, recipient) AND ${OPEN}`).get(v.person, other) as { n: number };
    if (n.n >= MAX_OPEN) throw new RunError(429, "too_many_open", `${n.n} between you and ${other} are still open`);
    const day = this.o.db.query("SELECT COUNT(*) AS n FROM team_files WHERE started_by = ? AND ? IN (owner, recipient) AND created_at > ?").get(v.person, other, this.o.now() - 24 * 60 * 60_000) as { n: number };
    if (day.n >= MAX_A_DAY) throw new RunError(429, "too_many_today", `that's ${day.n} between you and ${other} in a day: try again tomorrow`);
  }

  /** Newest first: the open ones, all of them (`before`: older ones), or those whose id starts with `id`. */
  list(v: Viewer, o: { all?: boolean; before?: number; id?: string }): { files: TeamFile[]; more: boolean } {
    this.expire();
    const rows = this.o.db
      .query(`SELECT * FROM team_files WHERE ${VISIBLE} AND (?3 OR ${OPEN}) AND created_at < ?4 AND substr(id, 1, length(?5)) = ?5 ORDER BY created_at DESC, id LIMIT ?6`)
      .all(v.person, v.people, o.all || o.id ? 1 : 0, o.before ?? Number.MAX_SAFE_INTEGER, o.id ?? "", MAX_LISTED + 1) as Row[];
    return { files: rows.slice(0, MAX_LISTED).map((r) => this.view(v, r)), more: rows.length > MAX_LISTED };
  }

  get(v: Viewer, id: string): TeamFile {
    return this.row(v, id);
  }

  ask(v: Viewer, body: Record<string, unknown>): TeamFile {
    const owner = this.other(v, body.person);
    this.reachable(owner, v.person);
    const [what, why] = [this.text(body.what, "what"), this.text(body.why, "why")];
    this.expire();
    this.room(v, owner);
    const [id, now] = [newId(), this.o.now()];
    this.o.db
      .query("INSERT INTO team_files (id, state, started_by, owner, recipient, created_at, changed_at, asked_at, asked_node, asked_what, asked_why) VALUES (?, 'asked', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, v.person, owner, v.person, now, now, now, v.node, what, why);
    return this.row(v, id);
  }

  /** Names one file, by what it holds. An answer to a request (`id`) or an offer to a person. Moves nothing and tells nobody but the owner. */
  offer(v: Viewer, body: Record<string, unknown>): TeamFile {
    const { filename, size, sha256 } = body;
    if (typeof filename !== "string" || !validInboxFilename(filename)) throw new RunError(400, "invalid_filename", "that file name can't be sent");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new RunError(400, "invalid_request", "size is a number of bytes");
    if (size > TEAM_FILE_MAX_BYTES) throw new RunError(413, "file_too_large", "files between people are limited to 1 GiB");
    if (typeof sha256 !== "string" || !FILE_INBOX_SHA256.test(sha256)) throw new RunError(400, "invalid_request", "sha256 is needed");
    const why = body.why === undefined && body.id !== undefined ? null : this.text(body.why, "why");
    const now = this.o.now();
    let id: string;
    if (body.id !== undefined) {
      if (typeof body.id !== "string") throw notFound();
      const r = this.row(v, body.id);
      this.reachable(v.person, r.recipient);
      id = r.id;
      // Until the owner agrees, another file may be named instead; `approve` checks that they saw this one.
      this.move(v, id, "owner", ["asked", "offered"], "state = 'offered', offered_at = ?, offer_why = ?, owner_node = ?, filename = ?, size = ?, sha256 = ?", [now, why, v.node, filename, size, sha256], "", [], false);
    } else {
      const recipient = this.other(v, body.person);
      this.reachable(v.person, recipient);
      this.expire();
      this.room(v, recipient);
      id = newId();
      this.o.db
        .query("INSERT INTO team_files (id, state, started_by, owner, recipient, created_at, changed_at, offered_at, offer_why, owner_node, filename, size, sha256) VALUES (?, 'offered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, v.person, v.person, recipient, now, now, now, why, v.node, filename, size, sha256);
    }
    return this.row(v, id);
  }

  /** Changes a row only if it is still in one of `from` and this person's side of it. Otherwise says how it stands. */
  private move(v: Viewer, id: string, side: "owner" | "recipient", from: string[], set: string, values: (string | number | null)[], where = "", whereValues: (string | null)[] = [], restartsWeek = true): void {
    const done = this.o.db
      .query(`UPDATE team_files SET ${set}, changed_at = CASE WHEN ${restartsWeek ? 1 : 0} THEN ? ELSE changed_at END WHERE id = ? AND ${side} = ? AND state IN (SELECT value FROM json_each(?)) ${where} RETURNING id`)
      .get(...values, this.o.now(), id, v.person, JSON.stringify(from), ...whereValues);
    if (done) return;
    const r = this.row(v, id);
    if (r.you !== side) throw new RunError(403, "not_yours", side === "owner" ? "only the person whose file it is can do that" : "only the person it is for can do that");
    if (from.includes(r.state)) throw new RunError(409, "not_what_you_saw", "it isn't the file you were shown any more: look at it again");
    throw new RunError(409, "wrong_state", `it is ${r.state}${r.closed_why ? ` (${r.closed_why})` : ""} now`);
  }

  /** The owner's yes, already checked by `via`. For the bytes, name and reason they were shown: all three reach the other person as theirs. */
  approve(v: Viewer, id: string, shown: { sha256?: unknown; filename?: unknown; why?: unknown }, via: string): TeamFile {
    const r = this.row(v, id);
    // The bytes are on one machine, and the check that they aren't a key or a password file is made there.
    if (r.you === "owner" && r.owner_node && r.owner_node !== v.node) throw new RunError(409, "other_machine", `the file is on ${r.owner_node}: approve it there`);
    this.move(v, id, "owner", ["offered"], "state = 'approved', approved_at = ?, approved_node = ?, approved_via = ?", [this.o.now(), v.node, via], "AND sha256 = ? AND filename = ? AND offer_why IS ? AND owner_node = ?", [String(shown.sha256), String(shown.filename), typeof shown.why === "string" ? shown.why : null, v.node]);
    return this.row(v, id);
  }

  /** The other person's yes, already checked by `via`. It lands on the machine they say it from. */
  accept(v: Viewer, id: string, sha256: unknown, via: string): TeamFile {
    this.move(v, id, "recipient", ["uploaded"], "state = 'accepted', accepted_at = ?, recipient_node = ?, accepted_via = ?", [this.o.now(), v.node, via], "AND sha256 = ?", [String(sha256)]);
    return this.row(v, id);
  }

  /** Either side, at any point before it has arrived. Saying no needs no proof of a person: it only stops things. */
  close(v: Viewer, id: string): TeamFile {
    const r = this.row(v, id);
    if (r.fetched_at !== null) throw new RunError(409, "already_taken", `it was downloaded on ${r.recipient_node} already`);
    const why = r.started_by === v.person ? "withdrawn" : "declined";
    this.move(v, id, r.you, ["asked", "offered", "approved", "uploaded", "accepted"], "state = 'closed', closed_at = ?, closed_by = ?, closed_why = ?", [this.o.now(), v.person, why], "AND fetched_at IS NULL");
    removePayload(this.o.dir, id);
    return this.row(v, id);
  }

  /** Takes exactly the bytes the owner agreed to, from the machine they said it on. */
  async upload(v: Viewer, id: string, req: Request): Promise<TeamFile> {
    const r = this.row(v, id);
    if (r.you !== "owner") throw notFound();
    if (r.state !== "approved" || r.approved_node !== v.node) throw new RunError(409, "not_approved", "its owner hasn't agreed to send it from this machine");
    const { dir } = this.o;
    const blocked = this.o.checkIngestStorage ? this.o.checkIngestStorage() : { status: 503, error: "storage_check_unavailable" };
    const free = this.o.serverRoom?.();
    if (!dir || blocked || free === undefined) throw new RunError(blocked?.status ?? 503, blocked?.error ?? "storage_check_unavailable", "the server can't take files right now");
    const mine = [...this.uploading.values()].filter((u) => u.person === v.person).length;
    if (this.uploading.has(id) || mine >= MAX_UPLOADS_EACH || this.uploading.size >= MAX_UPLOADS) throw new RunError(429, "busy", "too many uploads at once: try again shortly");
    if (Number(req.headers.get("content-length") ?? r.size) !== r.size) throw new RunError(409, "not_the_file", "that isn't the file its owner agreed to");
    if ([...this.uploading.values()].reduce((a, b) => a + b.size, r.size!) > free) throw new RunError(507, "insufficient_storage", "the server has no room for it");
    this.uploading.set(id, { person: v.person, size: r.size! });
    let temp: string | undefined;
    try {
      const spooled = await spoolBody(dir, req.body, r.size!).catch(() => undefined);
      temp = spooled?.temp;
      if (!spooled || spooled.size !== r.size || spooled.sha256 !== r.sha256) throw new RunError(409, "not_the_file", "that isn't the file its owner agreed to, or it didn't arrive whole");
      // Withdrawn while it was on its way: the row says so and the bytes go.
      this.o.db.transaction(() => {
        this.move(v, id, "owner", ["approved"], "state = 'uploaded', uploaded_at = ?", [this.o.now()]);
        publishPayload(dir, spooled.temp, id);
      }).immediate();
      return this.row(v, id);
    } finally {
      this.uploading.delete(id);
      if (temp) discardTemp(temp);
    }
  }

  /** The bytes, for the one machine their recipient accepted them on. */
  content(v: Viewer, id: string): Response {
    const r = this.row(v, id);
    if (r.you !== "recipient" || r.state !== "accepted" || r.recipient_node !== v.node) throw new RunError(409, "not_accepted", "the person it is for hasn't accepted it on this machine");
    const path = this.o.dir && payloadPath(this.o.dir, id);
    if (!path || !existsSync(path)) throw notFound();
    // From here on they may have it, whether or not their machine says so afterwards.
    this.o.db.query("UPDATE team_files SET fetched_at = COALESCE(fetched_at, ?) WHERE id = ?").run(this.o.now(), id);
    return new Response(Bun.file(path).stream(), {
      headers: { "cache-control": "no-store", "content-type": "application/octet-stream", "content-length": String(r.size), "content-disposition": "attachment", "x-content-type-options": "nosniff" },
    });
  }

  received(v: Viewer, id: string, sha256: unknown): TeamFile {
    const r = this.row(v, id);
    if (r.state === "received" && r.you === "recipient") return r;
    if (r.recipient_node !== v.node) throw notFound();
    this.move(v, id, "recipient", ["accepted"], "state = 'received', received_at = ?", [this.o.now()], "AND sha256 = ?", [String(sha256)]);
    removePayload(this.o.dir, id);
    return this.row(v, id);
  }

  private expire(): void {
    expireTeamFiles(this.o.db, this.o.now(), this.o.dir);
  }
}

const newId = () => `f${crypto.randomUUID().replaceAll("-", "")}`;

function expireTeamFiles(db: Database, now: number, dir?: string): void {
  const gone = db
    .query(`UPDATE team_files SET state = 'closed', closed_at = ?1, changed_at = ?1, closed_why = CASE WHEN fetched_at IS NULL THEN 'nobody answered for a week' ELSE 'downloaded, but the machine never confirmed it' END WHERE ${OPEN} AND changed_at <= ?2 RETURNING id`)
    .all(now, now - TEAM_FILE_TTL_MS) as { id: string }[];
  for (const { id } of gone) removePayload(dir, id);
}

/** At start and every so often: ends what nobody answered for a week. Removes waiting files whose row no longer needs them, and what an interrupted upload left behind. */
export function sweepTeamFiles(db: Database, dir: string, tempMaxAgeMs = 0, now = Date.now()): void {
  expireTeamFiles(db, now, dir);
  const live = db.query("SELECT id FROM team_files WHERE state IN ('uploaded', 'accepted')").all() as { id: string }[];
  sweepFiles(dir, new Set(live.map((r) => r.id)), tempMaxAgeMs, now);
}

/** How many wait for this person: requests to answer, and files to say yes to. */
export function teamFilesWaiting(db: Database, v: Viewer): number {
  const r = db.query(`SELECT COUNT(*) AS n FROM team_files WHERE ${VISIBLE} AND ((owner = ?1 AND state IN ('asked', 'offered')) OR (recipient = ?1 AND state = 'uploaded'))`).get(v.person, v.people) as { n: number };
  return r.n;
}

export const TEAM_FILE_ROUTE = new RegExp(`^/v1/team/files/(${FILE_INBOX_ID.source.slice(1, -1)})(?:/(approve|accept|close|content|received))?$`);
