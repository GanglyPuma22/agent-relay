/**
 * How a person says yes in team mode, kept apart from what they say yes to (team-files.ts), so another way
 * can be added without touching those rules.
 *
 * A yes has to come from somewhere the person's own agents can't act. Agents run the same `hub` with the same
 * token, so a plain command is no proof of a person. The one way so far is a PIN: the server keeps only its
 * hash, and it is typed at a terminal that doesn't show it. hub.yaml `team.approvals` names the way; without
 * one nobody can be asked, and nothing that needs a person's yes happens.
 */
import type { Database } from "bun:sqlite";
import type { HubConfig } from "../config/schema.ts";
import type { TeamApprovals } from "../shared/api.ts";
import { newEnrollCode, normalizeEnrollCode, sha256hex } from "./auth.ts";
import { RunError } from "./runs.ts";
import type { Viewer } from "./team.ts";

export const PIN_MIN = 6;
const PIN_MAX = 200;
/** Wrong PINs in a row before it locks, and for how long: twice as long each time after, up to a day. */
const PIN_TRIES = 5;
const PIN_LOCK_MS = 15 * 60_000;
const PIN_LOCK_MAX_MS = 24 * 60 * 60_000;
const CODE_TTL_MS = 60 * 60_000;

interface PinRow {
  hash: string;
  set_at: number;
  set_node: string;
  wrong: number;
  locked_until: number | null;
}

const pinRow = (db: Database, person: string) => db.query("SELECT * FROM team_pins WHERE person = ?").get(person) as PinRow | null;

/** Whether `person` can be asked for a yes at all. */
export function canApprove(db: Database, config: HubConfig, person: string): boolean {
  return config.team?.approvals === "pin" && pinRow(db, person) !== null;
}

export function approvalsOf(db: Database, config: HubConfig, person: string): TeamApprovals {
  const pin = pinRow(db, person);
  return { way: config.team?.approvals ?? null, pin: pin && { set_at: pin.set_at, set_node: pin.set_node, wrong: pin.wrong, locked_until: pin.locked_until } };
}

/** `hub admin team-code <person>`: lets them choose a PIN once. It comes from whoever runs the server, as an enroll code does, so an agent can't choose the first one. */
export function createPinCode(db: Database, person: string, now: number): { code: string; expiresAt: number } {
  const code = newEnrollCode();
  const expiresAt = now + CODE_TTL_MS;
  db.query("DELETE FROM team_pin_codes WHERE person = ?").run(person); // the newest is the only one that works
  db.query("INSERT INTO team_pin_codes (code_hash, person, expires_at) VALUES (?, ?, ?)").run(sha256hex(code), person, expiresAt);
  return { code, expiresAt };
}

/** Throws unless `pin` is this person's. The try is counted before it is checked, so tries sent at the same moment can't slip past the limit. Answers how many wrong ones came before, for the person to hear. */
export async function checkPin(db: Database, person: string, pin: unknown, now: number): Promise<number> {
  const { hash, before } = db.transaction(() => {
    const row = pinRow(db, person);
    if (!row) throw new RunError(409, "no_pin", "you have no PIN yet: ask whoever runs the server for a code, then run hub team pin in your own terminal");
    if (typeof pin !== "string" || !pin || pin.length > PIN_MAX) throw new RunError(400, "invalid_request", "a PIN is needed");
    if (row.locked_until !== null && row.locked_until > now) throw new RunError(429, "pin_locked", `too many wrong PINs: try again after ${new Date(row.locked_until).toISOString()}`);
    const wrong = row.wrong + 1;
    const lock = wrong < PIN_TRIES ? null : now + Math.min(PIN_LOCK_MS * 2 ** Math.min(wrong - PIN_TRIES, 10), PIN_LOCK_MAX_MS);
    db.query("UPDATE team_pins SET wrong = ?, locked_until = ? WHERE person = ?").run(wrong, lock, person);
    return { hash: row.hash, before: row.wrong };
  })();
  if (!(await Bun.password.verify(pin as string, hash))) throw new RunError(403, "wrong_pin", "that isn't your PIN");
  // Only if it is still the PIN that was checked.
  db.query("UPDATE team_pins SET wrong = 0, locked_until = NULL WHERE person = ? AND hash = ?").run(person, hash);
  return before;
}

/** Sets or changes the caller's PIN, with a code from the operator or the PIN they have. */
export async function setPin(db: Database, config: HubConfig, v: Viewer, body: unknown, now: number): Promise<TeamApprovals> {
  if (config.team?.approvals !== "pin") throw new RunError(409, "approvals_off", "hub.yaml has no team.approvals: pin, so there is nothing a PIN would be for");
  const b = (body && typeof body === "object" ? body : {}) as { pin?: unknown; current?: unknown; code?: unknown };
  const pin = b.pin;
  if (typeof pin !== "string" || pin.length < PIN_MIN || pin.length > PIN_MAX || new Set(pin).size < 4 || "01234567890 09876543210".includes(pin)) {
    throw new RunError(400, "weak_pin", `a PIN has at least ${PIN_MIN} characters, at least 4 different ones, and isn't a row of digits like 123456`);
  }
  const hash = await Bun.password.hash(pin);
  if (typeof b.code === "string" && b.code) {
    const used = db.query("UPDATE team_pin_codes SET used_at = ? WHERE code_hash = ? AND person = ? AND used_at IS NULL AND expires_at > ? RETURNING person").get(now, sha256hex(normalizeEnrollCode(b.code)), v.person, now);
    if (!used) throw new RunError(403, "wrong_code", "that code isn't yours, was used already or has ended");
  } else await checkPin(db, v.person, b.current, now);
  db.query(
    `INSERT INTO team_pins (person, hash, set_at, set_node, wrong, locked_until) VALUES (?, ?, ?, ?, 0, NULL)
     ON CONFLICT (person) DO UPDATE SET hash = excluded.hash, set_at = excluded.set_at, set_node = excluded.set_node, wrong = 0, locked_until = NULL`,
  ).run(v.person, hash, now, v.node);
  return approvalsOf(db, config, v.person);
}
